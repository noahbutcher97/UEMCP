// Copyright Noah Butcher. All Rights Reserved.
#pragma once

#include "Editor.h"
#include "Editor/TransBuffer.h"
#include "Templates/UnrealTemplate.h"
#include "UObject/Package.h"
#include "UObject/StrongObjectPtr.h"
#include "UObject/UObjectGlobals.h"
#include "UObject/UObjectHash.h"

namespace UEMCP::Tests
{
	/** Keep the caller's full Undo/Redo history alive while fixture callbacks use their own buffer. */
	class FScopedFixtureHistory
	{
		TStrongObjectPtr<UTransactor> Previous{GEditor->Trans.Get()};
		TStrongObjectPtr<UTransBuffer> Owned{NewObject<UTransBuffer>()};
		TGuardValue<decltype(GEditor->Trans)> UseOwned{GEditor->Trans, Owned.Get()};
	public:
		FScopedFixtureHistory()
		{
			Owned->Initialize(8 * 1024 * 1024);
		}
		~FScopedFixtureHistory()
		{
			// Asset and GC callbacks run before the caller's buffer is restored.
			if (Owned->GetQueueLength()) ReleaseTransactions();
		}
		UTransBuffer* Get() const { return Owned.Get(); }
		UTransBuffer* operator->() const { return Owned.Get(); }
		void ReleaseTransactions()
		{
			Owned->Reset(NSLOCTEXT("UEMCPTests", "ReleaseFixtureTransactions", "Release fixture transactions"));
		}
	};

	/** Only for a package created by this fixture. External UObject references remain valid. */
	inline void ReleaseFixturePackageFlags(UPackage& Package)
	{
		Package.SetDirtyFlag(false);
		Package.ClearFlags(RF_Standalone);
		// Metadata and generated objects may have their own standalone flag.
		ForEachObjectWithPackage(&Package, [](UObject* Object)
		{
			Object->ClearFlags(RF_Standalone);
			return true;
		});
	}
}
