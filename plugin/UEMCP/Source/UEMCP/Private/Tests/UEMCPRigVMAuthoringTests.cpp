// Copyright Noah Butcher. All Rights Reserved.
#if WITH_DEV_AUTOMATION_TESTS && WITH_EDITOR
#include "Dom/JsonObject.h"
#include "Factories/Factory.h"
#include "MCPCommandRegistry.h"
#include "Misc/AutomationTest.h"
#include "RigVMModel/RigVMClient.h"
#include "RigVMModel/RigVMController.h"
#include "RigVMModel/RigVMGraph.h"
#include "RigVMModel/RigVMLink.h"
#include "RigVMModel/RigVMPin.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "UEMCPFixtureLifetime.h"
#include "UObject/Package.h"
#include "UObject/StrongObjectPtr.h"
#if __has_include("RigVMEditorAsset.h")
#include "RigVMEditorAsset.h"
#else
#include "RigVMBlueprint.h"
#endif

namespace UEMCP::RigVMAuthoringTests
{
	using FJson = TSharedPtr<FJsonObject>;

	FJson Parse(const FString& Text)
	{
		FJson Result;
		FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Result);
		return Result;
	}

	FJson Call(const TCHAR* Command, const FJson& Args)
	{
		FJson Response;
		FMCPCommandRegistry::Get().Dispatch(Command, Args, Response);
		return Response;
	}

	FString Code(const FJson& Response)
	{
		FString Value;
		if (Response) Response->TryGetStringField(TEXT("code"), Value);
		return Value;
	}

	FJson Result(const FJson& Response)
	{
		const FJson* Value = nullptr;
		return Response && Response->TryGetObjectField(TEXT("result"), Value) ? *Value : nullptr;
	}

	/** An unsaved Control Rig Blueprint, made through the engine's own factory without linking ControlRig. */
	struct FRig
	{
		FString Path;
		TStrongObjectPtr<UPackage> Package;
		TStrongObjectPtr<UObject> Asset;
		IRigVMClientHost* Host = nullptr;

		FRig()
		{
			UClass* FactoryClass = LoadClass<UFactory>(nullptr, TEXT("/Script/ControlRigEditor.ControlRigBlueprintFactory"), nullptr, LOAD_NoWarn | LOAD_Quiet);
			if (!FactoryClass) return;
			const FString Name = TEXT("CR_") + FGuid::NewGuid().ToString(EGuidFormats::Digits);
			Path = TEXT("/Game/__UEMCPTests/") + Name;
			Package.Reset(CreatePackage(*Path));
			UFactory* Factory = NewObject<UFactory>(GetTransientPackage(), FactoryClass);
			Asset.Reset(Factory->FactoryCreateNew(Factory->GetSupportedClass(), Package.Get(), *Name, RF_Public | RF_Standalone | RF_Transactional, nullptr, GWarn));
			Host = Cast<IRigVMClientHost>(Asset.Get());
		}
		~FRig()
		{
			if (!Package) return;
			Tests::ReleaseFixturePackageFlags(*Package);
			Asset.Reset();
			Package.Reset();
			CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
		}
		FJson Args() const
		{
			FJson Value = MakeShared<FJsonObject>();
			Value->SetStringField(TEXT("asset_path"), Path);
			return Value;
		}
		FString Revision() const
		{
			const FJson Read = Result(Call(TEXT("get_rigvm_graph"), Args()));
			return Read ? Read->GetStringField(TEXT("revision")) : FString();
		}
		FJson Edit(const TCHAR* Operations, const FString& Revision) const
		{
			FJson Value = Args();
			Value->SetStringField(TEXT("expected_revision"), Revision);
			Value->SetArrayField(TEXT("operations"), Parse(FString::Printf(TEXT("{\"o\":%s}"), Operations))->GetArrayField(TEXT("o")));
			return Call(TEXT("edit_rigvm_graph"), Value);
		}
		FJson Edit(const TCHAR* Operations) const { return Edit(Operations, Revision()); }
		void AddFloatVariable(const TCHAR* Name) const
		{
#if __has_include("RigVMEditorAsset.h")
			Cast<IRigVMEditorAssetInterface>(Asset.Get())->AddMemberVariable(Name, TEXT("float"));
#else
			CastChecked<URigVMBlueprint>(Asset.Get())->AddMemberVariable(Name, TEXT("float"));
#endif
		}
	};

	const TCHAR* const Build = TEXT("[")
		TEXT("{\"op\":\"add_node\",\"name\":\"Sum\",\"struct\":\"/Script/RigVM.RigVMFunction_MathFloatAdd\",\"position\":[100,50]},")
		TEXT("{\"op\":\"add_node\",\"name\":\"Wave\",\"struct\":\"/Script/RigVM.RigVMFunction_MathFloatSin\",\"position\":[300,50]},")
		TEXT("{\"op\":\"set_default\",\"pin\":\"Sum.B\",\"value\":\"2.5\"},")
		TEXT("{\"op\":\"connect\",\"source\":\"Sum.Result\",\"target\":\"Wave.Value\"}]");
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FUEMCPRigVMAuthoring, "UEMCP.RigVM.GraphEditing",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FUEMCPRigVMAuthoring::RunTest(const FString&)
{
	using namespace UEMCP::RigVMAuthoringTests;
	FRig Rig;
	UEMCP::Tests::FScopedFixtureHistory History;
	if (!Rig.Package)
	{
		AddInfo(TEXT("Skipped: Control Rig is not enabled in this project"));
		return true;
	}
	if (!TestNotNull(TEXT("The engine factory creates a rig with a graph model"), Rig.Host)) return false;
	URigVMGraph* Graph = Rig.Host->GetRigVMClient()->GetDefaultModel();
	if (!TestNotNull(TEXT("The rig has a main graph"), Graph)) return false;
	const FString Original = Rig.Revision();
	TestEqual(TEXT("Reading twice gives the same revision"), Rig.Revision(), Original);

	const FJson Search = Result(Call(TEXT("find_rigvm_node_types"), Parse(TEXT("{\"query\":\"MathFloatAdd\"}"))));
	TestTrue(TEXT("Search finds a node type with its pins"), Search && !Search->GetArrayField(TEXT("units")).IsEmpty() &&
		Search->GetArrayField(TEXT("units"))[0]->AsObject()->GetArrayField(TEXT("pins")).Num() >= 3);

	const FJson Built = Result(Rig.Edit(Build));
	if (!TestTrue(TEXT("A batch adds, sets and connects"), Built.IsValid())) return false;
	TestEqual(TEXT("The reply returns the touched nodes"), Built->GetArrayField(TEXT("nodes")).Num(), 2);
	TestEqual(TEXT("The reply's revision matches a new read"), Built->GetStringField(TEXT("revision")), Rig.Revision());
	const URigVMPin* Default = Graph->FindPin(TEXT("Sum.B"));
	const URigVMPin* Linked = Graph->FindPin(TEXT("Wave.Value"));
	TestTrue(TEXT("The model holds the default"), Default && FMath::IsNearlyEqual(FCString::Atof(*Default->GetDefaultValue()), 2.5f));
	TestTrue(TEXT("The model holds the link"), Linked && Linked->GetSourceLinks().Num() == 1);
	TestTrue(TEXT("The package is unsaved"), Rig.Package->IsDirty());

	const FString Edited = Rig.Revision();
	TestEqual(TEXT("A stale revision is refused"), Code(Rig.Edit(TEXT("[{\"op\":\"remove_node\",\"node\":\"Sum\"}]"), Original)), FString(TEXT("STALE_GRAPH")));

	struct FRefusal { const TCHAR* Operations; const TCHAR* Code; };
	for (const FRefusal& Case : {
		FRefusal{ TEXT("[{\"op\":\"remove_node\",\"node\":\"Sum\"},{\"op\":\"remove_node\",\"node\":\"Missing\"}]"), TEXT("NODE_NOT_FOUND") },
		FRefusal{ TEXT("[{\"op\":\"add_node\",\"name\":\"Extra\",\"struct\":\"/Script/RigVM.RigVMFunction_MathFloatSin\"},{\"op\":\"add_node\",\"name\":\"Sum\",\"struct\":\"/Script/RigVM.RigVMFunction_MathFloatSin\"}]"), TEXT("DUPLICATE_NAME") },
		FRefusal{ TEXT("[{\"op\":\"set_default\",\"pin\":\"Sum.B\",\"value\":\"9\"},{\"op\":\"set_default\",\"pin\":\"Wave.Value\",\"value\":\"1\"}]"), TEXT("INPUT_CONNECTED") },
		FRefusal{ TEXT("[{\"op\":\"move_node\",\"node\":\"Sum\",\"position\":[1,2]},{\"op\":\"set_default\",\"pin\":\"Sum.B\",\"value\":\"not a number\"}]"), TEXT("INVALID_VALUE") },
		FRefusal{ TEXT("[{\"op\":\"disconnect\",\"source\":\"Sum.Result\",\"target\":\"Wave.Value\"},{\"op\":\"disconnect\",\"source\":\"Sum.Result\",\"target\":\"Wave.Value\"}]"), TEXT("LINK_NOT_FOUND") },
		FRefusal{ TEXT("[{\"op\":\"connect\",\"source\":\"Wave.Result\",\"target\":\"Sum.A\"}]"), TEXT("OPERATION_REFUSED") },
		FRefusal{ TEXT("[{\"op\":\"add_node\",\"name\":\"Speed\",\"variable\":\"Speed\",\"access\":\"get\"}]"), TEXT("VARIABLE_NOT_FOUND") },
		FRefusal{ TEXT("[{\"op\":\"add_node\",\"name\":\"Bad\",\"struct\":\"/Script/RigVM.NoSuchNode\"}]"), TEXT("NODE_TYPE_NOT_FOUND") } })
	{
		Rig.Package->SetDirtyFlag(false);
		TestEqual(FString::Printf(TEXT("%s is refused"), Case.Code), Code(Rig.Edit(Case.Operations)), FString(Case.Code));
		TestEqual(FString::Printf(TEXT("%s changes nothing"), Case.Code), Rig.Revision(), Edited);
		TestFalse(FString::Printf(TEXT("%s leaves the package clean"), Case.Code), Rig.Package->IsDirty());
	}

	URigVMController* Controller = Rig.Host->GetRigVMClient()->GetOrCreateController(Graph);
	TestTrue(TEXT("One Undo removes the whole batch"), Controller->Undo() && Rig.Revision() == Original);
	TestTrue(TEXT("One Redo restores it"), Controller->Redo() && Rig.Revision() == Edited);

	// These two units have the same class, pins and defaults, so only the struct tells them apart.
	const bool bAdded = Result(Rig.Edit(TEXT("[{\"op\":\"add_node\",\"name\":\"Same\",\"struct\":\"/Script/RigVM.RigVMFunction_MathFloatAdd\"}]"))).IsValid();
	const FString WithAdd = Rig.Revision();
	const bool bReverted = Controller->Undo() && Rig.Revision() == Edited;
	const bool bSubtracted = Result(Rig.Edit(TEXT("[{\"op\":\"add_node\",\"name\":\"Same\",\"struct\":\"/Script/RigVM.RigVMFunction_MathFloatSub\"}]"))).IsValid();
	TestTrue(TEXT("The revision tells node types apart"), bAdded && bReverted && bSubtracted && Rig.Revision() != WithAdd);
	TestTrue(TEXT("The node type check is undone"), Controller->Undo() && Rig.Revision() == Edited);

	Rig.AddFloatVariable(TEXT("Speed"));
	TestTrue(TEXT("A variable getter replaces an existing link"), Result(Rig.Edit(TEXT("[{\"op\":\"add_node\",\"name\":\"ReadSpeed\",\"variable\":\"Speed\",\"access\":\"get\"},{\"op\":\"connect\",\"source\":\"ReadSpeed.Value\",\"target\":\"Wave.Value\",\"replace\":true}]"))).IsValid());
	Linked = Graph->FindPin(TEXT("Wave.Value"));
	TestTrue(TEXT("The replaced link comes from the getter"), Linked && Linked->GetSourceLinks().Num() == 1 && Linked->GetSourceLinks()[0]->GetSourcePin()->GetPinPath() == TEXT("ReadSpeed.Value"));

	const FJson Compiled = Result(Call(TEXT("compile_rigvm_asset"), Rig.Args()));
	TestTrue(TEXT("Compiling reports its outcome"), Compiled && Compiled->HasField(TEXT("compiled")));
	if (Compiled)
		for (const TSharedPtr<FJsonValue>& Error : Compiled->GetArrayField(TEXT("errors"))) AddError(TEXT("Compile: ") + Error->AsString());
	return true;
}
#endif
