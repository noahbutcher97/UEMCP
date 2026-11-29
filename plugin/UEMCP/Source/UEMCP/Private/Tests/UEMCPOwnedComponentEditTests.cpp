// Copyright Noah Butcher. All Rights Reserved.
// Owned, unsaved component edits through the real registry. External transactions
// below are test-owned: these cases do not promise command-owned undo records.
#if WITH_DEV_AUTOMATION_TESTS
#include "CoreMinimal.h"
#include "Misc/AutomationTest.h"
#include "AssetRegistry/AssetRegistryModule.h"
#include "Components/SceneComponent.h"
#include "Dom/JsonObject.h"
#include "Dom/JsonValue.h"
#include "Editor.h"
#include "Editor/TransBuffer.h"
#include "Engine/Blueprint.h"
#include "Engine/BlueprintGeneratedClass.h"
#include "Engine/SCS_Node.h"
#include "Engine/SimpleConstructionScript.h"
#include "GameFramework/Actor.h"
#include "Kismet2/KismetEditorUtilities.h"
#include "Misc/Guid.h"
#include "Misc/ScopeExit.h"
#include "ScopedTransaction.h"
#include "UObject/ObjectKey.h"
#include "UObject/Package.h"
#include "UObject/StrongObjectPtr.h"
#include "UObject/UObjectGlobals.h"
#include "MCPCommandRegistry.h"
#include "UEMCPFixtureLifetime.h"

namespace UEMCP::OwnedComponentEdit::Tests
{
	struct FFixture
	{
		UEMCP::Tests::FScopedFixtureHistory History;
		TStrongObjectPtr<UPackage> Package;
		TStrongObjectPtr<UBlueprint> Blueprint;
		FString Path;
		bool bAnnounced = false;
		FFixture()
		{
			const FString Leaf = TEXT("BP_OwnedEdit_") + FGuid::NewGuid().ToString(EGuidFormats::Digits);
			Path = TEXT("/Game/__UEMCPTests/") + Leaf;
			Package.Reset(CreatePackage(*Path));
			if (!Package.IsValid()) return;
			Blueprint.Reset(FKismetEditorUtilities::CreateBlueprint(AActor::StaticClass(), Package.Get(),
				FName(*Leaf), BPTYPE_Normal, UBlueprint::StaticClass(), UBlueprintGeneratedClass::StaticClass()));
		}
		USceneComponent* CreateScene()
		{
			if (!Blueprint.IsValid() || !Blueprint->SimpleConstructionScript) return nullptr;
			USCS_Node* Node = Blueprint->SimpleConstructionScript->CreateNode(USceneComponent::StaticClass(), TEXT("OwnedScene"));
			if (!Node) return nullptr;
			Blueprint->SimpleConstructionScript->AddNode(Node);
			FAssetRegistryModule::AssetCreated(Blueprint.Get());
			bAnnounced = true;
			return Scene();
		}
		~FFixture()
		{
			History.ReleaseTransactions();
			if (Blueprint.IsValid())
			{
				if (bAnnounced) FAssetRegistryModule::AssetDeleted(Blueprint.Get());
				Blueprint->ClearFlags(RF_Public | RF_Standalone);
			}
			if (Package.IsValid())
			{
				UEMCP::Tests::ReleaseFixturePackageFlags(*Package.Get());
				Blueprint.Reset();
				Package.Reset();
				CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
			}
		}
		// Re-resolve after edits and undo; never assert a stale template pointer.
		USceneComponent* Scene() const
		{
			if (!Blueprint.IsValid() || !Blueprint->SimpleConstructionScript) return nullptr;
			for (USCS_Node* Node : Blueprint->SimpleConstructionScript->GetAllNodes())
			{
				if (Node && Node->GetVariableName() == TEXT("OwnedScene")) return Cast<USceneComponent>(Node->ComponentTemplate);
			}
			return nullptr;
		}
		TSharedPtr<FJsonObject> Params(const TCHAR* Property, const TSharedPtr<FJsonValue>& Value) const
		{
			auto Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("blueprint_name"), Path);
			Result->SetStringField(TEXT("component_name"), TEXT("OwnedScene"));
			Result->SetStringField(TEXT("property_name"), Property);
			Result->SetField(TEXT("property_value"), Value);
			return Result;
		}
	};

	static bool Ready(FAutomationTestBase& Test)
	{
		return Test.TestTrue(TEXT("Editor with idle transaction system required"),
			IsInGameThread() && GEditor && GEditor->Trans && !GEditor->Trans->IsActive() && GUndo == nullptr);
	}
	static TSharedPtr<FJsonValue> Vector(double X, double Y, double Z)
	{
		return MakeShared<FJsonValueArray>(TArray<TSharedPtr<FJsonValue>>{
			MakeShared<FJsonValueNumber>(X), MakeShared<FJsonValueNumber>(Y), MakeShared<FJsonValueNumber>(Z)});
	}
	static void Dispatch(FAutomationTestBase& Test, const TSharedPtr<FJsonObject>& Params, const FString& ExpectedCode = FString())
	{
		TSharedPtr<FJsonObject> Response;
		FMCPCommandRegistry::Get().Dispatch(TEXT("set_component_property"), Params, Response);
		FString Status, Code;
		if (Response.IsValid())
		{
			Response->TryGetStringField(TEXT("status"), Status);
			Response->TryGetStringField(TEXT("code"), Code);
		}
		Test.TestEqual(TEXT("Envelope status"), Status, ExpectedCode.IsEmpty() ? FString(TEXT("success")) : FString(TEXT("error")));
		Test.TestEqual(TEXT("Exact error code"), Code, ExpectedCode);
		if (ExpectedCode.IsEmpty())
		{
			const TSharedPtr<FJsonObject>* Result = nullptr;
			bool Success = false;
			FString Component, Property;
			if (Response.IsValid() && Response->TryGetObjectField(TEXT("result"), Result))
			{
				(*Result)->TryGetBoolField(TEXT("success"), Success);
				(*Result)->TryGetStringField(TEXT("component"), Component);
				(*Result)->TryGetStringField(TEXT("property"), Property);
			}
			Test.TestTrue(TEXT("Result reports success"), Success);
			Test.TestEqual(TEXT("Result component"), Component, FString(TEXT("OwnedScene")));
			Test.TestEqual(TEXT("Result property"), Property, Params->GetStringField(TEXT("property_name")));
		}
	}
	static bool Location(FAutomationTestBase& Test, const FFixture& Fixture, const FVector& Expected)
	{
		USceneComponent* Scene = Fixture.Scene();
		return Test.TestNotNull(TEXT("OwnedScene remains resolvable"), Scene)
			&& Test.TestEqual(TEXT("Live template location"), Scene->GetRelativeLocation(), Expected);
	}
}
using namespace UEMCP::OwnedComponentEdit::Tests;

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FOwnedEditValues, "UEMCP.OwnedComponentEdit.LiveValuesAndErrors",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)
bool FOwnedEditValues::RunTest(const FString& Parameters)
{
	if (!Ready(*this)) return false;
	FFixture Fixture;
	if (!TestNotNull(TEXT("Owned scene fixture"), Fixture.CreateScene())) return false;
	Dispatch(*this, Fixture.Params(TEXT("RelativeLocation"), Vector(12, -23, 34)));
	Location(*this, Fixture, FVector(12, -23, 34));
	Dispatch(*this, Fixture.Params(TEXT("RelativeScale3D"), MakeShared<FJsonValueNumber>(2.5)));
	if (USceneComponent* Scene = Fixture.Scene()) TestEqual(TEXT("Scalar broadcasts to vector"), Scene->GetRelativeScale3D(), FVector(2.5));
	else AddError(TEXT("OwnedScene disappeared after scalar edit"));
	Dispatch(*this, Fixture.Params(TEXT("bVisible"), MakeShared<FJsonValueBoolean>(false)));
	if (USceneComponent* Scene = Fixture.Scene()) TestFalse(TEXT("Boolean property changed on live template"), Scene->IsVisible());
	else AddError(TEXT("OwnedScene disappeared after boolean edit"));
	for (int32 Case = 0; Case < 6; ++Case)
	{
		auto Params = Fixture.Params(TEXT("RelativeLocation"), Vector(90, 91, 92));
		FString Code;
		switch (Case)
		{
		case 0: Params->RemoveField(TEXT("property_value")); Code = TEXT("MISSING_PARAMS"); break;
		case 1: Params->SetStringField(TEXT("component_name"), TEXT("MissingScene")); Code = TEXT("COMPONENT_NOT_FOUND"); break;
		case 2: Params->SetStringField(TEXT("property_name"), TEXT("MissingProperty")); Code = TEXT("PROPERTY_NOT_FOUND"); break;
		case 3: Params->SetArrayField(TEXT("property_value"), { MakeShared<FJsonValueNumber>(1), MakeShared<FJsonValueNumber>(2) }); Code = TEXT("PROPERTY_SET_FAILED"); break;
		case 4: Params->SetStringField(TEXT("property_value"), TEXT("invalid vector")); Code = TEXT("PROPERTY_SET_FAILED"); break;
		default: Params->RemoveField(TEXT("component_name")); Code = TEXT("MISSING_PARAMS"); break;
		}
		Dispatch(*this, Params, Code);
		Location(*this, Fixture, FVector(12, -23, 34));
		if (USceneComponent* Scene = Fixture.Scene())
		{
			TestEqual(TEXT("Rejected edit preserves scale"), Scene->GetRelativeScale3D(), FVector(2.5));
			TestFalse(TEXT("Rejected edit preserves visibility"), Scene->IsVisible());
		}
	}
	TestEqual(TEXT("Commands do not create owned transactions"), Fixture.History->GetQueueLength(), 0);
	return true;
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FOwnedEditUndo, "UEMCP.OwnedComponentEdit.ExternalTransactionUndoRedo",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)
bool FOwnedEditUndo::RunTest(const FString& Parameters)
{
	if (!Ready(*this)) return false;
	FFixture Fixture;
	if (!TestNotNull(TEXT("Owned scene fixture"), Fixture.CreateScene())) return false;
	const FVector Before = Fixture.Scene()->GetRelativeLocation();
	{
		FScopedTransaction External(FText::FromString(TEXT("Owned external component edit")));
		Dispatch(*this, Fixture.Params(TEXT("RelativeLocation"), Vector(11, 22, 33)));
	}
	Location(*this, Fixture, FVector(11, 22, 33));
	TestEqual(TEXT("One external undo record"), Fixture.History->GetQueueLength(), 1);
	TestTrue(TEXT("External transaction undo succeeds"), Fixture.History->Undo());
	Location(*this, Fixture, Before);
	TestTrue(TEXT("External transaction redo succeeds"), Fixture.History->Redo());
	Location(*this, Fixture, FVector(11, 22, 33));
	return true;
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FOwnedEditRejectedUndo, "UEMCP.OwnedComponentEdit.RejectedEditPreservesPriorUndo",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)
bool FOwnedEditRejectedUndo::RunTest(const FString& Parameters)
{
	if (!Ready(*this)) return false;
	FFixture Fixture;
	if (!TestNotNull(TEXT("Owned scene fixture"), Fixture.CreateScene())) return false;
	const FVector Before = Fixture.Scene()->GetRelativeLocation();
	{
		FScopedTransaction Prior(FText::FromString(TEXT("Owned prior valid edit")));
		Dispatch(*this, Fixture.Params(TEXT("RelativeLocation"), Vector(44, 55, 66)));
	}
	// No external transaction around the rejection: Modify alone must not
	// replace the valid record. Rejections inside transactions are unqualified.
	Dispatch(*this, Fixture.Params(TEXT("RelativeLocation"), MakeShared<FJsonValueString>(TEXT("invalid vector"))), TEXT("PROPERTY_SET_FAILED"));
	Location(*this, Fixture, FVector(44, 55, 66));
	TestEqual(TEXT("Rejected edit adds no undo record"), Fixture.History->GetQueueLength(), 1);
	TestTrue(TEXT("Prior valid edit remains undoable"), Fixture.History->Undo());
	Location(*this, Fixture, Before);
	TestTrue(TEXT("Prior valid edit remains redoable"), Fixture.History->Redo());
	Location(*this, Fixture, FVector(44, 55, 66));
	return true;
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FOwnedEditFixtureExternalOwner, "UEMCP.OwnedComponentEdit.FixtureExternalOwner",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)
bool FOwnedEditFixtureExternalOwner::RunTest(const FString&)
{
	if (!Ready(*this)) return false;
	TStrongObjectPtr<UBlueprint> Owner;
	TWeakObjectPtr<UBlueprint> Blueprint;
	TStrongObjectPtr<UTransBuffer> ObservedHistory;
	{
		FFixture Fixture;
		if (!TestNotNull(TEXT("Created a component template"), Fixture.CreateScene())) return false;
		Owner.Reset(Fixture.Blueprint.Get());
		Blueprint = Owner.Get();
		ObservedHistory.Reset(Fixture.History.Get());
		{
			FScopedTransaction Transaction(FText::FromString(TEXT("External owner edits component")));
			Dispatch(*this, Fixture.Params(TEXT("RelativeLocation"), Vector(12, 23, 34)));
		}
		Location(*this, Fixture, FVector(12, 23, 34));
		TestEqual(TEXT("Component edit recorded in fixture history"), ObservedHistory->GetQueueLength(), 1);
	}
	TestEqual(TEXT("Component teardown releases fixture transactions"), ObservedHistory->GetQueueLength(), 0);
	CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
	TestTrue(TEXT("External owner keeps edited Blueprint alive after teardown and GC"), Blueprint.IsValid());
	Owner.Reset();
	CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
	TestFalse(TEXT("Final owner release permits collection of edited Blueprint"), Blueprint.IsValid());
	return true;
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FOwnedEditFixtureInterrupted, "UEMCP.OwnedComponentEdit.FixtureInterruptedEdit",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)
bool FOwnedEditFixtureInterrupted::RunTest(const FString&)
{
	if (!Ready(*this)) return false;
	FFixture Parent;
	if (!TestNotNull(TEXT("Created parent component"), Parent.CreateScene())) return false;
	const FVector Before = Parent.Scene()->GetRelativeLocation();
	{
		FScopedTransaction Transaction(FText::FromString(TEXT("Independent parent component edit")));
		Dispatch(*this, Parent.Params(TEXT("RelativeLocation"), Vector(39, 28, 17)));
	}
	if (!TestTrue(TEXT("Parent edit seeds a Redo"), Parent.History->Undo())) return false;
	Location(*this, Parent, Before);
	TWeakObjectPtr<UBlueprint> Child;
	auto TryChildEdit = [&]()
	{
		FFixture Fixture;
		Child = Fixture.Blueprint.Get();
		if (!TestNotNull(TEXT("Created child component"), Fixture.CreateScene())) return;
		auto Request = Fixture.Params(TEXT("RelativeLocation"), Vector(17, 18, 19));
		Request->SetStringField(TEXT("component_name"), TEXT("MissingOwnedComponent"));
		Dispatch(*this, Request, TEXT("COMPONENT_NOT_FOUND"));
	};
	TryChildEdit();
	CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
	TestFalse(TEXT("Collection retires interrupted child fixture"), Child.IsValid());
	TestTrue(TEXT("Child teardown restores parent transaction buffer"), GEditor->Trans.Get() == Parent.History.Get());
	if (!TestTrue(TEXT("Parent Redo still executes"), Parent.History->Redo())) return false;
	Location(*this, Parent, FVector(39, 28, 17));
	if (!TestTrue(TEXT("Parent Undo still executes"), Parent.History->Undo())) return false;
	Location(*this, Parent, Before);
	return true;
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FOwnedEditFixturePartialSetup, "UEMCP.OwnedComponentEdit.FixturePartialSetup",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)
bool FOwnedEditFixturePartialSetup::RunTest(const FString&)
{
	if (!Ready(*this)) return false;
	IAssetRegistry& Registry = FAssetRegistryModule::GetRegistry();
	TWeakObjectPtr<UBlueprint> Observed;
	TMap<FObjectKey, int32> Announced, Withdrawn;
	const FDelegateHandle Created = Registry.OnInMemoryAssetCreated().AddLambda([&](UObject* Asset)
	{
		++Announced.FindOrAdd(FObjectKey(Asset));
	});
	const FDelegateHandle Deleted = Registry.OnInMemoryAssetDeleted().AddLambda([&](UObject* Asset)
	{
		++Withdrawn.FindOrAdd(FObjectKey(Asset));
	});
	ON_SCOPE_EXIT
	{
		Registry.OnInMemoryAssetCreated().Remove(Created);
		Registry.OnInMemoryAssetDeleted().Remove(Deleted);
	};
	TStrongObjectPtr<UPackage> Owner;
	TWeakObjectPtr<UPackage> Package;
	FObjectKey ObservedKey;
	{
		FFixture Partial;
		if (!TestNotNull(TEXT("Created unpublished Blueprint"), Partial.Blueprint.Get())) return false;
		Observed = Partial.Blueprint.Get();
		ObservedKey = FObjectKey(Partial.Blueprint.Get());
		Owner.Reset(Partial.Package.Get());
		Package = Owner.Get();
	}
	TestEqual(TEXT("Interrupted setup never announced an asset"), Announced.FindRef(ObservedKey), 0);
	TestEqual(TEXT("Interrupted setup never withdrew an unpublished asset"), Withdrawn.FindRef(ObservedKey), 0);
	TestTrue(TEXT("External owner retains package from partial setup"), Package.IsValid());
	Owner.Reset();
	CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
	TestFalse(TEXT("Released partial package is collectible"), Package.IsValid());
	TestFalse(TEXT("Released unpublished Blueprint is collectible"), Observed.IsValid());
	{
		FFixture Complete;
		ObservedKey = FObjectKey(Complete.Blueprint.Get());
		if (!TestNotNull(TEXT("Created and registered complete component fixture"), Complete.CreateScene())) return false;
	}
	TestEqual(TEXT("Completed setup announced its asset once"), Announced.FindRef(ObservedKey), 1);
	TestEqual(TEXT("Completed teardown withdrew its asset once"), Withdrawn.FindRef(ObservedKey), 1);
	return true;
}
#endif
