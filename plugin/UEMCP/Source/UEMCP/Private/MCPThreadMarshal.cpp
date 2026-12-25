// Copyright Noah Butcher. All Rights Reserved.
#include "MCPThreadMarshal.h"

#include "Containers/Ticker.h"
#include "HAL/PlatformTime.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>

namespace
{
	std::atomic<bool> GStopped{false};

	/**
	 * One queued call. A closing editor destroys its queued tasks without running them, during static destruction, so
	 * this must be safe to destroy in any state. TPromise isn't: it asserts when it's destroyed unfulfilled. The
	 * standard primitives are used because destroying them needs no engine singleton, unlike a pooled FEvent.
	 */
	class FGameThreadCall
	{
	public:
		explicit FGameThreadCall(TFunction<void()>&& InWork) : Work(MoveTemp(InWork)) {}

		void Run()
		{
			TFunction<void()> Taken;
			{
				std::lock_guard<std::mutex> Lock(Mutex);
				if (bCancelled) return;
				Taken = MoveTemp(Work);
			}
			const double Start = FPlatformTime::Seconds();
			Taken();
			{
				std::lock_guard<std::mutex> Lock(Mutex);
				Seconds = FPlatformTime::Seconds() - Start;
				bDone = true;
			}
			Finished.notify_all();
		}

		/** False on timeout, when queued work may still run later, or once calls are stopped, when it never will. */
		bool Wait(double TimeoutSeconds, double* OutSeconds)
		{
			const double Deadline = FPlatformTime::Seconds() + TimeoutSeconds;
			TFunction<void()> Dropped;
			std::unique_lock<std::mutex> Lock(Mutex);
			while (!bDone)
			{
				if (GStopped)
				{
					bCancelled = true;
					Dropped = MoveTemp(Work);
					return false;
				}
				const double Left = Deadline - FPlatformTime::Seconds();
				if (Left <= 0.0) return false;
				Finished.wait_for(Lock, std::chrono::duration<double>(FMath::Min(Left, 0.05)));
			}
			if (OutSeconds) *OutSeconds = Seconds;
			return true;
		}

	private:
		std::mutex Mutex;
		std::condition_variable Finished;
		TFunction<void()> Work;
		double Seconds = 0.0;
		bool bDone = false;
		bool bCancelled = false;
	};
}

namespace UEMCP
{
	bool RunOnGameThread(TFunction<void()> Work, double TimeoutSeconds, double* OutWallClockSeconds)
	{
		// In-thread fast path. Avoids self-deadlock if Dispatch ever fires from GT
		// (commandlet test, console-command bridge, future in-process caller).
		if (IsInGameThread())
		{
			const double Start = FPlatformTime::Seconds();
			Work();
			if (OutWallClockSeconds)
			{
				*OutWallClockSeconds = FPlatformTime::Seconds() - Start;
			}
			return true;
		}

		if (GStopped) return false;

		// Shared, so the queued task can safely outlive an early return on the calling thread.
		TSharedRef<FGameThreadCall, ESPMode::ThreadSafe> Call =
			MakeShared<FGameThreadCall, ESPMode::ThreadSafe>(MoveTemp(Work));

		// Use the editor's frame context, not the socket worker's inherited
		// TaskGraph context. UE 5.8 render tasks require a valid FAppTime context.
		ExecuteOnGameThread(TEXT("UEMCPDispatch"), [Call]() { Call->Run(); });
		return Call->Wait(TimeoutSeconds, OutWallClockSeconds);
	}

	void SetGameThreadCallsStopped(bool bStopped)
	{
		GStopped = bStopped;
	}

	bool AreGameThreadCallsStopped()
	{
		return GStopped;
	}
}
