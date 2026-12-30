// Copyright Noah Butcher. All Rights Reserved.
#pragma once

#include "CoreMinimal.h"
#include "HAL/Runnable.h"
#include "HAL/ThreadSafeBool.h"

namespace UEMCP { class FMCPCommandRegistry; }
class FRunnableThread;
class FSocket;
class FJsonObject;

/**
 * TCP accept loop for UEMCP on port 55558.
 *
 * Connect-per-command protocol (no persistent connection):
 *   1. Accept one client and capture a monotonic acceptance timestamp.
 *   2. Perform typed strict request intake for one Content-Length-framed or
 *      legacy JSON object, with bounded header/body sizes and independent
 *      idle/total receive deadlines.
 *   3. Dispatch valid 'type' + 'params' only from a complete intake result.
 *   4. Serialize and send one strict UTF-8, Content-Length-framed response.
 *   5. Close the client socket on its owning thread. Only the FIFO worker waits for dispatch.
 *
 * Rejected active requests attempt a structured error response.
 * Peer close, receive failure, and server shutdown do not attempt a response.
 * The listener socket is owned by FUEMCPModule; this runnable only holds a non-owning raw pointer.
 */
class FMCPServerRunnable : public FRunnable
{
public:
	explicit FMCPServerRunnable(FSocket* InListenerSocket, int32 InTcpPort = 55558, uint32 InProcessId = 0,
		const UEMCP::FMCPCommandRegistry* InRegistry = nullptr);
	virtual ~FMCPServerRunnable() override;

	// FRunnable
	virtual bool Init() override;
	virtual uint32 Run() override;
	virtual void Stop() override;
	virtual void Exit() override;

private:
	struct FDispatchWorker;
	TUniquePtr<FDispatchWorker> Worker;
	TUniquePtr<FRunnableThread> DispatchThread;
	const UEMCP::FMCPCommandRegistry& Registry;
	const int32 TcpPort;
	const uint32 ProcessId;
	const double StartedAt;
	TSharedPtr<FJsonObject> Liveness() const;
	void SendResponse(FSocket* ClientSocket, const TSharedPtr<FJsonObject>& ResponseJson);
	void ServeOneConnection(FSocket* ClientSocket, double AcceptedAtSeconds);

	FSocket* ListenerSocket = nullptr;
	FThreadSafeBool bRunning;
};
