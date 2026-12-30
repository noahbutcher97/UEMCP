// Copyright Noah Butcher. All Rights Reserved.

#include "MCPServerRunnable.h"

#include "CoreGlobals.h"
#include "Dom/JsonObject.h"
#include "HAL/CriticalSection.h"
#include "HAL/PlatformTime.h"
#include "HAL/RunnableThread.h"
#include "HAL/PlatformProcess.h"
#include "HAL/Event.h"
#include "Misc/ScopeExit.h"
#include "Misc/ScopeLock.h"
#include "MCPThreadMarshal.h"
#include "Logging.h"
#include "MCPCommandRegistry.h"
#include "MCPResponseBuilder.h"
#include "MCPServerTransportPolicy.h"
#include "Sockets.h"
#include "SocketSubsystem.h"

namespace
{
constexpr int32 SocketBufferSize = 65536;
constexpr double ResponseSendTimeoutSec = 10.0;

constexpr double ShutdownSendTimeoutSec = 0.25;

void DestroyClientSocket(FSocket*& Client)
{
	if (!Client) return;
	if (ISocketSubsystem* Subsystem = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM))
	{
		Subsystem->DestroySocket(Client);
	}
	Client = nullptr;
}

const TCHAR* FramingName(UEMCP::Transport::EMCPFramingMode Framing)
{
	using UEMCP::Transport::EMCPFramingMode;
	switch (Framing)
	{
	case EMCPFramingMode::Undecided:
		return TEXT("undecided");
	case EMCPFramingMode::Legacy:
		return TEXT("legacy");
	case EMCPFramingMode::Framed:
		return TEXT("framed");
	}
	return TEXT("unknown");
}

bool LogSendFailure(
	ISocketSubsystem* SocketSubsystem,
	ESocketErrors Error,
	int32 BytesSent,
	int32 TotalBytes,
	double StartedAtSeconds,
	const TCHAR* Reason)
{
	const double ElapsedMs = FMath::Max(
		0.0,
		(FPlatformTime::Seconds() - StartedAtSeconds) * 1000.0);
	const TCHAR* ErrorText = SocketSubsystem != nullptr
		? SocketSubsystem->GetSocketError(Error)
		: TEXT("socket subsystem unavailable");
	UEMCP_WARN(
		"event=tcp_send_failure bytesSent=%d totalBytes=%d elapsedMs=%.1f reason=%s socketError=%s socketCode=%d",
		BytesSent,
		TotalBytes,
		ElapsedMs,
		Reason,
		ErrorText,
		static_cast<int32>(Error));
	return false;
}

bool SendAll(FSocket* ClientSocket, const TArray<uint8>& Bytes, double TimeoutSec, const FThreadSafeBool& Running)
{
	const double StartTime = FPlatformTime::Seconds();
	ISocketSubsystem* SocketSubsystem = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM);
	if (ClientSocket == nullptr)
	{
		return LogSendFailure(
			SocketSubsystem,
			SE_SYSTEM,
			0,
			Bytes.Num(),
			StartTime,
			TEXT("null_socket"));
	}
	if (SocketSubsystem == nullptr)
	{
		return LogSendFailure(
			nullptr,
			SE_SYSTEM,
			0,
			Bytes.Num(),
			StartTime,
			TEXT("socket_subsystem_unavailable"));
	}

	int32 TotalSent = 0;
	double Deadline = StartTime + TimeoutSec;
	bool bDraining = false;
	while (TotalSent < Bytes.Num())
	{
		const double Now = FPlatformTime::Seconds();
		// Stop can race a partial write. Keep the cursor and shorten the deadline once.
		if (!bDraining && !Running)
		{
			bDraining = true;
			Deadline = FMath::Min(Deadline, Now + ShutdownSendTimeoutSec);
		}
		if (Now >= Deadline) break;
		int32 BytesSent = 0;
		const int32 Remaining = Bytes.Num() - TotalSent;
		const bool bSent = ClientSocket->Send(
			Bytes.GetData() + TotalSent,
			Remaining,
			BytesSent);
		if (bSent && BytesSent > 0)
		{
			TotalSent += BytesSent;
			continue;
		}

		if (!bSent)
		{
			const ESocketErrors Error = SocketSubsystem->GetLastErrorCode();
			if (Error != SE_EWOULDBLOCK && Error != SE_EINTR)
			{
				return LogSendFailure(
					SocketSubsystem,
					Error,
					TotalSent,
					Bytes.Num(),
					StartTime,
					TEXT("send_error"));
			}
		}
		else if (ClientSocket->GetConnectionState() != SCS_Connected)
		{
			return LogSendFailure(
				SocketSubsystem,
				SE_ECONNABORTED,
				TotalSent,
				Bytes.Num(),
				StartTime,
				TEXT("disconnected"));
		}

		ClientSocket->Wait(
			ESocketWaitConditions::WaitForWrite,
			FTimespan::FromSeconds(FMath::Min(0.05, Deadline - Now)));
	}

	if (TotalSent < Bytes.Num())
	{
		return LogSendFailure(
			SocketSubsystem,
			SE_ETIMEDOUT,
			TotalSent,
			Bytes.Num(),
			StartTime,
			TEXT("send_timeout"));
	}
	return true;
}
}

// Only the listener enqueues. The worker owns each accepted socket after handoff.
struct FMCPServerRunnable::FDispatchWorker : FRunnable
{
	struct FRequest
	{
		FSocket* Client;
		FString Type;
		TSharedPtr<FJsonObject> Params;
	};

	explicit FDispatchWorker(FMCPServerRunnable& InServer) : Server(InServer) {}

	bool Enqueue(FRequest Request)
	{
		FScopeLock Lock(&Mutex);
		// Bound retained request bodies and open sockets while the editor stalls.
		if (!Server.bRunning || Pending.Num() >= 16) return false;
		Pending.Add(MoveTemp(Request));
		Wake->Trigger();
		return true;
	}

	virtual uint32 Run() override
	{
		for (;;)
		{
			Wake->Wait();
			for (;;)
			{
				FRequest Request;
				{
					FScopeLock Lock(&Mutex);
					if (!Server.bRunning) return 0;
					if (Pending.Num() == 0) break;
					Request = MoveTemp(Pending[0]);
					Pending.RemoveAt(0);
					Active = Request.Type;
					ActiveSince = FPlatformTime::Seconds();
				}

				TSharedPtr<FJsonObject> Response;
				Server.Registry.Dispatch(Request.Type, Request.Params, Response);
				{
					FScopeLock Lock(&Mutex);
					Active.Reset();
				}
				Server.SendResponse(Request.Client, Response);
				DestroyClientSocket(Request.Client);
			}
		}
	}

	FMCPServerRunnable& Server;
	FEventRef Wake{EEventMode::AutoReset};
	FCriticalSection Mutex;
	TArray<FRequest> Pending;
	FString Active;
	double ActiveSince = 0.0;
};

TSharedPtr<FJsonObject> FMCPServerRunnable::Liveness() const
{
	auto Result = MakeShared<FJsonObject>();
	Result->SetBoolField(TEXT("alive"), true);
	Result->SetStringField(TEXT("thread"), TEXT("listener"));
	Result->SetStringField(TEXT("server"), TEXT("uemcp"));
	Result->SetNumberField(TEXT("port"), TcpPort);
	Result->SetNumberField(TEXT("process_id"), ProcessId);
	Result->SetBoolField(TEXT("game_thread_stopped"), UEMCP::AreGameThreadCallsStopped() || IsEngineExitRequested());
	Result->SetNumberField(TEXT("uptime_ms"), (FPlatformTime::Seconds() - StartedAt) * 1000.0);

	{
		FScopeLock Lock(&Worker->Mutex);
		const bool bBusy = !Worker->Active.IsEmpty();
		Result->SetBoolField(TEXT("game_thread_busy"), bBusy);
		Result->SetNumberField(TEXT("queued_commands"), Worker->Pending.Num());
		Result->SetNumberField(TEXT("in_flight_ms"),
			bBusy ? (FPlatformTime::Seconds() - Worker->ActiveSince) * 1000.0 : 0.0);
		if (bBusy)
		{
			FString Name = Worker->Active.Left(128);
			for (TCHAR& Character : Name)
			{
				if (!FChar::IsAlnum(Character)) Character = TEXT('_');
			}
			Result->SetStringField(TEXT("in_flight_command"), Name);
		}
		else
		{
			Result->SetField(TEXT("in_flight_command"), MakeShared<FJsonValueNull>());
		}
	}
	TSharedPtr<FJsonObject> Response;
	UEMCP::BuildSuccessResponse(Response, Result);
	return Response;
}

FMCPServerRunnable::FMCPServerRunnable(FSocket* InListenerSocket, int32 InTcpPort, uint32 InProcessId,
	const UEMCP::FMCPCommandRegistry* InRegistry)
	: Worker(MakeUnique<FDispatchWorker>(*this))
	, Registry(InRegistry ? *InRegistry : UEMCP::FMCPCommandRegistry::Get())
	, TcpPort(InTcpPort)
	, ProcessId(InProcessId)
	, StartedAt(FPlatformTime::Seconds())
	, ListenerSocket(InListenerSocket)
	, bRunning(true)
{
}

FMCPServerRunnable::~FMCPServerRunnable()
{
	// Listener socket lifetime is owned by FUEMCPModule.
}

bool FMCPServerRunnable::Init()
{
	if (!ListenerSocket) return false;
	DispatchThread.Reset(FRunnableThread::Create(Worker.Get(), TEXT("UEMCPDispatchWorker")));
	return DispatchThread.IsValid();
}

uint32 FMCPServerRunnable::Run()
{
	UEMCP_LOG("server thread started");

	while (bRunning)
	{
		bool bPending = false;
		if (ListenerSocket->WaitForPendingConnection(
			bPending,
			FTimespan::FromMilliseconds(500)) && bPending)
		{
			FSocket* ClientSocket = ListenerSocket->Accept(TEXT("UEMCPClient"));
			if (ClientSocket != nullptr)
			{
				const double AcceptedAtSeconds = FPlatformTime::Seconds();
				UEMCP_VERBOSE("accepted client connection");
				ServeOneConnection(ClientSocket, AcceptedAtSeconds);
			}
			else
			{
				UEMCP_WARN("Accept returned null");
			}
		}
	}

	Stop();
	DispatchThread->WaitForCompletion();
	DispatchThread.Reset();
	for (auto& Request : Worker->Pending)
	{
		DestroyClientSocket(Request.Client);
	}
	Worker->Pending.Reset();
	UEMCP_LOG("server thread stopping");
	return 0;
}

void FMCPServerRunnable::Stop()
{
	bRunning = false;
	Worker->Wake->Trigger();
}

void FMCPServerRunnable::Exit()
{
}

void FMCPServerRunnable::ServeOneConnection(FSocket* ClientSocket, double AcceptedAtSeconds)
{
	using namespace UEMCP::Transport;

	if (ClientSocket == nullptr)
	{
		return;
	}

	ON_SCOPE_EXIT
	{
		DestroyClientSocket(ClientSocket);
	};

	ClientSocket->SetNoDelay(true);
	ClientSocket->SetNonBlocking(true);
	int32 ActualSendBufferSize = 0;
	int32 ActualReceiveBufferSize = 0;
	ClientSocket->SetSendBufferSize(SocketBufferSize, ActualSendBufferSize);
	ClientSocket->SetReceiveBufferSize(SocketBufferSize, ActualReceiveBufferSize);

	const FMCPRequestReadResult ReadResult = ReadOneRequest(ClientSocket, AcceptedAtSeconds, [this]
	{
		return bRunning;
	});

	TSharedPtr<FJsonObject> RequestJson;
	TSharedPtr<FJsonObject> ResponseJson;
	switch (ReadResult.Outcome)
	{
	case EMCPRequestReadOutcome::Complete:
		RequestJson = ReadResult.Object;
		break;

	case EMCPRequestReadOutcome::Malformed:
	{
		UEMCP_WARN(
			"event=tcp_intake_malformed framing=%s bytes=%lld declared=%lld elapsedMs=%.1f reason=%s",
			FramingName(ReadResult.Framing),
			ReadResult.BytesReceived,
			ReadResult.DeclaredBodyLength,
			ReadResult.ElapsedMs,
			*ReadResult.ReasonCode);
		const TCHAR* Message = TEXT("malformed request transport object");
		if (ReadResult.ReasonCode == TEXT("nul_in_object_key"))
		{
			Message = TEXT("JSON object keys cannot contain U+0000. Remove the NUL character from the key and retry.");
		}
		else if (ReadResult.ReasonCode == TEXT("ambiguous_object_keys"))
		{
			Message = TEXT("This engine treats these object keys as the same name. Give keys in the same object distinct names and retry.");
		}
		UEMCP::BuildErrorResponse(ResponseJson, Message, TEXT("MALFORMED_REQUEST"));
		break;
	}

	case EMCPRequestReadOutcome::TooLarge:
		UEMCP_WARN(
			"event=tcp_intake_too_large framing=%s bytes=%lld declared=%lld elapsedMs=%.1f reason=%s",
			FramingName(ReadResult.Framing),
			ReadResult.BytesReceived,
			ReadResult.DeclaredBodyLength,
			ReadResult.ElapsedMs,
			*ReadResult.ReasonCode);
		UEMCP::BuildErrorResponse(
			ResponseJson,
			TEXT("request exceeds transport size limit"),
			TEXT("REQUEST_TOO_LARGE"));
		break;

	case EMCPRequestReadOutcome::IdleTimeout:
		UEMCP_WARN(
			"event=tcp_intake_idle_timeout framing=%s bytes=%lld declared=%lld elapsedMs=%.1f timeout=idle reason=%s",
			FramingName(ReadResult.Framing),
			ReadResult.BytesReceived,
			ReadResult.DeclaredBodyLength,
			ReadResult.ElapsedMs,
			*ReadResult.ReasonCode);
		UEMCP::BuildErrorResponse(
			ResponseJson,
			TEXT("request intake timed out"),
			TEXT("REQUEST_TIMEOUT"));
		break;

	case EMCPRequestReadOutcome::TotalTimeout:
		UEMCP_WARN(
			"event=tcp_intake_total_timeout framing=%s bytes=%lld declared=%lld elapsedMs=%.1f timeout=total reason=%s",
			FramingName(ReadResult.Framing),
			ReadResult.BytesReceived,
			ReadResult.DeclaredBodyLength,
			ReadResult.ElapsedMs,
			*ReadResult.ReasonCode);
		UEMCP::BuildErrorResponse(
			ResponseJson,
			TEXT("request intake timed out"),
			TEXT("REQUEST_TIMEOUT"));
		break;

	case EMCPRequestReadOutcome::PeerClosed:
		if (ReadResult.BytesReceived == 0)
		{
			UEMCP_VERBOSE(
				"event=tcp_peer_closed_empty framing=%s bytes=%lld declared=%lld elapsedMs=%.1f reason=%s",
				FramingName(ReadResult.Framing),
				ReadResult.BytesReceived,
				ReadResult.DeclaredBodyLength,
				ReadResult.ElapsedMs,
				*ReadResult.ReasonCode);
		}
		else
		{
			UEMCP_WARN(
				"event=tcp_peer_closed_partial framing=%s bytes=%lld declared=%lld elapsedMs=%.1f reason=%s",
				FramingName(ReadResult.Framing),
				ReadResult.BytesReceived,
				ReadResult.DeclaredBodyLength,
				ReadResult.ElapsedMs,
				*ReadResult.ReasonCode);
		}
		return;

	case EMCPRequestReadOutcome::SocketError:
	{
		ISocketSubsystem* SocketSubsystem = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM);
		const TCHAR* ErrorText = SocketSubsystem != nullptr
			? SocketSubsystem->GetSocketError(ReadResult.SocketError)
			: TEXT("socket subsystem unavailable");
		UEMCP_WARN(
			"event=tcp_intake_socket_error framing=%s bytes=%lld declared=%lld elapsedMs=%.1f reason=%s socketError=%s socketCode=%d",
			FramingName(ReadResult.Framing),
			ReadResult.BytesReceived,
			ReadResult.DeclaredBodyLength,
			ReadResult.ElapsedMs,
			*ReadResult.ReasonCode,
			ErrorText,
			static_cast<int32>(ReadResult.SocketError));
		return;
	}

	case EMCPRequestReadOutcome::ServerStopping:
		return;
	}

	if (!ResponseJson.IsValid())
	{
		FString CommandType;
		if (!RequestJson.IsValid()
			|| !RequestJson->TryGetStringField(TEXT("type"), CommandType)
			|| CommandType.IsEmpty())
		{
			UEMCP::BuildErrorResponse(
				ResponseJson,
				TEXT("missing or empty 'type' field"),
				TEXT("MALFORMED_REQUEST"));
		}
		else if (CommandType == TEXT("liveness"))
		{
			ResponseJson = Liveness();
		}
		else
		{
			TSharedPtr<FJsonObject> Params;
			const TSharedPtr<FJsonObject>* ParamsPointer = nullptr;
			if (RequestJson->TryGetObjectField(TEXT("params"), ParamsPointer)
				&& ParamsPointer != nullptr
				&& ParamsPointer->IsValid())
			{
				Params = *ParamsPointer;
			}
			if (Worker->Enqueue({ClientSocket, MoveTemp(CommandType), MoveTemp(Params)}))
			{
				ClientSocket = nullptr;
				return;
			}
			UEMCP::BuildErrorResponse(ResponseJson, TEXT("Command queue full"), TEXT("SERVER_BUSY"));
		}
	}

	if (bRunning) SendResponse(ClientSocket, ResponseJson);
}

void FMCPServerRunnable::SendResponse(FSocket* ClientSocket, const TSharedPtr<FJsonObject>& ResponseJson)
{
	const FString SerializedResponse = UEMCP::SerializeResponse(ResponseJson);
	FTCHARToUTF8 BodyUtf8(*SerializedResponse);
	const int32 BodyLength = BodyUtf8.Length();

	const FString Header = FString::Printf(
		TEXT("Content-Length: %d\r\n\r\n"),
		BodyLength);
	FTCHARToUTF8 HeaderUtf8(*Header);
	const int32 HeaderLength = HeaderUtf8.Length();

	TArray<uint8> Framed;
	Framed.Reserve(HeaderLength + BodyLength);
	Framed.Append(
		reinterpret_cast<const uint8*>(HeaderUtf8.Get()),
		HeaderLength);
	Framed.Append(
		reinterpret_cast<const uint8*>(BodyUtf8.Get()),
		BodyLength);

	const int32 ResponseBytes = Framed.Num();
	if (SendAll(ClientSocket, Framed, ResponseSendTimeoutSec, bRunning))
	{
		UEMCP_VERBOSE(
			"sent %d bytes (framed: %d header + %d body)",
			ResponseBytes,
			HeaderLength,
			BodyLength);
	}
}
