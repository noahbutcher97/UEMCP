// Copyright Noah Butcher. All Rights Reserved.
#pragma once

#include "CoreMinimal.h"
#include "Templates/Function.h"

/**
 * Game-thread marshaling for the TCP:55558 dispatch path.
 *
 * `FMCPServerRunnable` runs on a dedicated socket thread (FRunnable). Every
 * registered handler is invoked from that thread via `FMCPCommandRegistry::Dispatch`.
 * Most handlers touch APIs that are documented or known game-thread-only:
 *   - `GEditor->*`            (PIE start/stop, viewport, selection)
 *   - `UObject` reflection    (TFieldIterator, GeneratedClass walks)
 *   - `LoadObject<>` / `LoadClass<>`
 *   - `FKismetEditorUtilities::CompileBlueprint`
 *   - `ThumbnailTools::RenderThumbnail`
 *   - `TObjectIterator<>`
 * Calling these off the game thread risks torn reads, races against the editor
 * tick, and crashes inside Kismet's compiler. Audit F-1 (D79) flagged this as
 * the single highest-severity systemic finding pre-Wave-4.
 *
 * This helper centralizes the queue-and-wait pattern so the migration is
 * a single change at the dispatch site rather than 17 per-handler edits.
 */
namespace UEMCP
{
	/**
	 * Run `Work` on the game thread and block the caller until it returns
	 * (or the timeout elapses).
	 *
	 * - If already on the game thread, runs `Work` inline (no ticker hop) —
	 *   prevents self-deadlock if a handler ever ends up dispatched from GT.
	 * - On non-GT callers, queues `Work` to the core game-thread ticker and
	 *   blocks until it finishes. Returns true when `Work` completed, false on
	 *   timeout or once SetGameThreadCallsStopped(true) is in effect.
	 * - The internal call state is shared; on timeout the caller moves on but
	 *   the queued task can still complete safely without touching freed state.
	 * - The queued task may also be destroyed without running, which is what a
	 *   closing editor does to it.
	 *
	 * CALLER RESPONSIBILITY (D87 audit-queue note): on the timeout path the
	 * outer caller stack frame unwinds, but the queued ticker callback may still
	 * fire afterward. `Work` itself is moved into the ticker lambda and
	 * survives, but anything `Work` captured BY REFERENCE in the caller's
	 * scope does NOT. Capture caller-scope state BY VALUE (or via TSharedPtr /
	 * TSharedRef) — never by reference — when constructing the lambda you
	 * pass to this helper. See FMCPCommandRegistry::Dispatch for the canonical
	 * pattern (handler pointer + TSharedPtr<Params> + TSharedRef<Out>).
	 *
	 * `OutWallClockSeconds`, when non-null, receives the wall-clock time
	 * `Work` spent executing on the game thread (excludes queue wait).
	 * Used by Dispatch to log hitch candidates per handoff §6.
	 */
	bool RunOnGameThread(
		TFunction<void()> Work,
		double TimeoutSeconds = 30.0,
		double* OutWallClockSeconds = nullptr);

	/**
	 * While stopped, RunOnGameThread refuses calls from other threads, and callers already waiting return false within
	 * about 50 ms with their work cancelled if it hasn't started. The module stops calls before it joins the server
	 * thread: the join blocks the game thread, so a call waiting for that thread could only end by timing out.
	 */
	void SetGameThreadCallsStopped(bool bStopped);
	bool AreGameThreadCallsStopped();
}
