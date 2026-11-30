// Copyright Noah Butcher. All Rights Reserved.
#if WITH_DEV_AUTOMATION_TESTS
#include "Dom/JsonObject.h"
#include "Editor.h"
#include "MCPCommandRegistry.h"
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
#endif
