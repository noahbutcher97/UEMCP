// Copyright Noah Butcher. All Rights Reserved.

#if WITH_DEV_AUTOMATION_TESTS

#include "Async/Async.h"
#include "CoreMinimal.h"
#include "HAL/PlatformProcess.h"
#include "HAL/PlatformTime.h"
#include "HAL/RunnableThread.h"
#include "IPAddress.h"
#include "MCPCommandRegistry.h"
#include "MCPServerRunnable.h"
#include "MCPServerTransportPolicy.h"
#include "MCPThreadMarshal.h"
#include "Misc/ScopeExit.h"
#include "Sockets.h"
#include "SocketSubsystem.h"
#include "Misc/AutomationTest.h"

#include <atomic>

IMPLEMENT_SIMPLE_AUTOMATION_TEST(
	FUEMCPThreadMarshalStopTest,
	"UEMCP.ThreadMarshal.StopReleasesWaitingCalls",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FUEMCPThreadMarshalStopTest::RunTest(const FString& Parameters)
{
	struct FCall
	{
		std::atomic<bool> bStarted{false};
		std::atomic<bool> bRan{false};
	};
	const TSharedRef<FCall, ESPMode::ThreadSafe> Waiting = MakeShared<FCall, ESPMode::ThreadSafe>();
	const TSharedRef<FCall, ESPMode::ThreadSafe> Refused = MakeShared<FCall, ESPMode::ThreadSafe>();
	auto Call = [](const TSharedRef<FCall, ESPMode::ThreadSafe>& State)
	{
		return Async(EAsyncExecution::Thread, [State]
		{
			State->bStarted = true;
			return UEMCP::RunOnGameThread([State] { State->bRan = true; }, 10.0);
		});
	};

	// This test holds the game thread, as the editor does while it closes, so the queued work can't start.
	TFuture<bool> WaitingResult = Call(Waiting);
	const double StartBy = FPlatformTime::Seconds() + 5.0;
	while (!Waiting->bStarted && FPlatformTime::Seconds() < StartBy) FPlatformProcess::Sleep(0.01f);
	FPlatformProcess::Sleep(0.1f);
	TestTrue(TEXT("The waiting caller started"), Waiting->bStarted.load());
	TestFalse(TEXT("The call is still waiting before the stop"), WaitingResult.IsReady());

	UEMCP::SetGameThreadCallsStopped(true);
	const bool bReleased = WaitingResult.WaitFor(FTimespan::FromSeconds(3.0));
	TFuture<bool> RefusedResult = Call(Refused);
	const bool bRefusedPromptly = RefusedResult.WaitFor(FTimespan::FromSeconds(3.0));
	// Both callers are done before the stop is lifted, so neither can miss it.
	const bool bWaitingRan = WaitingResult.Get();
	const bool bRefusedRan = RefusedResult.Get();
	UEMCP::SetGameThreadCallsStopped(false);

	TestTrue(TEXT("The stop releases a waiting call long before its 10 s timeout"), bReleased);
	TestFalse(TEXT("The released call reports that its work didn't run"), bWaitingRan);
	TestTrue(TEXT("A call made after the stop returns at once"), bRefusedPromptly);
	TestFalse(TEXT("A call made after the stop is refused"), bRefusedRan);

	// The cancelled task is still queued. Let the game thread reach it, using a later call as the sign that it has.
	const TSharedRef<FCall, ESPMode::ThreadSafe> After = MakeShared<FCall, ESPMode::ThreadSafe>();
	const TSharedRef<TFuture<bool>, ESPMode::ThreadSafe> AfterResult = MakeShared<TFuture<bool>, ESPMode::ThreadSafe>(Call(After));
	const double Deadline = FPlatformTime::Seconds() + 15.0;
	FAutomationTestFramework::Get().EnqueueLatentCommand(MakeShared<FFunctionLatentCommand>(
		[this, Waiting, Refused, AfterResult, Deadline]
		{
			if (!AfterResult->IsReady() && FPlatformTime::Seconds() < Deadline) return false;
			TestTrue(TEXT("Calls work again once the stop is lifted"), AfterResult->IsReady() && AfterResult->Get());
			TestFalse(TEXT("Cancelled work never runs"), Waiting->bRan || Refused->bRan);
			return true;
		}));
	return true;
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(
	FUEMCPListenerLivenessTest,
	"UEMCP.Transport.ListenerLivenessWhileGameThreadBlocked",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FUEMCPListenerLivenessTest::RunTest(const FString& Parameters)
{
	ISocketSubsystem* Sockets = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM);
	if (!TestNotNull(TEXT("Socket subsystem"), Sockets)) return false;
	FSocket* Listener = Sockets->CreateSocket(NAME_Stream, TEXT("ProbeListener"), false);
	if (!TestNotNull(TEXT("Loopback listener"), Listener)) return false;
	ON_SCOPE_EXIT { Sockets->DestroySocket(Listener); };

	auto Address = Sockets->CreateInternetAddr();
	Address->SetLoopbackAddress();
	Address->SetPort(0);
	if (!TestTrue(TEXT("Listen on an ephemeral port"), Listener->Bind(*Address) && Listener->Listen(8))) return false;
	Listener->GetAddress(*Address);

	// Use a private registry so we can observe the actual cancelled handler without
	// modifying the running editor's handler map.
	UEMCP::FMCPCommandRegistry Registry;
	const auto Ran = MakeShared<std::atomic<bool>, ESPMode::ThreadSafe>(false);
	Registry.Register(TEXT("ping"), [Ran](const TSharedPtr<FJsonObject>&, TSharedPtr<FJsonObject>&)
	{
		Ran->store(true);
	});
	FMCPServerRunnable Server(Listener, Address->GetPort(), FPlatformProcess::GetCurrentProcessId(), &Registry);
	TUniquePtr<FRunnableThread> Thread(FRunnableThread::Create(&Server, TEXT("UEMCPProbeTest")));
	if (!TestNotNull(TEXT("Listener thread"), Thread.Get())) return false;

	struct FObservation
	{
		FSocket* Ping = nullptr;
		bool bBlocked = false;
		TSharedPtr<FJsonObject> Reply;
		double Elapsed = 0.0;
	};
	auto Clients = Async(EAsyncExecution::Thread, [Sockets, Address]()
	{
		using namespace UEMCP::Transport;
		auto Send = [Sockets, Address](const FString& Type) -> FSocket*
		{
			FSocket* Client = Sockets->CreateSocket(NAME_Stream, TEXT("ProbeClient"), false);
			if (!Client) return nullptr;
			const FString Body = FString::Printf(TEXT("{\"type\":\"%s\",\"params\":{}}"), *Type);
			const FString Frame = FString::Printf(TEXT("Content-Length: %d\r\n\r\n%s"), Body.Len(), *Body);
			FTCHARToUTF8 Bytes(*Frame);
			int32 Sent = 0;
			if (Client->Connect(*Address)
				&& Client->Send(reinterpret_cast<const uint8*>(Bytes.Get()), Bytes.Length(), Sent)
				&& Sent == Bytes.Length() && Client->SetNonBlocking(true))
			{
				return Client;
			}
			Sockets->DestroySocket(Client);
			return nullptr;
		};

		FObservation Observation;
		FSocket* Ping = Send(TEXT("ping"));
		if (!Ping) return Observation;
		Observation.Ping = Ping; // Transfer to the test for readback after the worker joins.
		const double Start = FPlatformTime::Seconds();
		while (FPlatformTime::Seconds() - Start < 2.0)
		{
			FSocket* Probe = Send(TEXT("liveness"));
			if (!Probe) break;
			const auto Read = ReadOneRequest(Probe, FPlatformTime::Seconds(), [Start]
			{
				return FPlatformTime::Seconds() - Start < 2.0;
			});
			Sockets->DestroySocket(Probe);
			if (Read.Outcome != EMCPRequestReadOutcome::Complete || Read.Framing != EMCPFramingMode::Framed) break;
			Observation.Reply = Read.Object;
			const TSharedPtr<FJsonObject>* Data = nullptr;
			bool bBusy = false;
			if (Read.Object->TryGetObjectField(TEXT("result"), Data)
				&& (*Data)->TryGetBoolField(TEXT("game_thread_busy"), bBusy) && bBusy)
			{
				Observation.bBlocked = !Ping->Wait(ESocketWaitConditions::WaitForRead, FTimespan::Zero());
				break;
			}
			FPlatformProcess::Sleep(0.005f);
		}
		Observation.Elapsed = FPlatformTime::Seconds() - Start;
		return Observation;
	});

	// Hold the game thread here through both the probe and the join.
	const FObservation Observation = Clients.Get();
	const double StopStart = FPlatformTime::Seconds();
	UEMCP::SetGameThreadCallsStopped(true);
	Server.Stop();
	Thread->WaitForCompletion();
	Thread.Reset();
	UEMCP::SetGameThreadCallsStopped(false);
	TestTrue(TEXT("Prompt stop with dispatch waiting"), FPlatformTime::Seconds() - StopStart < 2.0);
	TestTrue(TEXT("Ping still waiting"), Observation.bBlocked);
	if (TestNotNull(TEXT("Pending ping socket"), Observation.Ping))
	{
		using namespace UEMCP::Transport;
		const auto Closing = ReadOneRequest(Observation.Ping, FPlatformTime::Seconds(), [] { return true; });
		Sockets->DestroySocket(Observation.Ping);
		if (TestTrue(TEXT("Pending ping received a complete frame before EOF"),
			Closing.Outcome == EMCPRequestReadOutcome::Complete && Closing.Framing == EMCPFramingMode::Framed))
		{
			TestEqual(TEXT("Shutdown error envelope"), Closing.Object->GetStringField(TEXT("status")), FString(TEXT("error")));
			TestEqual(TEXT("Shutdown wire code"), Closing.Object->GetStringField(TEXT("code")), FString(TEXT("EDITOR_CLOSING")));
		}
	}
	TestTrue(TEXT("Framed probe within two seconds"), Observation.Elapsed < 2.0);
	if (TestTrue(TEXT("Received probe response"), Observation.Reply.IsValid()))
	{
		TestEqual(TEXT("Success envelope"), Observation.Reply->GetStringField(TEXT("status")), FString(TEXT("success")));
		const auto Result = Observation.Reply->GetObjectField(TEXT("result"));
		TestTrue(TEXT("Alive"), Result->GetBoolField(TEXT("alive")));
		TestEqual(TEXT("Responder"), Result->GetStringField(TEXT("thread")), FString(TEXT("listener")));
		TestEqual(TEXT("Bound port"), Result->GetNumberField(TEXT("port")), double(Address->GetPort()));
		TestTrue(TEXT("Busy"), Result->GetBoolField(TEXT("game_thread_busy")));
		TestEqual(TEXT("Active command"), Result->GetStringField(TEXT("in_flight_command")), FString(TEXT("ping")));
		TestTrue(TEXT("Elapsed time"), Result->GetNumberField(TEXT("in_flight_ms")) >= 0.0);
	}

	const auto After = MakeShared<TFuture<bool>, ESPMode::ThreadSafe>(Async(EAsyncExecution::Thread, []
	{
		return UEMCP::RunOnGameThread([] {}, 10.0);
	}));
	const double Deadline = FPlatformTime::Seconds() + 15.0;
	FAutomationTestFramework::Get().EnqueueLatentCommand(MakeShared<FFunctionLatentCommand>(
		[this, Ran, After, Deadline]
		{
			if (!After->IsReady() && FPlatformTime::Seconds() < Deadline) return false;
			TestTrue(TEXT("Later game-thread call completed"), After->IsReady() && After->Get());
			TestFalse(TEXT("Cancelled ping never ran"), Ran->load());
			return true;
		}));
	return true;
}

#endif // WITH_DEV_AUTOMATION_TESTS
