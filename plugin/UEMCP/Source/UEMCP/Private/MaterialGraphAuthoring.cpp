// Copyright Noah Butcher. All Rights Reserved.
#include "MaterialGraphAuthoring.h"
#include "HandlerCommon.h"
#include "MaterialExpressionSettings.h"
#include "MCPCommandRegistry.h"
#include "MCPResponseBuilder.h"
#include "AssetRegistry/AssetRegistryModule.h"
#include "Editor.h"
#include "MaterialDomain.h"
#include "MaterialEditingLibrary.h"
#include "MaterialShared.h"
#include "ShaderCompiler.h"
#include "Materials/Material.h"
#include "Materials/MaterialFunction.h"
#include "Materials/MaterialExpressionConstant.h"
#include "Materials/MaterialExpressionMultiply.h"
#include "Materials/MaterialExpressionFunctionInput.h"
#include "Materials/MaterialExpressionFunctionOutput.h"
#include "Materials/MaterialExpressionMaterialFunctionCall.h"
#include "Misc/PackageName.h"
#include "Misc/SecureHash.h"
#include "ScopedTransaction.h"
#include "Subsystems/AssetEditorSubsystem.h"
#include "UObject/Package.h"
#include "UObject/UObjectIterator.h"

namespace UEMCP::MaterialAuthoring
{
using FJson = TSharedPtr<FJsonObject>;

// Source identity is intentionally distinct from the legacy editor-wrapper GUIDs.
FString Id(const UMaterialExpression* E)
{
	return E ? E->MaterialExpressionGuid.ToString(EGuidFormats::DigitsWithHyphens) : FString();
}

struct FGraph
{
	UObject* Asset = nullptr;
	UMaterial* Material = nullptr;
	UMaterialFunction* Function = nullptr;
	TArray<UMaterialExpression*> Expressions() const
	{
		TArray<UMaterialExpression*> Result;
		if (Material) for (UMaterialExpression* E : Material->GetExpressions()) if (E) Result.Add(E);
		if (Function) for (UMaterialExpression* E : Function->GetExpressions()) if (E) Result.Add(E);
		return Result;
	}
	void Modify() const
	{
		Asset->SetFlags(RF_Transactional);
		Asset->Modify();
		UObject* Data = Material ? static_cast<UObject*>(Material->GetEditorOnlyData()) : static_cast<UObject*>(Function->GetEditorOnlyData());
		Data->SetFlags(RF_Transactional);
		Data->Modify();
	}
};

bool Fail(FJson& Response, const TCHAR* Code, const FString& Message)
{
	BuildErrorResponse(Response, Message, Code);
	return false;
}

bool Resolve(const FJson& P, FGraph& G, FJson& R)
{
	FString Path;
	if (!P || !P->TryGetStringField(TEXT("asset_path"), Path) || Path.IsEmpty()) return Fail(R, TEXT("INVALID_PARAMS"), TEXT("asset_path is required"));
	G.Asset = FSoftObjectPath(ToObjectPath(Path)).TryLoad();
	G.Material = Cast<UMaterial>(G.Asset);
	G.Function = Cast<UMaterialFunction>(G.Asset);
	if (!G.Material && !G.Function) return Fail(R, TEXT("INVALID_ASSET"), TEXT("Expected a material or regular material function"));
	if (G.Function && G.Function->GetMaterialFunctionUsage() != EMaterialFunctionUsage::Default) return Fail(R, TEXT("UNSUPPORTED_FUNCTION"), TEXT("Layer/blend functions are not supported"));
	TSet<FGuid> Seen;
	for (UMaterialExpression* E : G.Expressions())
	{
		if (!E->MaterialExpressionGuid.IsValid() || Seen.Contains(E->MaterialExpressionGuid)) return Fail(R, TEXT("INVALID_GRAPH_IDENTITY"), TEXT("Missing or duplicate expression GUID; no automatic repair"));
		Seen.Add(E->MaterialExpressionGuid);
	}
	return true;
}

FName InputName(UMaterialExpression* E, int32 Index)
{
	if (auto* Call = Cast<UMaterialExpressionMaterialFunctionCall>(E)) return Call->GetInputNameWithType(Index, false);
	return E->GetInputName(Index);
}

FJson Edge(const FExpressionInput* Input)
{
	FJson R = MakeShared<FJsonObject>();
	R->SetStringField(TEXT("expression_id"), Input ? Id(Input->Expression) : FString());
	R->SetNumberField(TEXT("output_index"), Input ? Input->OutputIndex : 0);
	R->SetNumberField(TEXT("mask"), Input ? Input->Mask : 0);
	R->SetNumberField(TEXT("mask_r"), Input ? Input->MaskR : 0);
	R->SetNumberField(TEXT("mask_g"), Input ? Input->MaskG : 0);
	R->SetNumberField(TEXT("mask_b"), Input ? Input->MaskB : 0);
	R->SetNumberField(TEXT("mask_a"), Input ? Input->MaskA : 0);
	return R;
}

const TMap<FString, EMaterialProperty>& Properties()
{
	static const TMap<FString, EMaterialProperty> Map = {{TEXT("EmissiveColor"), MP_EmissiveColor}, {TEXT("BaseColor"), MP_BaseColor}, {TEXT("Roughness"), MP_Roughness},
		{TEXT("Metallic"), MP_Metallic}, {TEXT("Specular"), MP_Specular}, {TEXT("Normal"), MP_Normal}, {TEXT("Opacity"), MP_Opacity}, {TEXT("OpacityMask"), MP_OpacityMask},
		{TEXT("AmbientOcclusion"), MP_AmbientOcclusion}, {TEXT("WorldPositionOffset"), MP_WorldPositionOffset}, {TEXT("SubsurfaceColor"), MP_SubsurfaceColor}};
	return Map;
}

FJson Snapshot(const FGraph& G)
{
	FJson R = MakeShared<FJsonObject>();
	R->SetStringField(TEXT("asset_path"), G.Asset->GetPathName());
	R->SetStringField(TEXT("shape_version"), TEXT("material-source-v1"));
	TArray<TSharedPtr<FJsonValue>> Nodes;
	bool Complete = true;
	for (UMaterialExpression* E : G.Expressions())
	{
		FJson N = MakeShared<FJsonObject>();
		N->SetStringField(TEXT("expression_id"), Id(E));
		N->SetStringField(TEXT("class_name"), E->GetClass()->GetName());
		FJson Settings = MakeShared<FJsonObject>();
		const FExpressionKind* Kind = FindExpressionKind(E);
		const bool bKnown = Kind && ReadSettings(*Kind, E, *Settings);
		if (Kind) N->SetStringField(TEXT("kind"), Kind->Name);
		N->SetObjectField(TEXT("settings"), Settings);
		TArray<TSharedPtr<FJsonValue>> Position;
		Position.Add(MakeShared<FJsonValueNumber>(E->MaterialExpressionEditorX));
		Position.Add(MakeShared<FJsonValueNumber>(E->MaterialExpressionEditorY));
		N->SetArrayField(TEXT("position"), Position);
		N->SetBoolField(TEXT("settings_complete"), bKnown);
		Complete &= bKnown;
		if (auto* C = Cast<UMaterialExpressionConstant>(E)) N->SetNumberField(TEXT("value"), C->R);
		if (auto* M = Cast<UMaterialExpressionMultiply>(E)) { N->SetNumberField(TEXT("const_a"), M->ConstA); N->SetNumberField(TEXT("const_b"), M->ConstB); }
		if (auto* I = Cast<UMaterialExpressionFunctionInput>(E))
		{
			N->SetStringField(TEXT("name"), I->InputName.ToString());
			N->SetStringField(TEXT("interface_id"), I->Id.ToString());
			N->SetNumberField(TEXT("input_type"), I->InputType);
			N->SetBoolField(TEXT("use_preview_as_default"), I->bUsePreviewValueAsDefault);
			N->SetNumberField(TEXT("preview_value"), I->PreviewValue.X);
		}
		if (auto* O = Cast<UMaterialExpressionFunctionOutput>(E)) { N->SetStringField(TEXT("name"), O->OutputName.ToString()); N->SetStringField(TEXT("interface_id"), O->Id.ToString()); }
		if (auto* C = Cast<UMaterialExpressionMaterialFunctionCall>(E)) N->SetStringField(TEXT("function_path"), C->MaterialFunction ? C->MaterialFunction->GetPathName() : TEXT(""));
		TArray<TSharedPtr<FJsonValue>> Inputs, Outputs;
		for (int32 I = 0; FExpressionInput* Input = E->GetInput(I); ++I)
		{
			FJson Pin = Edge(Input);
			Pin->SetStringField(TEXT("name"), InputName(E, I).ToString());
			Pin->SetNumberField(TEXT("index"), I);
			Inputs.Add(MakeShared<FJsonValueObject>(Pin));
		}
		for (int32 I = 0; I < E->GetOutputs().Num(); ++I)
		{
			FJson Pin = MakeShared<FJsonObject>();
			Pin->SetNumberField(TEXT("index"), I);
			Pin->SetStringField(TEXT("name"), E->GetOutputs()[I].OutputName.ToString());
			Outputs.Add(MakeShared<FJsonValueObject>(Pin));
		}
		N->SetArrayField(TEXT("inputs"), Inputs); N->SetArrayField(TEXT("outputs"), Outputs);
		Nodes.Add(MakeShared<FJsonValueObject>(N));
	}
	R->SetArrayField(TEXT("nodes"), Nodes);
	R->SetBoolField(TEXT("settings_complete"), Complete);
	FJson Roots = MakeShared<FJsonObject>();
	if (G.Material)
	{
		for (int32 P = 0; P < MP_MAX; ++P)
		{
			if (FExpressionInput* Input = G.Material->GetExpressionInputForProperty(static_cast<EMaterialProperty>(P))) Roots->SetObjectField(FString::FromInt(P), Edge(Input));
		}
	}
	R->SetObjectField(TEXT("material_inputs"), Roots);
	const FString Serialized = SerializeResponse(R);
	FTCHARToUTF8 Bytes(*Serialized);
	FSHAHash Hash;
	FSHA1::HashBuffer(Bytes.Get(), Bytes.Length(), Hash.Hash);
	R->SetStringField(TEXT("revision"), Hash.ToString());
	R->SetBoolField(TEXT("dirty"), G.Asset->GetOutermost()->IsDirty());
	return R;
}

bool Guard(const FJson& P, const FGraph& G, FJson& R)
{
	if (!GEditor || !GEditor->CanTransact() || GEditor->PlayWorld || GIsTransacting) return Fail(R, TEXT("EDITOR_BUSY"), TEXT("Requires an idle editor outside PIE and Undo/Redo"));
	if (!G.Asset->GetOutermost()->GetName().StartsWith(TEXT("/Game/"))) return Fail(R, TEXT("READ_ONLY_ROOT"), TEXT("Authoring is restricted to /Game"));
	if (GEditor->GetEditorSubsystem<UAssetEditorSubsystem>()->FindEditorForAsset(G.Asset, false)) return Fail(R, TEXT("ASSET_EDITOR_OPEN"), TEXT("Close the asset editor after preserving its edits before external graph mutation"));
	FString Expected;
	if (!P->TryGetStringField(TEXT("expected_revision"), Expected) || Expected != Snapshot(G)->GetStringField(TEXT("revision"))) return Fail(R, TEXT("STALE_GRAPH"), TEXT("Read the uncached source graph and supply its expected_revision"));
	return true;
}

UMaterialExpression* Find(const FGraph& G, const FJson& P, const TCHAR* Field)
{
	FString Key;
	if (!P->TryGetStringField(Field, Key)) return nullptr;
	FGuid Guid;
	if (!FGuid::Parse(Key, Guid)) return nullptr;
	for (UMaterialExpression* E : G.Expressions()) if (E->MaterialExpressionGuid == Guid) return E;
	return nullptr;
}

/** settings, plus the flat fields that 1.0.24 introduced. */
TSharedRef<FJsonObject> RequestedSettings(const FJson& P)
{
	TSharedRef<FJsonObject> Result = MakeShared<FJsonObject>();
	const FJson* Settings = nullptr;
	if (P->TryGetObjectField(TEXT("settings"), Settings)) for (const auto& Pair : (*Settings)->Values) Result->SetField(FString(*Pair.Key), Pair.Value);
	for (const TCHAR* Key : { TEXT("name"), TEXT("value"), TEXT("const_a"), TEXT("const_b") })
		if (const TSharedPtr<FJsonValue> Value = P->TryGetField(Key)) Result->SetField(Key, Value);
	return Result;
}

/** Refuses settings the engine can't hold before anything in the asset changes. */
bool CheckSettings(const FExpressionKind& Kind, const FJsonObject& Settings, FJson& R)
{
	FString Problem;
	return WriteSettings(Kind, NewObject<UMaterialExpression>(GetTransientPackage(), Kind.Class()), Settings, Problem) || Fail(R, TEXT("INVALID_SETTING"), Problem);
}

bool ReadPosition(const FJson& P, FIntPoint& Out, FJson& R)
{
	const TArray<TSharedPtr<FJsonValue>>* Values = nullptr;
	if (!P->HasField(TEXT("position"))) return true;
	double X = 0.0, Y = 0.0;
	if (!P->TryGetArrayField(TEXT("position"), Values) || Values->Num() != 2 || !(*Values)[0]->TryGetNumber(X) || !(*Values)[1]->TryGetNumber(Y) ||
		!FMath::IsFinite(X) || !FMath::IsFinite(Y) || FMath::Max(FMath::Abs(X), FMath::Abs(Y)) > 1.0e6) return Fail(R, TEXT("INVALID_PARAMS"), TEXT("position must be [x, y]"));
	Out = FIntPoint(FMath::RoundToInt32(X), FMath::RoundToInt32(Y));
	return true;
}

/** Function inputs, function outputs and parameters are found by name, so a second one with that name is refused. */
bool CheckName(const FGraph& G, const UClass* Class, const UMaterialExpression* Self, const FJsonObject& Settings, FJson& R)
{
	FString Text;
	if (!Settings.TryGetStringField(TEXT("name"), Text)) return true;
	const FName Name(*Text);
	const bool bInput = Class == UMaterialExpressionFunctionInput::StaticClass(), bOutput = Class == UMaterialExpressionFunctionOutput::StaticClass();
	for (UMaterialExpression* E : G.Expressions())
	{
		if (E == Self) continue;
		const auto* I = Cast<UMaterialExpressionFunctionInput>(E); const auto* O = Cast<UMaterialExpressionFunctionOutput>(E);
		const bool bSame = bInput ? I && I->InputName == Name : bOutput ? O && O->OutputName == Name : E->HasAParameterName() && E->GetParameterName() == Name;
		if (bSame) return Fail(R, TEXT("DUPLICATE_NAME"), TEXT("Name already exists (FName comparison)"));
	}
	return true;
}

/** Packages that call the function: saved ones from the asset registry, and unsaved ones that are loaded. */
TArray<FString> Callers(UMaterialFunction* Function)
{
	const FName Package = Function->GetOutermost()->GetFName();
	TArray<FName> Names;
	IAssetRegistry::GetChecked().GetReferencers(Package, Names);
	for (TObjectIterator<UMaterialExpressionMaterialFunctionCall> It; It; ++It)
	{
		if (It->MaterialFunction != Function || It->GetOutermost() == GetTransientPackage()) continue;
		// A deleted call stays loaded for Undo, but no graph holds it.
		FGraph Owner;
		Owner.Material = Cast<UMaterial>(It->GetOuter());
		Owner.Function = Cast<UMaterialFunction>(It->GetOuter());
		if (Owner.Expressions().Contains(*It)) Names.AddUnique(It->GetOutermost()->GetFName());
	}
	TArray<FString> Result;
	for (const FName Name : Names) if (Name != Package) Result.AddUnique(Name.ToString());
	Result.Sort();
	return Result;
}

void AddCallers(const FGraph& G, const UMaterialExpression* E, FJsonObject& Out)
{
	if (!E->IsA<UMaterialExpressionFunctionInput>() && !E->IsA<UMaterialExpressionFunctionOutput>()) return;
	TArray<TSharedPtr<FJsonValue>> Rows;
	for (const FString& Caller : Callers(G.Function)) Rows.Add(MakeShared<FJsonValueString>(Caller));
	Out.SetArrayField(TEXT("callers"), Rows);
}

/** Removing or retyping a pin breaks callers. Renaming doesn't: they follow the pin's ID. */
bool AllowPinChange(const FGraph& G, const FJson& P, FJson& R)
{
	bool bAllowed = false;
	P->TryGetBoolField(TEXT("allow_interface_change"), bAllowed);
	const TArray<FString> Users = Callers(G.Function);
	return bAllowed || Users.IsEmpty() || Fail(R, TEXT("INTERFACE_IN_USE"), TEXT("This changes a pin that is used by ") + FString::Join(Users, TEXT(", ")) + TEXT(". Pass allow_interface_change:true to go ahead, then update each of them"));
}

/** The editor finds parameters through a cached list that these edits don't touch. */
void RefreshParameters(const FGraph& G) { if (G.Material) G.Material->BuildEditorParameterList(); }

void CreateFunction(const FJson& P, FJson& R)
{
	FString Path;
	if (!P || !P->TryGetStringField(TEXT("asset_path"), Path) || !Path.StartsWith(TEXT("/Game/")) || !FPackageName::IsValidLongPackageName(Path) || Path.Contains(TEXT(".")) || Path.Len() > 512 || FName(*FPackageName::GetLongPackageAssetName(Path)).IsNone()) { Fail(R, TEXT("INVALID_PATH"), TEXT("Use a /Game/.../Name package path")); return; }
	if (!GEditor || GEditor->PlayWorld || GIsTransacting) { Fail(R, TEXT("EDITOR_BUSY"), TEXT("Requires idle editor")); return; }
	if (FindPackage(nullptr, *Path) || FPackageName::DoesPackageExist(Path)) { Fail(R, TEXT("ASSET_EXISTS"), TEXT("Destination already exists in memory or on disk")); return; }
	// Asset allocation follows create_material: explicit save, no claim of asset-creation Undo.
	UMaterialFunction* F = NewObject<UMaterialFunction>(CreatePackage(*Path), *FPackageName::GetLongPackageAssetName(Path), RF_Public | RF_Standalone | RF_Transactional);
	FAssetRegistryModule::AssetCreated(F); F->MarkPackageDirty();
	FGraph G; G.Asset = F; G.Function = F;
	FJson Result = Snapshot(G); Result->SetBoolField(TEXT("saved"), false); Result->SetBoolField(TEXT("creation_undo_supported"), false);
	BuildSuccessResponse(R, Result);
}

void CreateExpression(const FJson& P, FJson& R)
{
	FGraph G;
	if (!Resolve(P, G, R) || !Guard(P, G, R)) return;
	FString KindName, FunctionPath;
	if (!P->TryGetStringField(TEXT("kind"), KindName)) { Fail(R, TEXT("INVALID_PARAMS"), TEXT("kind required")); return; }
	const FExpressionKind* Kind = FindExpressionKind(KindName);
	UClass* Class = Kind ? Kind->Class() : nullptr;
	if (!Class) { Fail(R, TEXT("UNSUPPORTED_EXPRESSION"), TEXT("Unknown kind; see the tool schema for the supported ones")); return; }
	const TSharedRef<FJsonObject> Settings = RequestedSettings(P);
	const bool Interface = Class == UMaterialExpressionFunctionInput::StaticClass() || Class == UMaterialExpressionFunctionOutput::StaticClass();
	if (Interface && (!G.Function || !Settings->HasField(TEXT("name")))) { Fail(R, TEXT("INVALID_INTERFACE"), TEXT("Named inputs/outputs require a function")); return; }
	if (Class->GetDefaultObject<UMaterialExpression>()->HasAParameterName() && !Settings->HasField(TEXT("name"))) { Fail(R, TEXT("INVALID_SETTING"), TEXT("A parameter needs a name")); return; }
	// The engine turns r and g on in a new mask. Naming channels means only those.
	if (KindName == TEXT("ComponentMask") && !Settings->Values.IsEmpty())
		for (const TCHAR* Channel : { TEXT("r"), TEXT("g"), TEXT("b"), TEXT("a") }) if (!Settings->HasField(Channel)) Settings->SetBoolField(Channel, false);
	// The engine starts a new input as Vector3. This tool has always made Scalar ones, and callers rely on it.
	if (KindName == TEXT("FunctionInput") && !Settings->HasField(TEXT("input_type"))) Settings->SetStringField(TEXT("input_type"), TEXT("Scalar"));
	FIntPoint Position(0, 0);
	if (!CheckSettings(*Kind, *Settings, R) || !CheckName(G, Class, nullptr, *Settings, R) || !ReadPosition(P, Position, R)) return;
	UMaterialFunction* Target = nullptr;
	if (KindName == TEXT("FunctionCall"))
	{
		if (!P->TryGetStringField(TEXT("function_path"), FunctionPath)) { Fail(R, TEXT("INVALID_PARAMS"), TEXT("function_path required")); return; }
		Target = Cast<UMaterialFunction>(FSoftObjectPath(ToObjectPath(FunctionPath)).TryLoad());
		if (!Target || Target->GetMaterialFunctionUsage() != EMaterialFunctionUsage::Default) { Fail(R, TEXT("INVALID_FUNCTION"), TEXT("Regular function required")); return; }
		if (G.Function && (Target == G.Function || Target->IsDependent(G.Function))) { Fail(R, TEXT("GRAPH_CYCLE"), TEXT("Function dependency cycle rejected before calling engine setter")); return; }
		if (GEditor->GetEditorSubsystem<UAssetEditorSubsystem>()->FindEditorForAsset(Target, false)) { Fail(R, TEXT("ASSET_EDITOR_OPEN"), TEXT("Close referenced function editor first")); return; }
	}
	if (G.Expressions().Num() >= 1024) { Fail(R, TEXT("GRAPH_LIMIT"), TEXT("Authoring limit is 1024 expressions")); return; }
	const bool WasDirty = G.Asset->GetOutermost()->IsDirty();
	FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "AddMaterialExpression", "Add material expression"));
	G.Modify();
	UMaterialExpression* E = G.Function ? UMaterialEditingLibrary::CreateMaterialExpressionInFunction(G.Function, Class) : UMaterialEditingLibrary::CreateMaterialExpression(G.Material, Class);
	if (!E) { G.Asset->GetOutermost()->SetDirtyFlag(WasDirty); Transaction.Cancel(); Fail(R, TEXT("CREATE_FAILED"), TEXT("Engine did not create expression")); return; }
	E->Function = G.Function;
	E->MaterialExpressionEditorX = Position.X;
	E->MaterialExpressionEditorY = Position.Y;
	FString Problem;
	WriteSettings(*Kind, E, *Settings, Problem);
	if (auto* C = Cast<UMaterialExpressionMaterialFunctionCall>(E))
	{
		if (!C->SetMaterialFunction(Target))
		{
			if (G.Function) G.Function->GetExpressionCollection().RemoveExpression(E); else G.Material->GetExpressionCollection().RemoveExpression(E);
			E->MarkAsGarbage(); G.Asset->GetOutermost()->SetDirtyFlag(WasDirty); Transaction.Cancel();
			Fail(R, TEXT("FUNCTION_CALL_FAILED"), TEXT("Function call rejected; new expression removed")); return;
		}
	}
	RefreshParameters(G);
	G.Asset->MarkPackageDirty();
	FJson Result = Snapshot(G); Result->SetStringField(TEXT("created_expression_id"), Id(E));
	BuildSuccessResponse(R, Result);
}

bool Reaches(UMaterialExpression* From, UMaterialExpression* Target, TSet<UMaterialExpression*>& Seen)
{
	if (From == Target) return true;
	if (!From || Seen.Contains(From)) return false;
	Seen.Add(From);
	for (int32 I = 0; FExpressionInput* Input = From->GetInput(I); ++I) if (Reaches(Input->Expression, Target, Seen)) return true;
	return false;
}

void SetExpression(const FJson& P, FJson& R)
{
	FGraph G;
	if (!Resolve(P, G, R) || !Guard(P, G, R)) return;
	UMaterialExpression* E = Find(G, P, TEXT("expression_id"));
	if (!E) { Fail(R, TEXT("EXPRESSION_NOT_FOUND"), TEXT("No expression with that expression_id")); return; }
	const FExpressionKind* Kind = FindExpressionKind(E);
	const TSharedRef<FJsonObject> Settings = RequestedSettings(P);
	if (Settings->Values.IsEmpty() && !P->HasField(TEXT("position"))) { Fail(R, TEXT("INVALID_PARAMS"), TEXT("Supply settings or position")); return; }
	if (!Kind && !Settings->Values.IsEmpty()) { Fail(R, TEXT("UNSUPPORTED_EXPRESSION"), TEXT("Only its position can be changed")); return; }
	FIntPoint Position(E->MaterialExpressionEditorX, E->MaterialExpressionEditorY);
	if (!ReadPosition(P, Position, R) || (Kind && !CheckSettings(*Kind, *Settings, R)) || !CheckName(G, E->GetClass(), E, *Settings, R)) return;
	if (Settings->HasField(TEXT("input_type")) && !AllowPinChange(G, P, R)) return;
	const FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "SetMaterialExpression", "Change material expression"));
	G.Modify(); E->SetFlags(RF_Transactional); E->Modify();
	E->MaterialExpressionEditorX = Position.X;
	E->MaterialExpressionEditorY = Position.Y;
	FString Problem;
	if (Kind) WriteSettings(*Kind, E, *Settings, Problem);
	RefreshParameters(G);
	G.Asset->MarkPackageDirty();
	FJson Result = Snapshot(G); AddCallers(G, E, *Result);
	BuildSuccessResponse(R, Result);
}

void ClearInput(FExpressionInput& Input)
{
	Input.Expression = nullptr;
	Input.OutputIndex = 0;
	Input.SetMask(0, 0, 0, 0, 0);
}

void DeleteExpression(const FJson& P, FJson& R)
{
	FGraph G;
	if (!Resolve(P, G, R) || !Guard(P, G, R)) return;
	UMaterialExpression* E = Find(G, P, TEXT("expression_id"));
	if (!E) { Fail(R, TEXT("EXPRESSION_NOT_FOUND"), TEXT("No expression with that expression_id")); return; }
	if ((E->IsA<UMaterialExpressionFunctionInput>() || E->IsA<UMaterialExpressionFunctionOutput>()) && !AllowPinChange(G, P, R)) return;
	const FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "DeleteMaterialExpression", "Delete material expression"));
	G.Modify(); E->SetFlags(RF_Transactional); E->Modify();
	int32 Disconnected = 0;
	for (UMaterialExpression* Other : G.Expressions())
		for (int32 I = 0; FExpressionInput* Input = Other->GetInput(I); ++I)
			if (Input->Expression == E) { Other->SetFlags(RF_Transactional); Other->Modify(); ClearInput(*Input); ++Disconnected; }
	if (G.Material)
		for (int32 Root = 0; Root < MP_MAX; ++Root)
			if (FExpressionInput* Input = G.Material->GetExpressionInputForProperty(static_cast<EMaterialProperty>(Root)); Input && Input->Expression == E) { ClearInput(*Input); ++Disconnected; }
	// Not marked as garbage: Undo puts this same object back.
	if (G.Function) G.Function->GetExpressionCollection().RemoveExpression(E); else G.Material->GetExpressionCollection().RemoveExpression(E);
	RefreshParameters(G);
	G.Asset->MarkPackageDirty();
	FJson Result = Snapshot(G); Result->SetNumberField(TEXT("disconnected"), Disconnected); AddCallers(G, E, *Result);
	BuildSuccessResponse(R, Result);
}

/** The input that a request names. To stays null for a material property. */
FExpressionInput* Destination(const FGraph& G, const FJson& P, bool Property, UMaterialExpression*& To, FJson& R)
{
	FExpressionInput* Input = nullptr;
	if (Property)
	{
		FString Name;
		if (!G.Material || G.Material->MaterialDomain != MD_Surface || !P->TryGetStringField(TEXT("property"), Name) || !Properties().Contains(Name)) { Fail(R, TEXT("INVALID_PROPERTY"), TEXT("A Surface material and a supported property name are required")); return nullptr; }
		const EMaterialProperty Prop = Properties()[Name];
		if (!G.Material->IsPropertyActive(Prop)) { Fail(R, TEXT("INACTIVE_PROPERTY"), TEXT("Material property is inactive")); return nullptr; }
		Input = G.Material->GetExpressionInputForProperty(Prop);
	}
	else
	{
		To = Find(G, P, TEXT("to_expression_id")); FString Name;
		if (!To || !P->TryGetStringField(TEXT("input_name"), Name) || Name.IsEmpty()) { Fail(R, TEXT("INVALID_PIN"), TEXT("Destination and explicit input_name required")); return nullptr; }
		for (int32 I = 0; FExpressionInput* Candidate = To->GetInput(I); ++I) if (InputName(To, I) == FName(*Name)) { if (Input) { Fail(R, TEXT("AMBIGUOUS_PIN"), TEXT("Input name is ambiguous")); return nullptr; } Input = Candidate; }
	}
	if (!Input) { Fail(R, TEXT("INVALID_PIN"), TEXT("Input does not exist")); return nullptr; }
	return Input;
}

void Connect(const FJson& P, FJson& R, bool Property)
{
	FGraph G;
	if (!Resolve(P, G, R) || !Guard(P, G, R)) return;
	UMaterialExpression* From = Find(G, P, TEXT("from_expression_id"));
	double Index = 0.0;
	if (!From || !P->TryGetNumberField(TEXT("output_index"), Index) || !FMath::IsFinite(Index) || Index < 0 || Index >= From->GetOutputs().Num() || Index != FMath::FloorToDouble(Index)) { Fail(R, TEXT("INVALID_PIN"), TEXT("Source expression and explicit valid output_index required")); return; }
	UMaterialExpression* To = nullptr;
	FExpressionInput* Input = Destination(G, P, Property, To, R);
	if (!Input) return;
	TSet<UMaterialExpression*> Seen;
	if (To && Reaches(From, To, Seen)) { Fail(R, TEXT("GRAPH_CYCLE"), TEXT("Expression cycle rejected")); return; }
	bool Replace = false; P->TryGetBoolField(TEXT("replace"), Replace);
	if (Input->Expression && !Replace) { Fail(R, TEXT("INPUT_CONNECTED"), TEXT("Explicit replace:true required")); return; }
	const FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "ConnectMaterialExpression", "Connect material expression"));
	G.Modify(); if (To) { To->SetFlags(RF_Transactional); To->Modify(); }
	Input->Connect(static_cast<int32>(Index), From);
	G.Asset->MarkPackageDirty();
	BuildSuccessResponse(R, Snapshot(G));
}

void Disconnect(const FJson& P, FJson& R)
{
	FGraph G;
	if (!Resolve(P, G, R) || !Guard(P, G, R)) return;
	const bool Property = P->HasField(TEXT("property"));
	if (Property == P->HasField(TEXT("to_expression_id"))) { Fail(R, TEXT("INVALID_PARAMS"), TEXT("Supply either property, or to_expression_id and input_name")); return; }
	UMaterialExpression* To = nullptr;
	FExpressionInput* Input = Destination(G, P, Property, To, R);
	if (!Input) return;
	if (!Input->Expression) { Fail(R, TEXT("NOT_CONNECTED"), TEXT("That input has no connection")); return; }
	const FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "DisconnectMaterialInput", "Disconnect material input"));
	G.Modify(); if (To) { To->SetFlags(RF_Transactional); To->Modify(); }
	ClearInput(*Input);
	G.Asset->MarkPackageDirty();
	BuildSuccessResponse(R, Snapshot(G));
}

TMap<TWeakObjectPtr<UMaterial>, FString> RequestedCompiles;

FString CompileRevision(const FGraph& G, TSet<UObject*>& Seen)
{
	if (Seen.Contains(G.Asset)) return TEXT("");
	Seen.Add(G.Asset);
	FString Result = Snapshot(G)->GetStringField(TEXT("revision"));
	for (UMaterialExpression* E : G.Expressions())
	{
		if (auto* C = Cast<UMaterialExpressionMaterialFunctionCall>(E))
		{
			if (auto* F = Cast<UMaterialFunction>(C->MaterialFunction))
			{
				FGraph Child; Child.Asset = F; Child.Function = F;
				Result += CompileRevision(Child, Seen);
			}
		}
	}
	return Result;
}

FJson CompileStatus(UMaterial* Material)
{
	FJson R = MakeShared<FJsonObject>();
	R->SetStringField(TEXT("asset_path"), Material->GetPathName());
	FGraph G; G.Asset = Material; G.Material = Material;
	TSet<UObject*> Seen;
	const FString Current = CompileRevision(G, Seen);
	const FString* Requested = RequestedCompiles.Find(Material);
#if ENGINE_MINOR_VERSION >= 8
	const FMaterialResource* Resource = Material->GetMaterialResource(GMaxRHIShaderPlatform);
#else
	const FMaterialResource* Resource = Material->GetMaterialResource(GMaxRHIFeatureLevel);
#endif
	TArray<TSharedPtr<FJsonValue>> Errors;
	if (Resource) for (const FString& E : Resource->GetCompileErrors()) Errors.Add(MakeShared<FJsonValueString>(E));
	const bool Finished = Resource && Resource->IsCompilationFinished();
	R->SetBoolField(TEXT("resource_available"), Resource != nullptr);
	R->SetBoolField(TEXT("compilation_finished"), Finished);
	R->SetBoolField(TEXT("shader_map_finalized"), Resource && Resource->HasValidGameThreadShaderMap());
	R->SetBoolField(TEXT("shader_map_present"), Resource && Resource->GetGameThreadShaderMap());
	R->SetBoolField(TEXT("shader_map_complete"), Resource && Resource->IsGameThreadShaderMapComplete());
	R->SetNumberField(TEXT("shader_count"), Resource && Resource->GetGameThreadShaderMap() ? Resource->GetGameThreadShaderMap()->GetShaderNum() : 0);
	R->SetBoolField(TEXT("shader_compilation_skipped"), GShaderCompilingManager && GShaderCompilingManager->IsShaderCompilationSkipped());
	R->SetNumberField(TEXT("global_remaining_shader_jobs"), GShaderCompilingManager ? GShaderCompilingManager->GetNumRemainingJobs() : 0);
	// UE 5.8's job-cache path can publish complete ordinary-material clones
	// without setting compilation-finalized. Test required-shader completeness.
	R->SetStringField(TEXT("compile_state"), !Requested ? TEXT("not_requested") : *Requested != Current ? TEXT("stale") : !Resource ? TEXT("unavailable") : !Finished ? TEXT("pending") : Errors.Num() ? TEXT("error") : !Resource->GetGameThreadShaderMap() || !Resource->IsGameThreadShaderMapComplete() ? TEXT("unavailable") : TEXT("complete"));
	R->SetStringField(TEXT("current_revision"), Current);
	R->SetStringField(TEXT("requested_revision"), Requested ? *Requested : TEXT(""));
	R->SetNumberField(TEXT("feature_level"), static_cast<int32>(GMaxRHIFeatureLevel));
	R->SetNumberField(TEXT("shader_platform"), static_cast<int32>(GMaxRHIShaderPlatform));
	R->SetArrayField(TEXT("errors"), Errors); R->SetBoolField(TEXT("saved"), false);
	return R;
}

void Update(const FJson& P, FJson& R)
{
	FGraph G;
	if (!Resolve(P, G, R) || !Guard(P, G, R)) return;
	// Propagation may touch dependents. Refuse open material/function editors rather than discard their working copies.
	for (UObject* Edited : GEditor->GetEditorSubsystem<UAssetEditorSubsystem>()->GetAllEditedAssets())
		if (Edited->IsA<UMaterialInterface>() || Edited->IsA<UMaterialFunctionInterface>()) { Fail(R, TEXT("ASSET_EDITOR_OPEN"), TEXT("Close material/function editors before propagation")); return; }
	if (G.Function)
	{
		// Propagation recompiles consumers outside their explicit request. Undo of
		// the function graph cannot certify that those shaders match an old request.
		RequestedCompiles.Reset();
		UMaterialEditingLibrary::UpdateMaterialFunction(G.Function);
		FJson Result = Snapshot(G); Result->SetStringField(TEXT("compile_state"), TEXT("consumer_required")); Result->SetBoolField(TEXT("saved"), false);
		BuildSuccessResponse(R, Result);
	}
	else
	{
		TSet<UObject*> Seen;
		RequestedCompiles.Add(G.Material, CompileRevision(G, Seen));
		// This engine helper may wait for texture-streaming shader work. The
		// server gives this explicit operation a longer, still bounded deadline.
		UMaterialEditingLibrary::RecompileMaterial(G.Material);
		// UE 5.8 PostEditChange invalidates with PrecompileMode::None. An
		// unattached consumer has no render proxy requesting its shader jobs.
		G.Material->CacheShaders(EMaterialShaderPrecompileMode::Background);
		BuildSuccessResponse(R, CompileStatus(G.Material));
	}
}
}

namespace UEMCP
{
void ReadMaterialSourceGraph(const TSharedPtr<FJsonObject>& P, TSharedPtr<FJsonObject>& R)
{
	MaterialAuthoring::FGraph G;
	if (MaterialAuthoring::Resolve(P, G, R)) BuildSuccessResponse(R, MaterialAuthoring::Snapshot(G));
}
void RegisterMaterialGraphAuthoring(FMCPCommandRegistry& Registry)
{
	Registry.Register(TEXT("create_material_function"), &MaterialAuthoring::CreateFunction);
	Registry.Register(TEXT("create_material_expression"), &MaterialAuthoring::CreateExpression);
	Registry.Register(TEXT("set_material_expression"), &MaterialAuthoring::SetExpression);
	Registry.Register(TEXT("delete_material_expression"), &MaterialAuthoring::DeleteExpression);
	Registry.Register(TEXT("disconnect_material_input"), &MaterialAuthoring::Disconnect);
	Registry.Register(TEXT("connect_material_expressions"), [](const auto& P, auto& R) { MaterialAuthoring::Connect(P, R, false); });
	Registry.Register(TEXT("connect_material_property"), [](const auto& P, auto& R) { MaterialAuthoring::Connect(P, R, true); });
	Registry.Register(TEXT("update_material_graph"), &MaterialAuthoring::Update);
	Registry.Register(TEXT("get_material_compile_status"), [](const auto& P, auto& R)
	{
		MaterialAuthoring::FGraph G;
		if (!MaterialAuthoring::Resolve(P, G, R)) return;
		if (!G.Material) { MaterialAuthoring::Fail(R, TEXT("CONSUMER_REQUIRED"), TEXT("Query a consumer material")); return; }
		BuildSuccessResponse(R, MaterialAuthoring::CompileStatus(G.Material));
	});
}
}
