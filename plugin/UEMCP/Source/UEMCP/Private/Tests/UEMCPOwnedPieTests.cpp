// Copyright Noah Butcher. All Rights Reserved.
#if WITH_DEV_AUTOMATION_TESTS
#include "Async/Async.h"
#include "Dom/JsonObject.h"
#include "Editor.h"
#include "MCPCommandRegistry.h"
#include "MCPThreadMarshal.h"
#include "OwnedPieHandlers.h"
#include "Misc/AutomationTest.h"
#include "Misc/ScopeExit.h"
#include "PlayInEditorDataTypes.h"
#include "Settings/LevelEditorPlaySettings.h"

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FOwnedPieQueue, "UEMCP.PIEOwnership.QueuedReplacement",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FOwnedPieQueue::RunTest(const FString&)
{
	if (!TestTrue(TEXT("The owned host has an idle editor"), GEditor && !GEditor->IsPlaySessionInProgress() &&
		!GEditor->PlayWorld && !GEditor->IsPlayingOnLocalPCSession() && !GEditor->IsPlaySessionRequestQueued())) return false;

	TWeakObjectPtr<ULevelEditorPlaySettings> TestQueue;
	ON_SCOPE_EXIT
	{
		const auto Queue = GEditor->GetPlaySessionRequest();
		if (TestQueue.IsValid() && Queue && Queue->EditorPlaySettings.Get() == TestQueue.Get() &&
			!GEditor->IsPlayingSessionInEditor() && !GEditor->PlayWorld) GEditor->CancelRequestPlaySession();
	};
	auto Call = [&TestQueue](const TCHAR* Verb, const FString& Id, const FString& Epoch = FString())
	{
		auto Params = MakeShared<FJsonObject>();
		Params->SetStringField(TEXT("session_id"), Id);
		if (FCString::Strcmp(Verb, TEXT("start_pie_owned")) == 0) Params->SetStringField(TEXT("mode"), TEXT("new_window"));
		if (!Epoch.IsEmpty()) Params->SetStringField(TEXT("expected_ownership_epoch"), Epoch);
		TSharedPtr<FJsonObject> Result;
		const bool bWasEmpty = !GEditor->IsPlaySessionRequestQueued();
		UEMCP::FMCPCommandRegistry::Get().Dispatch(Verb, Params, Result);
		if (bWasEmpty)
		{
			if (const auto Queue = GEditor->GetPlaySessionRequest()) TestQueue = Queue->EditorPlaySettings;
		}
		return Result;
	};
	auto State = [&](const TSharedPtr<FJsonObject>& Reply, const TCHAR* Expected)
	{
		const TSharedPtr<FJsonObject>* Result = nullptr;
		return TestTrue(FString::Printf(TEXT("Session state is %s"), Expected), Reply &&
			Reply->TryGetObjectField(TEXT("result"), Result) && (*Result)->GetStringField(TEXT("state")) == Expected);
	};
	auto Error = [&](const TSharedPtr<FJsonObject>& Reply, const TCHAR* Expected)
	{
		FString Code;
		return TestTrue(FString::Printf(TEXT("Refusal is %s"), Expected), Reply && Reply->TryGetStringField(TEXT("code"), Code) && Code == Expected);
	};
	auto Fresh = [] { return FGuid::NewGuid().ToString(EGuidFormats::DigitsWithHyphensLower); };
	const FString A = Fresh(), B = Fresh(), C = Fresh();
	auto First = Call(TEXT("get_pie_ownership"), A);
	if (!State(First, TEXT("absent"))) return false;
	const FString Epoch = First->GetObjectField(TEXT("result"))->GetStringField(TEXT("ownership_epoch"));
	Error(Call(TEXT("start_pie"), A, Epoch), TEXT("PIE_GUARDED_COMMAND_REQUIRED"));
	Error(Call(TEXT("start_pie_owned"), TEXT("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA")), TEXT("INVALID_SESSION_ID"));
	Error(Call(TEXT("get_pie_ownership"), TEXT("short")), TEXT("INVALID_SESSION_ID"));
	Error(Call(TEXT("start_pie_owned"), TEXT("00000000-0000-0000-0000-000000000000")), TEXT("INVALID_SESSION_ID"));
	Error(Call(TEXT("stop_pie_owned"), A, Fresh()), TEXT("PIE_OWNERSHIP_EPOCH_CHANGED"));
	Error(Call(TEXT("start_pie_owned"), A, Fresh()), TEXT("PIE_OWNERSHIP_EPOCH_CHANGED"));
	if (!TestFalse(TEXT("Invalid requests left the real queue empty"), GEditor->IsPlaySessionRequestQueued())) return false;

	auto Started = Call(TEXT("start_pie_owned"), A, Epoch);
	const auto Own = GEditor->GetPlaySessionRequest();
	if (!Own) { AddError(TEXT("Editor did not queue the owned request.")); return false; }
	TestQueue = Own->EditorPlaySettings;
	if (!State(Started, TEXT("queued"))) return false;
	TestTrue(TEXT("First call issued the request"), Started->GetObjectField(TEXT("result"))->GetBoolField(TEXT("requested")));
	auto Repeat = Call(TEXT("start_pie_owned"), A, Epoch);
	if (!State(Repeat, TEXT("queued"))) return false;
	TestFalse(TEXT("Replay did not issue a second request"), Repeat->GetObjectField(TEXT("result"))->GetBoolField(TEXT("requested")));
	State(Call(TEXT("stop_pie_owned"), B, Epoch), TEXT("foreign"));
	Error(Call(TEXT("stop_pie"), B, Epoch), TEXT("PIE_GUARDED_COMMAND_REQUIRED"));
	Error(Call(TEXT("start_pie_owned"), B, Epoch), TEXT("PIE_SESSION_RELEASED"));
	const auto AfterForeignStop = GEditor->GetPlaySessionRequest();
	if (!TestTrue(TEXT("Foreign stop and replay preserved native request"), AfterForeignStop &&
		AfterForeignStop->EditorPlaySettings.Get() == TestQueue.Get())) return false;

	// A manual editor request can replace the queued request before either begins, even in exactly the same mode.
	GEditor->RequestPlaySession(FRequestPlaySessionParams());
	const auto Replacement = GEditor->GetPlaySessionRequest();
	if (!Replacement) { AddError(TEXT("Editor did not queue the manual replacement.")); return false; }
	TestQueue = Replacement->EditorPlaySettings;
	TestTrue(TEXT("Replacement has a distinct request identity"), TestQueue.Get() != Own->EditorPlaySettings.Get());
	State(Call(TEXT("stop_pie_owned"), A, Epoch), TEXT("foreign"));
	TestTrue(TEXT("Stale owner did not cancel manual request"), GEditor->GetPlaySessionRequest() &&
		GEditor->GetPlaySessionRequest()->EditorPlaySettings.Get() == TestQueue.Get());
	if (GEditor->GetPlaySessionRequest() && GEditor->GetPlaySessionRequest()->EditorPlaySettings.Get() == TestQueue.Get())
		GEditor->CancelRequestPlaySession();
	State(Call(TEXT("get_pie_ownership"), A, Epoch), TEXT("released"));
	Error(Call(TEXT("start_pie_owned"), A, Epoch), TEXT("PIE_SESSION_RELEASED"));

	auto Cancelled = Call(TEXT("start_pie_owned"), C, Epoch);
	const auto Last = GEditor->GetPlaySessionRequest();
	if (Last) TestQueue = Last->EditorPlaySettings;
	if (!State(Cancelled, TEXT("queued"))) return false;
	State(Call(TEXT("stop_pie_owned"), C, Epoch), TEXT("released"));
	State(Call(TEXT("stop_pie_owned"), C, Epoch), TEXT("released"));
	TestFalse(TEXT("Owned cancellation left no native queue"), GEditor->IsPlaySessionRequestQueued());
	UEMCP::WithOwnedPieHistoryHeadroomForTest(2, [&]
	{
		const FString Owner = Fresh(), EarlyStop = Fresh(), Extra = Fresh();
		auto Start = Call(TEXT("start_pie_owned"), Owner, Epoch);
		const auto Queue = GEditor->GetPlaySessionRequest();
		if (Queue) TestQueue = Queue->EditorPlaySettings;
		if (!State(Start, TEXT("queued"))) return;
		State(Call(TEXT("stop_pie_owned"), EarlyStop, Epoch), TEXT("foreign"));
		Error(Call(TEXT("stop_pie_owned"), Extra, Epoch), TEXT("PIE_OWNERSHIP_LIMIT"));
		State(Call(TEXT("stop_pie_owned"), Owner, Epoch), TEXT("released"));
		State(Call(TEXT("get_pie_ownership"), Owner, Epoch), TEXT("released"));
		Error(Call(TEXT("start_pie_owned"), Owner, Epoch), TEXT("PIE_SESSION_RELEASED"));
		Error(Call(TEXT("start_pie_owned"), Extra, Epoch), TEXT("PIE_OWNERSHIP_LIMIT"));
	});
	return true;
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FOwnedPieLateStart, "UEMCP.PIEOwnership.TimedOutStart",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

// A caller that gave up on a busy editor cannot take its start back: the queued work still runs once the
// game thread is free. A stop with the same session ID has to retire it, whichever of the two runs first.
bool FOwnedPieLateStart::RunTest(const FString&)
{
	if (!TestTrue(TEXT("The owned host has an idle editor"), GEditor && !GEditor->IsPlaySessionInProgress() &&
		!GEditor->PlayWorld && !GEditor->IsPlayingOnLocalPCSession() && !GEditor->IsPlaySessionRequestQueued())) return false;

	struct FLateCall
	{
		const TCHAR* Verb = nullptr;
		TSharedPtr<FJsonObject> Params;
		TSharedPtr<FJsonObject> Reply;
		bool bRan = false;
	};
	struct FRun
	{
		FLateCall StartAfterStop, StartBeforeStop, LateStop;
		double Deadline = 0;
		int32 IdleTicks = 0;
		bool bPlayBegan = false;
	};
	auto Params = [](const FString& Id)
	{
		auto Object = MakeShared<FJsonObject>();
		Object->SetStringField(TEXT("session_id"), Id);
		return Object;
	};
	auto StartParams = [&Params](const FString& Id)
	{
		auto Object = Params(Id);
		Object->SetStringField(TEXT("mode"), TEXT("new_window"));
		return Object;
	};
	// Dispatch's own marshal, with a wait short enough to expire while this test holds the game thread.
	auto TimesOut = [](const TSharedRef<FRun, ESPMode::ThreadSafe>& Run, FLateCall FRun::* Member)
	{
		return !Async(EAsyncExecution::Thread, [Run, Member]
		{
			return UEMCP::RunOnGameThread([Run, Member]
			{
				FLateCall& Call = (*Run).*Member;
				UEMCP::FMCPCommandRegistry::Get().Dispatch(Call.Verb, Call.Params, Call.Reply);
				Call.bRan = true;
			}, 0.05);
		}).Get();
	};

	const TSharedRef<FRun, ESPMode::ThreadSafe> Run = MakeShared<FRun, ESPMode::ThreadSafe>();
	const FString A = FGuid::NewGuid().ToString(EGuidFormats::DigitsWithHyphensLower);
	const FString B = FGuid::NewGuid().ToString(EGuidFormats::DigitsWithHyphensLower);
	Run->StartAfterStop.Verb = Run->StartBeforeStop.Verb = TEXT("start_pie_owned");
	Run->LateStop.Verb = TEXT("stop_pie_owned");
	Run->StartAfterStop.Params = StartParams(A);
	Run->StartBeforeStop.Params = StartParams(B);
	Run->LateStop.Params = Params(B);

	// A: the start times out, and the stop runs before the late start does.
	TestTrue(TEXT("Start A timed out for its caller"), TimesOut(Run, &FRun::StartAfterStop));
	TSharedPtr<FJsonObject> Stopped;
	UEMCP::FMCPCommandRegistry::Get().Dispatch(TEXT("stop_pie_owned"), Params(A), Stopped);
	const TSharedPtr<FJsonObject>* StopResult = nullptr;
	TestTrue(TEXT("Stop A retires a start that has not run"), Stopped && Stopped->TryGetObjectField(TEXT("result"), StopResult) &&
		(*StopResult)->GetStringField(TEXT("state")) == TEXT("released") && !(*StopResult)->GetBoolField(TEXT("requested_stop")));
	// B: start and stop both time out, and run late in the order they were sent.
	TestTrue(TEXT("Start B timed out for its caller"), TimesOut(Run, &FRun::StartBeforeStop));
	TestTrue(TEXT("Stop B timed out for its caller"), TimesOut(Run, &FRun::LateStop));
	TestFalse(TEXT("No late call ran while the game thread was held"), Run->StartAfterStop.bRan || Run->StartBeforeStop.bRan || Run->LateStop.bRan);
	TestFalse(TEXT("Nothing is queued before the late calls run"), GEditor->IsPlaySessionRequestQueued());

	Run->Deadline = FPlatformTime::Seconds() + 30.0;
	FAutomationTestFramework::Get().EnqueueLatentCommand(MakeShared<FFunctionLatentCommand>([this, Run]
	{
		Run->bPlayBegan |= GEditor->PlayWorld != nullptr || GEditor->IsPlayingSessionInEditor();
		const bool bAllRan = Run->StartAfterStop.bRan && Run->StartBeforeStop.bRan && Run->LateStop.bRan;
		// The editor starts a queued request on a later tick, so keep watching after the last call.
		if (bAllRan) ++Run->IdleTicks;
		if (Run->IdleTicks < 5 && FPlatformTime::Seconds() < Run->Deadline) return false;

		if (!TestTrue(TEXT("Every late call ran after its caller gave up"), bAllRan)) return true;
		FString Code;
		TestTrue(TEXT("Late start A is refused"), Run->StartAfterStop.Reply && Run->StartAfterStop.Reply->TryGetStringField(TEXT("code"), Code) &&
			Code == TEXT("PIE_SESSION_RELEASED"));
		auto State = [](const FLateCall& Call)
		{
			const TSharedPtr<FJsonObject>* Result = nullptr;
			return Call.Reply && Call.Reply->TryGetObjectField(TEXT("result"), Result) ? (*Result)->GetStringField(TEXT("state")) : FString();
		};
		TestEqual(TEXT("Late start B reached the editor queue"), State(Run->StartBeforeStop), FString(TEXT("queued")));
		TestEqual(TEXT("Late stop B cancelled it"), State(Run->LateStop), FString(TEXT("released")));
		TestFalse(TEXT("Play never began"), Run->bPlayBegan);
		TestFalse(TEXT("No play request is left"), GEditor->IsPlaySessionRequestQueued());
		return true;
	}));
	return true;
}
#endif
