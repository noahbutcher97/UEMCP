// Copyright Noah Butcher. All Rights Reserved.
#if WITH_DEV_AUTOMATION_TESTS && WITH_EDITOR
#include "Dom/JsonObject.h"
#include "Editor.h"
#include "Factories/MaterialFactoryNew.h"
#include "MCPCommandRegistry.h"
#include "MCPResponseBuilder.h"
#include "Materials/Material.h"
#include "Materials/MaterialExpressionMaterialFunctionCall.h"
#include "Materials/MaterialFunction.h"
#include "Misc/AutomationTest.h"
#include "Misc/PackageName.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "UEMCPFixtureLifetime.h"
#include "UObject/Package.h"

namespace UEMCP::MaterialGraphTests
{
	using FJson = TSharedPtr<FJsonObject>;

	FJson Call(const TCHAR* Command, const FString& Text)
	{
		FJson Args, Response;
		FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Args);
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

	/** An unsaved material or material function, released when the test ends. */
	struct FAsset
	{
		FString Path = TEXT("/Game/__UEMCPTests/MG_") + FGuid::NewGuid().ToString(EGuidFormats::Digits);
		~FAsset()
		{
			if (UPackage* Package = FindPackage(nullptr, *Path)) Tests::ReleaseFixturePackageFlags(*Package);
		}
		UMaterial* MakeMaterial() const
		{
			UMaterialFactoryNew* Factory = NewObject<UMaterialFactoryNew>();
			return Cast<UMaterial>(Factory->FactoryCreateNew(UMaterial::StaticClass(), CreatePackage(*Path), *FPackageName::GetLongPackageAssetName(Path), RF_Public | RF_Standalone | RF_Transactional, nullptr, GWarn));
		}
		FJson Read() const { return Result(Call(TEXT("get_material_graph"), FString::Printf(TEXT("{\"asset_path\":\"%s\",\"representation\":\"source\"}"), *Path))); }
		FString Revision() const { const FJson Graph = Read(); return Graph ? Graph->GetStringField(TEXT("revision")) : FString(); }
		FJson Edit(const TCHAR* Command, const FString& Args) const
		{
			return Call(Command, FString::Printf(TEXT("{\"asset_path\":\"%s\",\"expected_revision\":\"%s\",%s}"), *Path, *Revision(), *Args));
		}
		FString Add(const TCHAR* Kind, const TCHAR* Settings = TEXT("{}")) const
		{
			const FJson Added = Result(Edit(TEXT("create_material_expression"), FString::Printf(TEXT("\"kind\":\"%s\",\"settings\":%s"), Kind, Settings)));
			return Added ? Added->GetStringField(TEXT("created_expression_id")) : FString();
		}
		bool Connect(const FString& From, const FString& To, const TCHAR* Input) const
		{
			return Result(Edit(TEXT("connect_material_expressions"), FString::Printf(TEXT("\"from_expression_id\":\"%s\",\"output_index\":0,\"to_expression_id\":\"%s\",\"input_name\":\"%s\""), *From, *To, Input))).IsValid();
		}
		FJson Node(const FString& Id) const
		{
			const FJson Graph = Read();
			if (Graph) for (const TSharedPtr<FJsonValue>& Row : Graph->GetArrayField(TEXT("nodes"))) if (Row->AsObject()->GetStringField(TEXT("expression_id")) == Id) return Row->AsObject();
			return nullptr;
		}
		FJson Settings(const FString& Id) const { const FJson Row = Node(Id); return Row ? Row->GetObjectField(TEXT("settings")) : MakeShared<FJsonObject>(); }
	};
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FUEMCPMaterialGraphEditing, "UEMCP.MaterialGraph.Editing",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FUEMCPMaterialGraphEditing::RunTest(const FString&)
{
	using namespace UEMCP::MaterialGraphTests;
	FAsset Tint, Surface;
	UEMCP::Tests::FScopedFixtureHistory History;
	if (!TestTrue(TEXT("The function is created"), Result(Call(TEXT("create_material_function"), FString::Printf(TEXT("{\"asset_path\":\"%s\"}"), *Tint.Path))).IsValid())) return false;
	UMaterial* Material = Surface.MakeMaterial();
	if (!TestNotNull(TEXT("The material is created"), Material)) return false;

	const FString Colour = Tint.Add(TEXT("FunctionInput"), TEXT("{\"name\":\"Colour\",\"input_type\":\"Vector3\",\"preview_value\":[1,0.5,0,1],\"use_preview_as_default\":true}"));
	const FString Blend = Tint.Add(TEXT("LinearInterpolate"), TEXT("{\"const_alpha\":0.25}"));
	const FString Output = Tint.Add(TEXT("FunctionOutput"), TEXT("{\"name\":\"Result\"}"));
	if (!TestTrue(TEXT("Typed nodes are added"), !Colour.IsEmpty() && !Blend.IsEmpty() && !Output.IsEmpty())) return false;
	TestEqual(TEXT("The input keeps its type"), Tint.Settings(Colour)->GetStringField(TEXT("input_type")), FString(TEXT("Vector3")));
	TestEqual(TEXT("The input keeps its default"), Tint.Settings(Colour)->GetArrayField(TEXT("preview_value"))[1]->AsNumber(), 0.5);
	TestEqual(TEXT("An input without a type is Scalar"), Tint.Settings(Tint.Add(TEXT("FunctionInput"), TEXT("{\"name\":\"Amount\"}")))->GetStringField(TEXT("input_type")), FString(TEXT("Scalar")));
	TestTrue(TEXT("Every setting is readable"), Tint.Read()->GetBoolField(TEXT("settings_complete")));
	TestTrue(TEXT("The function is wired"), Tint.Connect(Colour, Blend, TEXT("A")) && Tint.Connect(Blend, Output, TEXT("None")));

	const FString Sample = Surface.Add(TEXT("TextureSampleParameter2D"), TEXT("{\"name\":\"Bump\",\"texture\":\"/Engine/EngineMaterials/DefaultNormal\"}"));
	if (!TestFalse(TEXT("A texture parameter is added"), Sample.IsEmpty())) return false;
	TestEqual(TEXT("The sampler follows the texture"), Surface.Settings(Sample)->GetStringField(TEXT("sampler_type")), FString(TEXT("Normal")));
	TestTrue(TEXT("It connects to Normal"), Result(Surface.Edit(TEXT("connect_material_property"), FString::Printf(TEXT("\"from_expression_id\":\"%s\",\"output_index\":0,\"property\":\"Normal\""), *Sample))).IsValid());
	TestEqual(TEXT("A second parameter with that name is refused"), Code(Surface.Edit(TEXT("create_material_expression"), TEXT("\"kind\":\"ScalarParameter\",\"settings\":{\"name\":\"bump\"}"))), FString(TEXT("DUPLICATE_NAME")));
	const FString Mask = Surface.Add(TEXT("ComponentMask"), TEXT("{\"b\":true}"));
	TestTrue(TEXT("A mask takes only the named channels"), Surface.Settings(Mask)->GetBoolField(TEXT("b")) && !Surface.Settings(Mask)->GetBoolField(TEXT("r")));

	const FJson Called = Result(Surface.Edit(TEXT("create_material_expression"), FString::Printf(TEXT("\"kind\":\"FunctionCall\",\"function_path\":\"%s\""), *Tint.Path)));
	if (!TestTrue(TEXT("The material calls the function"), Called.IsValid())) return false;
	const FString CallId = Called->GetStringField(TEXT("created_expression_id"));

	struct FRefusal { const TCHAR* Command; FString Args; const TCHAR* Code; };
	for (const FRefusal& Case : {
		FRefusal{ TEXT("create_material_expression"), TEXT("\"kind\":\"CustomHLSL\""), TEXT("UNSUPPORTED_EXPRESSION") },
		FRefusal{ TEXT("create_material_expression"), TEXT("\"kind\":\"Add\",\"settings\":{\"const_a\":1,\"exponent\":2}"), TEXT("INVALID_SETTING") },
		FRefusal{ TEXT("create_material_expression"), TEXT("\"kind\":\"FunctionInput\",\"settings\":{\"name\":\"Bad\",\"input_type\":\"Colour\"}"), TEXT("INVALID_SETTING") },
		FRefusal{ TEXT("create_material_expression"), TEXT("\"kind\":\"TextureObject\",\"settings\":{\"texture\":\"/Engine/BasicShapes/Cube\"}"), TEXT("INVALID_SETTING") },
		FRefusal{ TEXT("create_material_expression"), TEXT("\"kind\":\"ScalarParameter\""), TEXT("INVALID_SETTING") },
		FRefusal{ TEXT("set_material_expression"), FString::Printf(TEXT("\"expression_id\":\"%s\",\"settings\":{\"input_type\":\"Scalar\"}"), *Colour), TEXT("INTERFACE_IN_USE") },
		FRefusal{ TEXT("delete_material_expression"), FString::Printf(TEXT("\"expression_id\":\"%s\""), *Colour), TEXT("INTERFACE_IN_USE") },
		FRefusal{ TEXT("disconnect_material_input"), FString::Printf(TEXT("\"to_expression_id\":\"%s\",\"input_name\":\"B\""), *Blend), TEXT("NOT_CONNECTED") },
		FRefusal{ TEXT("delete_material_expression"), TEXT("\"expression_id\":\"11111111-1111-4111-8111-111111111111\""), TEXT("EXPRESSION_NOT_FOUND") } })
	{
		const FString Before = Tint.Revision();
		FindPackage(nullptr, *Tint.Path)->SetDirtyFlag(false);
		const FJson Response = Tint.Edit(Case.Command, Case.Args);
		TestEqual(FString::Printf(TEXT("%s %s: %s"), Case.Command, *Case.Args, *UEMCP::SerializeResponse(Response).Left(300)), Code(Response), FString(Case.Code));
		TestEqual(TEXT("A refusal changes nothing"), Tint.Revision(), Before);
		TestFalse(TEXT("A refusal leaves the package clean"), FindPackage(nullptr, *Tint.Path)->IsDirty());
	}

	const FString BeforeRename = Tint.Revision();
	const FJson Renamed = Result(Tint.Edit(TEXT("set_material_expression"), FString::Printf(TEXT("\"expression_id\":\"%s\",\"settings\":{\"name\":\"Tint\"},\"position\":[-400,20]"), *Colour)));
	if (!TestTrue(TEXT("An input in use can be renamed"), Renamed.IsValid())) return false;
	TestTrue(TEXT("The reply names the caller"), Renamed->GetArrayField(TEXT("callers")).Num() == 1 && Renamed->GetArrayField(TEXT("callers"))[0]->AsString() == Surface.Path);
	const FString AfterRename = Tint.Revision();
	TestTrue(TEXT("Undo restores the name"), GEditor->UndoTransaction() && Tint.Revision() == BeforeRename);
	TestTrue(TEXT("Redo renames again"), GEditor->RedoTransaction() && Tint.Revision() == AfterRename);

	const FString BeforeDelete = Tint.Revision();
	const FJson Deleted = Result(Tint.Edit(TEXT("delete_material_expression"), FString::Printf(TEXT("\"expression_id\":\"%s\""), *Blend)));
	if (!TestTrue(TEXT("A node in the middle is deleted"), Deleted.IsValid())) return false;
	TestEqual(TEXT("Its connection goes too"), Deleted->GetNumberField(TEXT("disconnected")), 1.0);
	TestTrue(TEXT("The node is gone"), !Tint.Node(Blend).IsValid());
	TestTrue(TEXT("Undo brings the node and its connections back"), GEditor->UndoTransaction() && Tint.Revision() == BeforeDelete);

	// Compares the connections only: Undo also refreshes the call node, which then shows the input's new name.
	auto Roots = [&Surface] { return UEMCP::SerializeResponse(Surface.Read()->GetObjectField(TEXT("material_inputs"))); };
	const FString BeforeCut = Roots();
	TestTrue(TEXT("A material property is disconnected"), Result(Surface.Edit(TEXT("disconnect_material_input"), TEXT("\"property\":\"Normal\""))).IsValid());
	TestNull(TEXT("Normal has no source"), Material->GetExpressionInputForProperty(MP_Normal)->Expression);
	TestTrue(TEXT("Undo runs"), GEditor->UndoTransaction());
	TestEqual(TEXT("Undo reconnects it"), Roots(), BeforeCut);

	TestTrue(TEXT("The call is deleted"), Result(Surface.Edit(TEXT("delete_material_expression"), FString::Printf(TEXT("\"expression_id\":\"%s\""), *CallId))).IsValid());
	TestTrue(TEXT("An input nobody uses can change type"), Result(Tint.Edit(TEXT("set_material_expression"), FString::Printf(TEXT("\"expression_id\":\"%s\",\"settings\":{\"input_type\":\"Scalar\"}"), *Colour))).IsValid());
	return true;
}
#endif
