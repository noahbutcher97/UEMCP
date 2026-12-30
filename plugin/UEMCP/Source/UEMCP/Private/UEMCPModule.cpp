// Copyright Noah Butcher. All Rights Reserved.
#include "UEMCPModule.h"
#include "OwnedPieHandlers.h"
#include "GraphActionAuthoring.h"
#include "MCPCommandRegistry.h"
#include "MCPServerRunnable.h"
#include "HAL/PlatformProcess.h"
#include "MCPThreadMarshal.h"
#include "SidecarMenuHook.h"
#include "SidecarSaveHook.h"

#include "Misc/App.h"
#include "Misc/CoreDelegates.h"
#include "Misc/CommandLine.h"
#include "Misc/Parse.h"
#include "Misc/ConfigCacheIni.h"
#include "Misc/Paths.h"
#include "UEMCPEditorIdentity.h"
#include "Modules/ModuleManager.h"
#include "Sockets.h"
#include "SocketSubsystem.h"
#include "Interfaces/IPv4/IPv4Address.h"
#include "Interfaces/IPv4/IPv4Endpoint.h"
#include "HAL/RunnableThread.h"

DEFINE_LOG_CATEGORY(LogUEMCP);

namespace
{
	constexpr int32 DefaultUEMCPPort = 55558;

	FSocket* GListenerSocket = nullptr;
	FMCPServerRunnable* GServerRunnable = nullptr;
	FRunnableThread* GServerThread = nullptr;

	bool StartTcpServer()
	{
		int32 UEMCPPort = DefaultUEMCPPort;
		FConfigFile ProjectTransport;
		ProjectTransport.Read(FPaths::Combine(FPaths::ProjectConfigDir(), TEXT("DefaultUEMCP.ini")));
		ProjectTransport.GetInt(TEXT("UEMCP"), TEXT("TcpPort"), UEMCPPort);
		FParse::Value(FCommandLine::Get(), TEXT("UEMCPTcpPort="), UEMCPPort);
		if (UEMCPPort < 1 || UEMCPPort > 65535)
		{
			UE_LOG(LogUEMCP, Error, TEXT("UEMCP: invalid explicit TCP port"));
			return false;
		}

		ISocketSubsystem* SocketSubsystem = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM);
		if (!SocketSubsystem)
		{
			UE_LOG(LogUEMCP, Error, TEXT("UEMCP: failed to get socket subsystem"));
			return false;
		}

		FSocket* RawSocket = SocketSubsystem->CreateSocket(NAME_Stream, TEXT("UEMCPListener"), false);
		if (!RawSocket)
		{
			UE_LOG(LogUEMCP, Error, TEXT("UEMCP: failed to create listener socket"));
			return false;
		}
		// Fail loudly on port conflicts; never share a listener with another editor.
		RawSocket->SetReuseAddr(false);
		RawSocket->SetNonBlocking(true);

		// E-1 §4 hygiene fix: bind loopback-only (127.0.0.1) instead of FIPv4Address::Any.
		// UEMCP is single-machine-only by design; binding 0.0.0.0 exposes the listener
		// to any host on the LAN that can route to this machine. InternalLoopback prevents
		// external connections from reaching the dispatch table — security hardening with
		// no functional impact for the intended single-machine workflow.
		const FIPv4Endpoint Endpoint(FIPv4Address::InternalLoopback, UEMCPPort);
		if (!RawSocket->Bind(*Endpoint.ToInternetAddr()))
		{
			UE_LOG(LogUEMCP, Error, TEXT("UEMCP: failed to bind port %d (another process may be listening)"), UEMCPPort);
			SocketSubsystem->DestroySocket(RawSocket);
			return false;
		}
		// E-1-FIX backlog overflow fix (D140 NEEDS-WORK close-out, 2026-05-06).
		// Pre-D140's 50ms accept-poll naturally throttled inbound traffic to <20 conn/sec —
		// well below the 5-deep accept-queue ceiling. D140 §2's event-driven
		// `WaitForPendingConnection` removed that covert throttle; live-fire bench n=50
		// then surfaced ~50% ECONNABORTED/ECONNRESET because connects 6+ during a burst
		// were RST'd by the kernel before the runnable thread could drain the queue.
		// Literal 128 chosen over SOMAXCONN: UE's public Sockets.h abstracts the platform
		// sockets layer and does NOT reliably expose the WinSock2 SOMAXCONN macro to
		// public consumers (no precedent for SOMAXCONN anywhere under plugin/UEMCP/Source/).
		// 128 is the standard cross-platform conservative ceiling — matches the default
		// `/proc/sys/net/core/somaxconn` on most Linux distros, supports 25× the largest
		// observed burst (n=50 in `_bench-transport-spike`), and ample headroom for any
		// real-world MCP traffic on a single-machine single-user deployment. Empirically
		// validated against `_bench-transport-spike --workload=ping --n=50` post-deploy.
		if (!RawSocket->Listen(128))
		{
			UE_LOG(LogUEMCP, Error, TEXT("UEMCP: failed to begin listening on port %d"), UEMCPPort);
			SocketSubsystem->DestroySocket(RawSocket);
			return false;
		}

		GListenerSocket = RawSocket;
		UUEMCPEditorIdentity::Publish(UEMCPPort);

		// Force registry singleton construction (default handlers) BEFORE the server thread
		// is created — honors the Register-before-start invariant documented in MCPCommandRegistry.h.
		UEMCP::FMCPCommandRegistry::Get();

		UEMCP::SetGameThreadCallsStopped(false);
		GServerRunnable = new FMCPServerRunnable(GListenerSocket, UEMCPPort, FPlatformProcess::GetCurrentProcessId());
		GServerThread = FRunnableThread::Create(GServerRunnable, TEXT("UEMCPServerThread"), 0, TPri_Normal);

		if (!GServerThread)
		{
			UE_LOG(LogUEMCP, Error, TEXT("UEMCP: failed to create server thread"));
			delete GServerRunnable;
			GServerRunnable = nullptr;
			SocketSubsystem->DestroySocket(GListenerSocket);
			GListenerSocket = nullptr;
			return false;
		}

		UE_LOG(LogUEMCP, Log, TEXT("UEMCP: TCP server listening on port %d"), UEMCPPort);
		return true;
	}

	void StopTcpServer()
	{
		// Before the join below, which blocks the game thread that a request in progress is waiting for.
		UEMCP::SetGameThreadCallsStopped(true);
		if (GServerRunnable)
		{
			GServerRunnable->Stop();
		}
		if (GServerThread)
		{
			GServerThread->Kill(/*bShouldWait=*/ true);
			delete GServerThread;
			GServerThread = nullptr;
		}
		if (GServerRunnable)
		{
			delete GServerRunnable;
			GServerRunnable = nullptr;
		}
		if (GListenerSocket)
		{
			if (ISocketSubsystem* SocketSubsystem = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM))
			{
				SocketSubsystem->DestroySocket(GListenerSocket);
			}
			GListenerSocket = nullptr;
		}
	}
}

void FUEMCPModule::StartupModule()
{
	UE_LOG(LogUEMCP, Log, TEXT("UEMCP: StartupModule entered"));

	// D57 gate: commandlet processes (e.g., M-new Oracle-A DumpBPGraphCommandlet)
	// load the module to access UEMCP types but must NOT bind TCP:55558 — otherwise
	// concurrent interactive-editor + commandlet runs contend for the port.
	// IsRunningCommandlet is a global free function in CoreGlobals.h (transitively
	// available via CoreMinimal.h); it's NOT a member of FApp on UE 5.6.
	// Stay in StartupModule (not inside the post-init lambda) — commandlets do
	// not drive the editor engine loop, so OnFEngineLoopInitComplete may never
	// broadcast; an early return here avoids registering a never-firing delegate.
	if (IsRunningCommandlet())
	{
		UE_LOG(LogUEMCP, Warning, TEXT("UEMCP: commandlet detected — TCP server suppressed (D57 gate)"));
		return;
	}

	// D131 / NEW-9 readiness gate: defer Listen() until the editor finishes its
	// FEngineLoop::Init pass (asset registry initial scan, world creation/load,
	// subsystem init). The TCP listener used to bind in StartupModule, which fires
	// 5-10 minutes before world init completes — connections during that pre-init
	// window dispatched against partial state (GEditor non-null, world/AR not
	// ready), causing five distinct failure modes (audit Classes A/C/H/I.6/I.7).
	// Hooking OnFEngineLoopInitComplete delays Listen() to post-init; pre-init
	// connections get ECONNREFUSED and the MCP server retries on the next command.
	// .uplugin LoadingPhase=Default loads this module before the delegate broadcasts,
	// so the lambda is guaranteed to be registered in time — no immediate-call
	// fallback needed.
	FCoreDelegates::OnFEngineLoopInitComplete.AddLambda([]()
	{
		if (!StartTcpServer())
		{
			UE_LOG(LogUEMCP, Warning, TEXT("UEMCP: TCP server failed to start; module loaded but inactive"));
		}
	});

	// CP5: narrow-sidecar save-hook. Plugin-only fields (compile status +
	// full reflection surface) emitted to <Project>/Saved/UEMCP/... on BP save.
	// Gated by the same non-commandlet guard above — commandlets produce
	// sidecars via the 3F-4 production commandlet, not via save-hook.
	UEMCP::RegisterSidecarSaveHook();

	// S4: Content Browser context menu — "Regenerate UEMCP Sidecar" on
	// right-click of a Blueprint asset. User-facing UI path alongside the
	// save-hook (automatic) and regenerate_sidecar MCP command (agent-driven).
	UEMCP::RegisterSidecarMenuHook();
}

void FUEMCPModule::ShutdownModule()
{
	UEMCP::UnregisterSidecarMenuHook();
	UEMCP::UnregisterSidecarSaveHook();
	StopTcpServer();
	UEMCP::ShutdownOwnedPieHandlers();
	UEMCP::GraphActionAuthoring::Shutdown();
	UE_LOG(LogUEMCP, Log, TEXT("UEMCP: module shutdown"));
}

IMPLEMENT_MODULE(FUEMCPModule, UEMCP)
