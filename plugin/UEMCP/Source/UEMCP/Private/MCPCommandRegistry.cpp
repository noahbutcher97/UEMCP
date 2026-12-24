// Copyright Noah Butcher. All Rights Reserved.
#include "MCPCommandRegistry.h"
#include "GraphActionAuthoring.h"
#include "MCPResponseBuilder.h"
#include "MCPThreadMarshal.h"
#include "UEMCPEditorIdentity.h"
#include "Logging/LogMacros.h"

// M-enhance CP3 handler registration
#include "AssetEditorCapture.h"
#include "CompileDiagnosticHandler.h"
#include "DataSourceHandlers.h"
#include "PhysicsAssetHandlers.h"
#include "EdgeCaseHandlers.h"
#include "GameplayAbilityHandlers.h"
#include "GraphTraversalHandlers.h"
#include "ReflectionWalker.h"
#include "SidecarSaveHook.h"
#include "VisualCaptureHandler.h"

// M3-actors: 10 actor-toolset handlers reimplemented on TCP:55558 (D23).
#include "ActorHandlers.h"

// Blueprints-write handlers on TCP:55558.
#include "BlueprintHandlers.h"

// M3-widgets: 7 widgets-toolset handlers reimplemented on TCP:55558 (D23).
// Includes 2 previously-broken handlers (set_text_block_binding,
// add_widget_to_viewport) shipped with corrected behavior.
#include "WidgetHandlers.h"

// M5-PREP scaffold: 19 not-yet-shipped tool stubs across 5 toolsets (D101).
// Each Register*Handlers below registers `not_implemented` lambda stubs that
// emit a typed error envelope so live editor calls fail loudly. The 3 M5
// sub-workers (animation+materials, input+geometry, editor-utility) replace
// the stubs with real handlers in their respective .cpp files.
#include "AnimationHandlers.h"
#include "MaterialsHandlers.h"
#include "InputAndPieHandlers.h"
#include "GeometryHandlers.h"
#include "EditorUtilityHandlers.h"

DEFINE_LOG_CATEGORY_STATIC(LogUEMCPDispatch, Log, All);

namespace UEMCP
{
	FMCPCommandRegistry& FMCPCommandRegistry::Get()
	{
		static FMCPCommandRegistry Instance;
		return Instance;
	}

	FMCPCommandRegistry::FMCPCommandRegistry()
	{
		RegisterDefaultHandlers();
	}

	void FMCPCommandRegistry::Register(const FString& CommandType, FCommandHandler Handler)
	{
		Handlers.Add(CommandType, MoveTemp(Handler));
	}

	bool FMCPCommandRegistry::HasHandler(const FString& CommandType) const
	{
		return Handlers.Contains(CommandType);
	}

	void FMCPCommandRegistry::Dispatch(const FString& CommandType, const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse) const
	{
		const FCommandHandler* Handler = Handlers.Find(CommandType);
		if (!Handler)
		{
			BuildErrorResponse(OutResponse,
				FString::Printf(TEXT("unknown command: %s"), *CommandType),
				TEXT("UNKNOWN_COMMAND"));
			return;
		}

		// Audit F-1 fix: every handler runs on the game thread. Most touch UObject
		// reflection / GEditor / FKismetEditorUtilities — game-thread-only APIs that
		// would race the editor tick if invoked from the socket thread. Single-point
		// marshal here covers all 17 non-ping handlers without per-handler edits.
		// Handler is responsible for its own null-check on Params if it needs them (P0-9).
		// The protocol-layer null-check for entirely-missing `params` field happens in
		// MCPServerRunnable (malformed-request response), not here — Params may legitimately
		// be null for parameter-less commands like ping.
		//
		// Use-after-free guard (D87 audit-queue): on the GT_TIMEOUT path, this method
		// returns and its stack frame unwinds — but the ticker callback queued by
		// RunOnGameThread can still fire afterward. Capturing OutResponse / Params by
		// reference would dereference freed stack memory inside the late-firing lambda.
		// Fix: hoist the response payload into a TSharedRef the lambda owns by value;
		// copy back into the caller's OutResponse only on the success path.
		// The handler pointer is safe to capture by value: `*Handler` lives in the
		// singleton's TMap slot, which outlives any dispatch call. ParamsCopy bumps
		// the TSharedPtr refcount so the JSON payload survives any caller unwind.
		const FCommandHandler* HandlerPtr = Handler;
		const TSharedPtr<FJsonObject> ParamsCopy = Params;
		TSharedRef<TSharedPtr<FJsonObject>, ESPMode::ThreadSafe> SharedOut =
			MakeShared<TSharedPtr<FJsonObject>, ESPMode::ThreadSafe>();
		double WallClockSeconds = 0.0;

		const bool bDispatched = RunOnGameThread([HandlerPtr, ParamsCopy, SharedOut]()
		{
			(*HandlerPtr)(ParamsCopy, *SharedOut);
		}, /*TimeoutSeconds=*/30.0, &WallClockSeconds);

		if (!bDispatched && AreGameThreadCallsStopped())
		{
			BuildErrorResponse(OutResponse,
				FString::Printf(TEXT("the editor is closing; '%s' was not completed"), *CommandType),
				TEXT("EDITOR_CLOSING"));
			UE_LOG(LogUEMCPDispatch, Log, TEXT("'%s' cancelled: the editor is closing"), *CommandType);
			return;
		}
		if (!bDispatched)
		{
			// 30s timeout — game thread saturated. Emit a typed
			// error envelope so the caller doesn't trip the belt-and-suspenders branch
			// below with a misleading "did not populate a response". The orphaned
			// ticker callback may still complete later and write into SharedOut — harmless,
			// no consumer left.
			BuildErrorResponse(OutResponse,
				FString::Printf(TEXT("handler for '%s' did not complete within 30s on game thread"), *CommandType),
				TEXT("GT_TIMEOUT"));
			UE_LOG(LogUEMCPDispatch, Warning,
				TEXT("dispatch timeout for '%s' (>30s on game thread)"), *CommandType);
			return;
		}

		// Success path: surface the lambda's reply into the caller's OutResponse.
		OutResponse = *SharedOut;

		// Per handoff §6: surface handlers that hitch the editor (>100ms on GT). Verbose
		// always, Warning on hitch — `grep` after a smoke run produces the report list.
		const double WallClockMs = WallClockSeconds * 1000.0;
		if (WallClockMs >= 100.0)
		{
			UE_LOG(LogUEMCPDispatch, Warning,
				TEXT("hitch: '%s' ran %.1fms on game thread"), *CommandType, WallClockMs);
		}
		else
		{
			UE_LOG(LogUEMCPDispatch, Verbose,
				TEXT("dispatch '%s' completed in %.1fms"), *CommandType, WallClockMs);
		}

		// Belt-and-suspenders: if a handler forgot to populate OutResponse, emit an INTERNAL error
		// rather than sending an empty body. M3+ handlers must always route through Build*Response.
		if (!OutResponse.IsValid())
		{
			BuildErrorResponse(OutResponse,
				FString::Printf(TEXT("handler for '%s' did not populate a response"), *CommandType),
				TEXT("INTERNAL"));
		}
	}

	void FMCPCommandRegistry::RegisterDefaultHandlers()
	{
		// ping — smoke test for the TCP transport. No params required; ignores any that are sent.
		Handlers.Add(TEXT("ping"),
			[](const TSharedPtr<FJsonObject>& /*Params*/, TSharedPtr<FJsonObject>& OutResponse)
			{
				TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
				Result->SetStringField(TEXT("message"), TEXT("pong"));
				Result->SetStringField(TEXT("server"), TEXT("uemcp"));
				Result->SetNumberField(TEXT("port"),    GetDefault<UUEMCPEditorIdentity>()->Identity.TcpPort);
				Result->SetStringField(TEXT("version"), TEXT("0.1.0"));
				BuildSuccessResponse(OutResponse, Result);
			});

		// M-enhance CP3 (D66): wire the HYBRID plugin-C++ tools registered during
		// Session 2. Each RegisterXxx call follows the same convention as `ping`
		// above — they add their handlers to the same map. Order doesn't matter;
		// the map is keyed by command type string.
		RegisterCompileDiagnosticHandlers(*this);
		RegisterReflectionHandlers(*this);
		RegisterGraphTraversalHandlers(*this);
		RegisterRigVMHandlers(*this);
		RegisterRigVMAuthoringHandlers(*this);
		RegisterGameplayAbilityHandlers(*this);
		RegisterEdgeCaseHandlers(*this);
		RegisterDataSourceHandlers(*this);
		RegisterPhysicsAssetHandlers(*this);
		RegisterSidecarCommands(*this);
		RegisterVisualCaptureHandler(*this);

		// EN-24/EN-25: asset-editor, details-panel and PIE capture. Kept out of
		// VisualCaptureHandler.cpp so get_viewport_screenshot's shipped
		// behaviour — and the source assertions that pin it — are untouched.
		RegisterAssetEditorCaptureHandlers(*this);

		// M3-actors: 10 actor-toolset commands (oracle retirement, D23).
		RegisterActorHandlers(*this);

		// Blueprints-write commands.
		RegisterBlueprintHandlers(*this);

		// M3-widgets: 7 widgets-toolset commands (oracle retirement, D23).
		// 6 UMG handlers + 1 BP-node handler (add_blueprint_input_action_node)
		// surfaced via the widgets toolset for legacy UI grouping reasons.
		RegisterWidgetHandlers(*this);

		// M5-PREP: 19 not-yet-shipped tool stubs across 5 toolsets (D101).
		// Sub-workers replace the lambda stubs with real handlers; until then
		// every wire-type registers a `not_implemented` envelope so live calls
		// surface loudly rather than as UNKNOWN_COMMAND.
		RegisterAnimationHandlers(*this);
		GraphActionAuthoring::Register(*this);
		RegisterMaterialsHandlers(*this);
		RegisterInputAndPieHandlers(*this);
		RegisterGeometryHandlers(*this);
		RegisterEditorUtilityHandlers(*this);
	}
}
