// Copyright Noah Butcher. All Rights Reserved.

#if WITH_DEV_AUTOMATION_TESTS

#include "Async/Async.h"
#include "CoreMinimal.h"
#include "HAL/PlatformProcess.h"
#include "HAL/PlatformTime.h"
#include "MCPThreadMarshal.h"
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

#endif // WITH_DEV_AUTOMATION_TESTS
