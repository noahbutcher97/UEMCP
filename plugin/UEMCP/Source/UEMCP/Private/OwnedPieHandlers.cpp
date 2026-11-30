// Copyright Noah Butcher. All Rights Reserved.
#include "OwnedPieHandlers.h"
#include "HandlerCommon.h"

#include "Containers/Ticker.h"
#include "Dom/JsonObject.h"
#include "Editor.h"
#include "Engine/Engine.h"
#include "Engine/Level.h"
#include "Engine/World.h"
#include "LevelEditor.h"
#include "MCPCommandRegistry.h"
#include "MCPResponseBuilder.h"
#include "Modules/ModuleManager.h"
#include "PlayInEditorDataTypes.h"
#include "Settings/LevelEditorPlaySettings.h"

namespace UEMCP
{
	namespace
	{
		struct FOwnedPlayRequest
		{
			FGuid Id;
			FString Mode;
			TWeakObjectPtr<ULevelEditorPlaySettings> Settings;
			bool bStopRequested = false;
			bool bEndRequested = false;
		};

		TOptional<FOwnedPlayRequest> Owned;
		// Reserve the history entry before issuing a start. A valid owner can always retire,
		// including when unrelated stops have consumed all remaining entries.
		TSet<FGuid> KnownTokens;
		int32 TokenLimit = 65536;
		FGuid Epoch;
		FTSTicker::FDelegateHandle PendingStop;

		enum class ESession { Idle, Foreign, Queued, Starting, Active };

		ESession Observe()
		{
			const auto Queued = GEditor->GetPlaySessionRequest();
			const auto Active = GEditor->GetPlayInEditorSessionInfo();
			const ULevelEditorPlaySettings* Marker = Owned ? Owned->Settings.Get() : nullptr;
			// The engine duplicates play settings for each RequestPlaySession, including manual editor requests.
			// OriginalRequestParams retains that exact duplicate when the queued request starts.
			const bool bOwnQueue = Marker && Queued && Queued->EditorPlaySettings.Get() == Marker;
			const bool bOwnActive = Marker && Active && Active->OriginalRequestParams.EditorPlaySettings.Get() == Marker;
			const bool bForeign = GEditor->IsPlayingOnLocalPCSession() || (Queued && !bOwnQueue) ||
				(Active && !bOwnActive) || (GEditor->PlayWorld && !bOwnActive);
			if (Owned && (bForeign || (!bOwnActive && !bOwnQueue)))
			{
				Owned.Reset();
			}
			if (bForeign) return ESession::Foreign;
			if (bOwnActive) return GEditor->PlayWorld ? ESession::Active : ESession::Starting;
			return bOwnQueue ? ESession::Queued : ESession::Idle;
		}

		bool IsCanonicalId(const FString& Text, FGuid& Id)
		{
			return Text.Len() == 36 && FGuid::ParseExact(Text, EGuidFormats::DigitsWithHyphensLower, Id) && Id.IsValid() &&
				Id.ToString(EGuidFormats::DigitsWithHyphensLower).Equals(Text, ESearchCase::CaseSensitive);
		}

		bool ReadId(const TSharedPtr<FJsonObject>& Params, FGuid& Id, TSharedPtr<FJsonObject>& Response)
		{
			FString Text;
			if (!Params || !Params->TryGetStringField(TEXT("session_id"), Text) || !IsCanonicalId(Text, Id))
			{
				BuildErrorResponse(Response, TEXT("session_id must be a canonical lowercase UUID."), TEXT("INVALID_SESSION_ID"));
				return false;
			}
			if (!GEditor || !Epoch.IsValid() || IsEngineExitRequested())
			{
				BuildErrorResponse(Response, TEXT("The editor is unavailable."), TEXT("NO_EDITOR"));
				return false;
			}
			return true;
		}

		TSharedPtr<FJsonObject> Status(const FGuid& Id, ESession Session)
		{
			const bool bOwned = Owned && Owned->Id == Id;
			const TCHAR* State;
			if (bOwned)
			{
				State = Owned->bStopRequested ? TEXT("stopping") :
					Session == ESession::Queued ? TEXT("queued") : Session == ESession::Starting ? TEXT("starting") : TEXT("active");
			}
			else
			{
				State = Session != ESession::Idle ? TEXT("foreign") : KnownTokens.Contains(Id) ? TEXT("released") : TEXT("absent");
			}
			auto Data = MakeShared<FJsonObject>();
			Data->SetStringField(TEXT("session_id"), Id.ToString(EGuidFormats::DigitsWithHyphensLower));
			Data->SetStringField(TEXT("ownership_epoch"), Epoch.ToString(EGuidFormats::DigitsWithHyphensLower));
			Data->SetStringField(TEXT("state"), State);
			Data->SetBoolField(TEXT("owned"), bOwned);
			Data->SetBoolField(TEXT("editor_busy"), Session != ESession::Idle);
			int32 ContextCount = 0;
			for (const FWorldContext& Context : GEngine->GetWorldContexts())
				if (Context.WorldType == EWorldType::PIE && Context.World()) ++ContextCount;
			Data->SetNumberField(TEXT("active_context_count"), ContextCount);
			if (UWorld* World = GEditor->GetEditorWorldContext().World())
			{
				Data->SetStringField(TEXT("world_path"), World->GetPathName());
				if (ULevel* Level = World->GetCurrentLevel()) Data->SetStringField(TEXT("level_path"), Level->GetPathName());
			}
			if (bOwned) Data->SetStringField(TEXT("mode"), Owned->Mode);
			return Data;
		}

		bool CheckEpoch(const TSharedPtr<FJsonObject>& Params, const FGuid& Id, TSharedPtr<FJsonObject>& Response)
		{
			if (!Params->HasField(TEXT("expected_ownership_epoch"))) return true;
			FGuid Expected;
			FString Text;
			if (!Params->TryGetStringField(TEXT("expected_ownership_epoch"), Text) || !IsCanonicalId(Text, Expected))
			{
				BuildErrorResponse(Response, TEXT("expected_ownership_epoch must be a canonical lowercase UUID."), TEXT("INVALID_OWNERSHIP_EPOCH"));
				return false;
			}
			if (Expected != Epoch)
			{
				BuildErrorResponse(Response, TEXT("The editor's PIE ownership generation changed."), TEXT("PIE_OWNERSHIP_EPOCH_CHANGED"), Status(Id, Observe()));
				return false;
			}
			return true;
		}

		void ApplyStop(ESession Session)
		{
			if (!Owned || !Owned->bStopRequested || Owned->bEndRequested) return;
			if (Session == ESession::Queued)
			{
				// CancelRequestPlaySession clears both engine slots. Observe has proved there is no active session.
				Owned->bEndRequested = true;
				GEditor->CancelRequestPlaySession();
			}
			else if (Session == ESession::Active)
			{
				Owned->bEndRequested = true;
				// The engine clears its end request in EndPlayMap before launching a replacement.
				GEditor->RequestEndPlayMap();
			}
		}

		void StartOwned(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& Response)
		{
			FGuid Id;
			if (!ReadId(Params, Id, Response) || !CheckEpoch(Params, Id, Response)) return;
			FString Mode = TEXT("viewport");
			if (Params->HasField(TEXT("mode")) && (!Params->HasTypedField<EJson::String>(TEXT("mode")) ||
				!Params->TryGetStringField(TEXT("mode"), Mode) ||
				(!Mode.Equals(TEXT("viewport"), ESearchCase::CaseSensitive) && !Mode.Equals(TEXT("new_window"), ESearchCase::CaseSensitive))))
			{
				BuildErrorResponse(Response, TEXT("Owned in-process PIE requires viewport or new_window."), TEXT("INVALID_PIE_MODE"));
				return;
			}
			ESession Session = Observe();
			if (KnownTokens.Contains(Id) && (!Owned || Owned->Id != Id))
			{
				BuildErrorResponse(Response, TEXT("This PIE token was released. Use a new UUID for another start."), TEXT("PIE_SESSION_RELEASED"), Status(Id, Session));
				return;
			}
			const bool bRepeat = Owned && Owned->Id == Id && Owned->Mode == Mode;
			if (!bRepeat && Session != ESession::Idle)
			{
				BuildErrorResponse(Response, TEXT("Another play request or play session occupies this editor."), TEXT("PIE_SESSION_CONFLICT"), Status(Id, Session));
				return;
			}
			if (!bRepeat)
			{
				if (KnownTokens.Num() >= TokenLimit)
				{
					BuildErrorResponse(Response, TEXT("This editor has reached its PIE token history limit."), TEXT("PIE_OWNERSHIP_LIMIT"), Status(Id, Session));
					return;
				}
				FRequestPlaySessionParams Play;
				if (Mode == TEXT("viewport"))
				{
					auto* LevelEditor = FModuleManager::GetModulePtr<FLevelEditorModule>(TEXT("LevelEditor"));
					auto Viewport = LevelEditor ? LevelEditor->GetFirstActiveViewport() : nullptr;
					if (!Viewport)
					{
						BuildErrorResponse(Response, TEXT("The editor has no active level viewport."), TEXT("PIE_VIEWPORT_UNAVAILABLE"));
						return;
					}
					Play.DestinationSlateViewport = TWeakPtr<IAssetViewport>(Viewport);
				}
				KnownTokens.Add(Id);
				GEditor->RequestPlaySession(Play);
				const auto Queued = GEditor->GetPlaySessionRequest();
				if (!Queued || !Queued->EditorPlaySettings)
				{
					BuildErrorResponse(Response, TEXT("The editor did not retain the requested PIE session."), TEXT("PIE_REQUEST_UNAVAILABLE"));
					return;
				}
				// These are the engine's private per-request settings. Keep owned PIE inside this editor process.
				Queued->EditorPlaySettings->SetRunUnderOneProcess(true);
				Queued->EditorPlaySettings->SetPlayNetMode(EPlayNetMode::PIE_Standalone);
				Queued->EditorPlaySettings->SetPlayNumberOfClients(1);
				Queued->EditorPlaySettings->bLaunchSeparateServer = false;
				Owned.Emplace(FOwnedPlayRequest{Id, Mode, Queued->EditorPlaySettings.Get()});
				Session = Observe();
			}
			auto Data = Status(Id, Session);
			Data->SetBoolField(TEXT("requested"), !bRepeat);
			BuildSuccessResponse(Response, Data);
		}

		void StopOwned(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& Response)
		{
			FGuid Id;
			if (!ReadId(Params, Id, Response) || !CheckEpoch(Params, Id, Response)) return;
			const ESession Session = Observe();
			const bool bRequest = Owned && Owned->Id == Id && !Owned->bStopRequested;
			if (bRequest)
			{
				Owned->bStopRequested = true;
				ApplyStop(Session);
				if (Session == ESession::Starting && !PendingStop.IsValid())
				{
					// RequestEndPlayMap only queues an end once PlayWorld exists. Check native identity on each attempt.
					PendingStop = FTSTicker::GetCoreTicker().AddTicker(FTickerDelegate::CreateLambda([](float)
					{
						if (GEditor && !IsEngineExitRequested())
						{
							const ESession Current = Observe();
							if (Owned && Owned->bStopRequested && Current == ESession::Starting) return true;
							ApplyStop(Current);
						}
						PendingStop.Reset();
						return false;
					}));
				}
			}
			else if (!Owned || Owned->Id != Id)
			{
				if (KnownTokens.Num() >= TokenLimit && !KnownTokens.Contains(Id))
				{
					BuildErrorResponse(Response, TEXT("This editor has reached its PIE token history limit."), TEXT("PIE_OWNERSHIP_LIMIT"), Status(Id, Session));
					return;
				}
				KnownTokens.Add(Id);
			}
			auto Data = Status(Id, Observe());
			Data->SetBoolField(TEXT("requested_stop"), bRequest);
			BuildSuccessResponse(Response, Data);
		}

		void GetOwnership(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& Response)
		{
			FGuid Id;
			if (ReadId(Params, Id, Response) && CheckEpoch(Params, Id, Response)) BuildSuccessResponse(Response, Status(Id, Observe()));
		}
	}

	bool IsCurrentPieEpoch(const FString& Expected)
	{
		return Epoch.IsValid() && Expected == Epoch.ToString(EGuidFormats::DigitsWithHyphensLower);
	}

	void RegisterOwnedPieHandlers(FMCPCommandRegistry& Registry)
	{
		if (!Epoch.IsValid()) Epoch = FGuid::NewGuid();
		Registry.Register(TEXT("start_pie_owned"), &StartOwned);
		Registry.Register(TEXT("stop_pie_owned"), &StopOwned);
		Registry.Register(TEXT("get_pie_ownership"), &GetOwnership);
	}

	void ShutdownOwnedPieHandlers()
	{
		Epoch.Invalidate();
		if (PendingStop.IsValid()) FTSTicker::GetCoreTicker().RemoveTicker(PendingStop);
		PendingStop.Reset();
		if (GEditor && Owned && !IsEngineExitRequested())
		{
			const ESession Session = Observe();
			if (Owned)
			{
				Owned->bStopRequested = true;
				ApplyStop(Session);
			}
		}
		Owned.Reset();
		KnownTokens.Reset();
	}

#if WITH_DEV_AUTOMATION_TESTS
	void WithOwnedPieHistoryHeadroomForTest(int32 AdditionalSlots, TFunctionRef<void()> Run)
	{
		TGuardValue<int32> Scope(TokenLimit, KnownTokens.Num() + AdditionalSlots);
		Run();
	}
#endif
}
