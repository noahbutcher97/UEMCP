// Copyright Noah Butcher. All Rights Reserved.
#pragma once

#include "Misc/AutomationTest.h"
#include "ScopedTransaction.h"
#include "UEMCPFixtureLifetime.h"
#include "UEMCPTestObject.h"

namespace UEMCP::Tests
{
	/** Enclosing caller of an animation fixture. Its Undo history and strong asset reference outlive teardown. */
	class FAnimationFixtureCaller
	{
		FAutomationTestBase& Test;
		FScopedFixtureHistory CallerHistory;
		TStrongObjectPtr<UUEMCPTestObject> Unrelated{NewObject<UUEMCPTestObject>(GetTransientPackage(), NAME_None, RF_Transactional)};
		TStrongObjectPtr<UObject> Owner;
		TWeakObjectPtr<UObject> Asset, BorrowedInput;
		TWeakObjectPtr<UPackage> Package;

	public:
		explicit FAnimationFixtureCaller(FAutomationTestBase& InTest) : Test(InTest) {}
		bool SeedRedo()
		{
			{
				FScopedTransaction Edit(NSLOCTEXT("UEMCPTests", "AnimationFixtureCallerEdit", "Edit unrelated caller object"));
				Unrelated->Modify();
				Unrelated->IntValue = 83;
			}
			return Test.TestTrue(TEXT("Unrelated caller has a pending Redo"), CallerHistory->Undo());
		}
		void Retain(UObject& EditedAsset, UObject& Source)
		{
			Owner.Reset(&EditedAsset);
			Asset = &EditedAsset;
			Package = EditedAsset.GetOutermost();
			BorrowedInput = &Source;
		}
		~FAnimationFixtureCaller()
		{
			if (Asset.IsExplicitlyNull()) return;
			CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
			Test.TestTrue(TEXT("External owner preserves the edited animation asset"), Asset.IsValid());
			Test.TestTrue(TEXT("Borrowed engine input survives fixture teardown"), BorrowedInput.IsValid());
			Test.TestTrue(TEXT("Fixture restores caller history"), GEditor->Trans.Get() == CallerHistory.Get());
			Test.TestTrue(TEXT("Caller Redo executes after fixture"), CallerHistory->Redo());
			Test.TestEqual(TEXT("Caller Redo restores unrelated value"), Unrelated->IntValue, 83);
			Test.TestTrue(TEXT("Caller Undo executes after fixture"), CallerHistory->Undo());
			Owner.Reset();
			CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
			Test.TestFalse(TEXT("Edited animation asset releases with final owner"), Asset.IsValid());
			Test.TestFalse(TEXT("Animation package releases with final owner"), Package.IsValid());
		}
	};
}
