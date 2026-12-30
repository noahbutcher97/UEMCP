#include "ChooserFixtureLibrary.h"
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
#include "Animation/AnimMontage.h"
#include "AssetRegistry/AssetRegistryModule.h"
#include "BoolColumn.h"
#include "EnumColumn.h"
#include "FloatRangeColumn.h"
#include "Chooser.h"
#include "NameColumn.h"
#include "ObjectChooser_Asset.h"
#include "HAL/FileManager.h"
#include "Misc/FeedbackContext.h"
#include "Misc/PackageName.h"
#include "Misc/Paths.h"
#include "UObject/SavePackage.h"
#include "UObject/StrongObjectPtr.h"
#include "UObject/UObjectHash.h"
#include "UObject/UnrealType.h"
#include "Core/CameraRigAssetReference.h"
#include "Dom/JsonObject.h"
#include "Misc/FileHelper.h"
#include "Serialization/JsonSerializer.h"
#if WITH_DEV_AUTOMATION_TESTS
#include "Misc/AutomationTest.h"
#endif

namespace
{
	const TCHAR* const ChooserObject = TEXT("/Game/ChooserFixture/CT_Selection.CT_Selection");
	const TCHAR* const ResultNames[] = { TEXT("Idle"), TEXT("Run"), TEXT("Removed"), TEXT("Fallback") };

	FString FixturePackageName(const TCHAR* Name)
	{
		return FString(TEXT("/Game/ChooserFixture/")) + Name;
	}

	FString FixtureFilename(const FString& PackageName)
	{
		return FPackageName::LongPackageNameToFilename(PackageName, FPackageName::GetAssetPackageExtension());
	}

	bool IsFixtureFileFree(const FString& File)
	{
		IFileManager& Files = IFileManager::Get();
		return !Files.FileExists(*File) && !Files.DirectoryExists(*File) && !Files.FileExists(*FPaths::GetPath(File));
	}

	bool IsFixtureDestinationFree(const TCHAR* Name)
	{
		const FString Path = FixturePackageName(Name);
		return !FindPackage(nullptr, *Path) && !FPackageName::DoesPackageExist(Path) && IsFixtureFileFree(FixtureFilename(Path));
	}

	// Only drafts are retired. A saved result stays available to the persisted table and its readers.
	class FFixtureAssetDraft
	{
		TStrongObjectPtr<UObject> Object;

	public:
		template<typename T>
		T* Create(const TCHAR* Name)
		{
			if (!IsFixtureDestinationFree(Name)) return nullptr;
			T* Asset = NewObject<T>(CreatePackage(*FixturePackageName(Name)), FName(Name), RF_Public | RF_Standalone | RF_Transactional);
			Object.Reset(Asset);
			return Asset;
		}

		bool Save()
		{
			UPackage* Package = Object->GetPackage();
			const FString File = FixtureFilename(Package->GetName());
			if (!IFileManager::Get().MakeDirectory(*FPaths::GetPath(File), true)) return false;
			FAssetRegistryModule::AssetCreated(Object.Get());
			Package->MarkPackageDirty();
			FSavePackageArgs Args;
			Args.TopLevelFlags = RF_Public | RF_Standalone;
			Args.Error = GWarn;
			// Registry and dirty-state listeners ran synchronously and could have occupied this filename.
			if (!IsFixtureFileFree(File) || !UPackage::SavePackage(Package, Object.Get(), *File, Args))
			{
				FAssetRegistryModule::AssetDeleted(Object.Get());
				return false;
			}
			Object.Reset();
			return true;
		}

		~FFixtureAssetDraft()
		{
			if (!Object.IsValid()) return;
			UPackage* Package = Object->GetPackage();
			Package->SetDirtyFlag(false);
			Package->ClearFlags(RF_Standalone);
			ForEachObjectWithPackage(Package, [](UObject* Member)
			{
				Member->ClearFlags(RF_Standalone | RF_Public);
				Member->SetFlags(RF_Transient);
				return true;
			});
		}
	};

	UChooserTable* LoadChooserFixture()
	{
		return LoadObject<UChooserTable>(nullptr, ChooserObject);
	}

	bool IsOwnedChooserHost()
	{
		FString ManifestText, OutputRoot;
		TSharedPtr<FJsonObject> Manifest;
		return FFileHelper::LoadFileToString(ManifestText, *(FPaths::ProjectDir() / TEXT("../host-manifest.json"))) &&
			FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(ManifestText), Manifest) && Manifest &&
			Manifest->TryGetStringField(TEXT("outputRoot"), OutputRoot) &&
			FPaths::IsSamePath(OutputRoot / TEXT("host/UEMCPFixture.uproject"), FPaths::GetProjectFilePath());
	}

	bool IsChooserFixtureObject(const UObject* Object)
	{
		return IsValid(Object) && !Object->HasAnyFlags(RF_Transient) &&
			Object->GetOutermost()->GetName().StartsWith(TEXT("/Game/ChooserFixture/"));
	}

	UChooserTable* GetFixtureTable(UObject* Object)
	{
		UChooserTable* Table = Cast<UChooserTable>(Object);
		if (!IsChooserFixtureObject(Table)) return nullptr;
		UChooserTable* Root = Table->GetRootChooser();
		if (!IsChooserFixtureObject(Root) || !Root->IsAsset() || Root->GetRootChooser() != Root) return nullptr;
		return Table == Root || (Table->IsIn(Root) && Root->NestedObjects.Contains(Table)) ? Table : nullptr;
	}

	bool MakeFixtureResult(UChooserTable* Owner, UObject* Target, FInstancedStruct& Result)
	{
		if (!IsChooserFixtureObject(Target)) return false;
		if (Target->IsA<UAnimMontage>() && Target->IsAsset())
		{
			Result.InitializeAs<FAssetChooser>();
			Result.GetMutable<FAssetChooser>().Asset = Target;
			return true;
		}
		UChooserTable* Table = GetFixtureTable(Target);
		if (!Table) return false;
		if (Table->IsAsset())
		{
			Result.InitializeAs<FEvaluateChooser>();
			Result.GetMutable<FEvaluateChooser>().Chooser = Table;
		}
		else
		{
			if (Owner->GetRootChooser() != Table->GetRootChooser()) return false;
			Result.InitializeAs<FNestedChooser>();
			Result.GetMutable<FNestedChooser>().Chooser = Table;
		}
		return true;
	}
}
#endif

bool UChooserFixtureLibrary::CreateChooserFixture()
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	if (!IsFixtureDestinationFree(TEXT("CT_Selection"))) return false;
	for (const TCHAR* Name : ResultNames)
		if (!IsFixtureDestinationFree(Name)) return false;

	FFixtureAssetDraft TableDraft;
	UChooserTable* Table = TableDraft.Create<UChooserTable>(TEXT("CT_Selection"));
	if (!Table) return false;
	Table->OutputObjectType = UAnimMontage::StaticClass();
	Table->ContextData.AddDefaulted_GetRef().InitializeAs<FContextObjectTypeStruct>();
	Table->ContextData[0].GetMutable<FContextObjectTypeStruct>().Struct = FUEMCPChooserInput::StaticStruct();

	FInstancedStruct& Column = Table->ColumnsStructs.AddDefaulted_GetRef();
	Column.InitializeAs<FChooserNameColumn>();
	auto& Filter = Column.GetMutable<FChooserNameColumn>();
	Filter.InputValue.InitializeAs<FNameContextProperty>();
	Filter.InputValue.GetMutable<FNameContextProperty>().Binding.PropertyBindingChain.Add(GET_MEMBER_NAME_CHECKED(FUEMCPChooserInput, Key));
	for (int32 Index = 0; Index < UE_ARRAY_COUNT(ResultNames); ++Index)
	{
		FFixtureAssetDraft AnimDraft;
		UAnimMontage* Anim = AnimDraft.Create<UAnimMontage>(ResultNames[Index]);
		if (!Anim || !AnimDraft.Save()) return false;
		FInstancedStruct& Entry = Index == 3 ? Table->FallbackResult : Table->ResultsStructs.AddDefaulted_GetRef();
		if (Index == 1)
		{
			Entry.InitializeAs<FSoftAssetChooser>();
			Entry.GetMutable<FSoftAssetChooser>().Asset = Anim;
		}
		else
		{
			Entry.InitializeAs<FAssetChooser>();
			Entry.GetMutable<FAssetChooser>().Asset = Anim;
		}
		if (Index < 3)
		{
			Filter.RowValues.AddDefaulted_GetRef().Value = FName(ResultNames[Index]);
			Table->DisabledRows.Add(Index == 2);
		}
	}
	Table->Compile(true);
	return TableDraft.Save();
#else
	return false;
#endif
}

bool UChooserFixtureLibrary::CreateFilterChooserFixture()
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	if (!IsOwnedChooserHost()) return false;
	// Reuse the saved montages authored by CreateChooserFixture.
	TArray<UObject*> Targets;
	for (const TCHAR* Name : ResultNames)
	{
		UAnimMontage* Asset = LoadObject<UAnimMontage>(nullptr, *(FixturePackageName(Name) + TEXT(".") + Name));
		if (!IsChooserFixtureObject(Asset)) return false;
		Targets.Add(Asset);
	}
	FFixtureAssetDraft Draft;
	UChooserTable* Table = Draft.Create<UChooserTable>(TEXT("CT_Filters"));
	if (!Table) return false;
	Table->OutputObjectType = UAnimMontage::StaticClass();
	auto& ContextType = Table->ContextData.AddDefaulted_GetRef().InitializeAs<FContextObjectTypeStruct>();
	ContextType.Struct = FUEMCPChooserInput::StaticStruct();
	UChooserTable* Child = NewObject<UChooserTable>(Table, TEXT("Quiet Branch"), RF_Transactional);
	Child->RootChooser = Table;
	Table->AddNestedObject(Child);
	if (!SetChooserFixtureTableResults(Child, { Targets[0] }, nullptr)) return false;

	auto& Modes = Table->ColumnsStructs.AddDefaulted_GetRef().InitializeAs<FEnumColumn>();
	auto& Binding = Modes.InputValue.InitializeAs<FEnumContextProperty>().Binding;
	Binding.PropertyBindingChain.Add(GET_MEMBER_NAME_CHECKED(FUEMCPChooserInput, Mode));
	Binding.Enum = StaticEnum<EUEMCPFilterMode>();
	Modes.RowValues.SetNum(3);
	// Each row is reachable. With the first mode, the one-sided row wins
	// before the wrapped row if both match.
	Modes.RowValues[0].ValueName = Binding.Enum->GetNameByValue(0);
	Modes.RowValues[1].ValueName = Modes.RowValues[0].ValueName;
	Modes.RowValues[1].Comparison = EEnumColumnCellValueComparison::MatchNotEqual;
	Modes.RowValues[2].ValueName = Binding.Enum->GetNameByValue(1);
	Modes.RowValues[2].Value = 1;
	Modes.RowValues[2].Comparison = EEnumColumnCellValueComparison::MatchAny;

	auto& Ranges = Table->ColumnsStructs.AddDefaulted_GetRef().InitializeAs<FFloatRangeColumn>();
	auto& AngleBinding = Ranges.InputValue.InitializeAs<FFloatContextProperty>().Binding;
	AngleBinding.PropertyBindingChain.Add(GET_MEMBER_NAME_CHECKED(FUEMCPChooserInput, Angle));
	Ranges.bWrapInput = true;
	Ranges.RowValues.SetNum(3);
	Ranges.RowValues[0].bNoMin = true;
	Ranges.RowValues[0].Max = -30;
	Ranges.RowValues[1].Min = -30;
	Ranges.RowValues[1].Max = 30;
	Ranges.RowValues[2].Min = 135;
	Ranges.RowValues[2].Max = -135;
	return SetChooserFixtureTableResults(Table, { Child, Targets[1], Targets[2] }, Targets[3]) && Draft.Save();
#else
	return false;
#endif
}

FString UChooserFixtureLibrary::EvaluateFilterChooserFixture(EUEMCPFilterMode Mode, float Angle)
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	if (!IsOwnedChooserHost()) return {};
	UChooserTable* Table = LoadObject<UChooserTable>(nullptr, TEXT("/Game/ChooserFixture/CT_Filters.CT_Filters"));
	if (!Table) return {};
	FUEMCPChooserInput Input;
	Input.Mode = Mode;
	Input.Angle = Angle;
	FChooserEvaluationContext Context;
	Context.AddStructParam(Input);
	FString Result;
	UChooserTable::EvaluateChooser(Context, Table, FObjectChooserBase::FObjectChooserIteratorCallback::CreateLambda([&Result](UObject* Object)
	{
		Result = GetPathNameSafe(Object);
		return FObjectChooserBase::EIteratorStatus::Stop;
	}));
	return Result;
#else
	return {};
#endif
}

bool UChooserFixtureLibrary::CreateInstancedStructFixture()
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	FFixtureAssetDraft Draft;
	UUEMCPFixtureInstancedAsset* Asset = Draft.Create<UUEMCPFixtureInstancedAsset>(TEXT("DA_Instances"));
	if (!Asset) return false;
	Asset->Value.InitializeAs<FFilePath>();
	Asset->Value.GetMutable<FFilePath>().FilePath = TEXT("Authoring/Inside.txt");
	FInstancedStruct& First = Asset->Values.AddDefaulted_GetRef();
	First.InitializeAs<FDirectoryPath>();
	First.GetMutable<FDirectoryPath>().Path = TEXT("Authoring/Start");
	FInstancedStruct& Middle = Asset->Values.AddDefaulted_GetRef();
	Middle.InitializeAs<FUEMCPFixturePayload>();
	auto& Payload = Middle.GetMutable<FUEMCPFixturePayload>();
	Payload.Count = 37;
	Payload.Nested.InitializeAs<FUEMCPChooserInput>();
	Payload.Nested.GetMutable<FUEMCPChooserInput>().Key = TEXT("Inside");
	Asset->Values.AddDefaulted();
	FInstancedStruct& Tail = Asset->Values.AddDefaulted_GetRef();
	Tail.InitializeAs<FFilePath>();
	Tail.GetMutable<FFilePath>().FilePath = TEXT("Authoring/After.txt");
	return Draft.Save();
#else
	return false;
#endif
}

#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
namespace
{
bool FillFixtureBag(FInstancedPropertyBag& Bag)
{
	const UEnum* ModeEnum = StaticEnum<EUEMCPFilterMode>();
	const auto Add = [&Bag](const TCHAR* Name, EPropertyBagPropertyType Type, const UObject* TypeObject = nullptr)
	{
		return Bag.AddProperty(FName(Name), Type, TypeObject) == EPropertyBagAlterationResult::Success;
	};
	if (!Add(TEXT("Distance"), EPropertyBagPropertyType::Float)
		|| !Add(TEXT("Enabled"), EPropertyBagPropertyType::Bool)
		|| !Add(TEXT("Count"), EPropertyBagPropertyType::Int32)
		|| !Add(TEXT("Label"), EPropertyBagPropertyType::Name)
		|| !Add(TEXT("Note"), EPropertyBagPropertyType::String)
		|| !Add(TEXT("Mode"), EPropertyBagPropertyType::Enum, ModeEnum)
		|| !Add(TEXT("Input"), EPropertyBagPropertyType::Struct, FUEMCPChooserInput::StaticStruct())
		|| !Add(TEXT("Untouched"), EPropertyBagPropertyType::Float)
		|| Bag.AddContainerProperty(TEXT("Samples"), EPropertyBagContainerType::Array, EPropertyBagPropertyType::Float)
			!= EPropertyBagAlterationResult::Success)
	{
		return false;
	}
	FUEMCPChooserInput Input;
	Input.Key = TEXT("Run");
	Input.bEnabled = true;
	Input.Mode = EUEMCPFilterMode::Second;
	Input.Angle = 45.5f;
	if (Bag.SetValueFloat(TEXT("Distance"), 312.5f) != EPropertyBagResult::Success
		|| Bag.SetValueBool(TEXT("Enabled"), true) != EPropertyBagResult::Success
		|| Bag.SetValueInt32(TEXT("Count"), -7) != EPropertyBagResult::Success
		|| Bag.SetValueName(TEXT("Label"), TEXT("Shoulder")) != EPropertyBagResult::Success
		|| Bag.SetValueString(TEXT("Note"), TEXT("Over the shoulder")) != EPropertyBagResult::Success
		|| Bag.SetValueEnum(TEXT("Mode"), static_cast<uint8>(EUEMCPFilterMode::Second), ModeEnum) != EPropertyBagResult::Success
		|| Bag.SetValueStruct(TEXT("Input"), FConstStructView::Make(Input)) != EPropertyBagResult::Success)
	{
		return false;
	}
	TValueOrError<FPropertyBagArrayRef, EPropertyBagResult> Samples = Bag.GetMutableArrayRef(TEXT("Samples"));
	if (!Samples.HasValue()) return false;
	for (const float Sample : { 1.5f, -2.25f })
	{
		const int32 Index = Samples.GetValue().AddValue();
		if (Samples.GetValue().SetValueFloat(Index, Sample) != EPropertyBagResult::Success) return false;
	}
	return true;
}

const FCameraRigAssetReference* FixtureCameraReference(const FInstancedStruct& Value)
{
	const UScriptStruct* Type = Value.GetScriptStruct();
	return Type && Type->GetPathName() == TEXT("/Script/GameplayCameras.CameraRigAssetReference")
		? reinterpret_cast<const FCameraRigAssetReference*>(Value.GetMemory()) : nullptr;
}

TSharedRef<FJsonObject> DescribeFixtureBag(const FInstancedPropertyBag& Bag, const FInstancedOverridablePropertyBag* Overrides)
{
	TArray<TSharedPtr<FJsonValue>> Properties;
	if (const UPropertyBag* Struct = Bag.GetPropertyBagStruct())
	{
		for (const FPropertyBagPropertyDesc& Desc : Struct->GetPropertyDescs())
		{
			const TSharedRef<FJsonObject> Entry = MakeShared<FJsonObject>();
			Entry->SetStringField(TEXT("name"), Desc.Name.ToString());
			Entry->SetStringField(TEXT("id"), Desc.ID.ToString(EGuidFormats::Digits));
			Entry->SetStringField(TEXT("type"), StaticEnum<EPropertyBagPropertyType>()->GetNameStringByValue(static_cast<int64>(Desc.ValueType)));
			Entry->SetStringField(TEXT("type_object"), GetPathNameSafe(Desc.ValueTypeObject));
			Entry->SetNumberField(TEXT("container_count"), Desc.ContainerTypes.Num());
			const TValueOrError<FString, EPropertyBagResult> Text = Bag.GetValueSerializedString(Desc.Name);
			if (Text.HasValue()) Entry->SetStringField(TEXT("text"), Text.GetValue());
			if (Overrides) Entry->SetBoolField(TEXT("overridden"), Overrides->IsPropertyOverriden(Desc.ID));
			Properties.Add(MakeShared<FJsonValueObject>(Entry));
		}
	}
	const TSharedRef<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetArrayField(TEXT("properties"), Properties);
	return Result;
}
}
#endif

bool UChooserFixtureLibrary::CreatePropertyBagFixture()
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	if (!IsOwnedChooserHost()) return false;
	const UScriptStruct* ReferenceType = FindObject<UScriptStruct>(nullptr, TEXT("/Script/GameplayCameras.CameraRigAssetReference"));
	FFixtureAssetDraft Draft;
	UUEMCPFixtureBagAsset* Asset = Draft.Create<UUEMCPFixtureBagAsset>(TEXT("DA_PropertyBags"));
	if (!Asset || !ReferenceType) return false;

	// The second entry of each array stays empty.
	Asset->Bags.SetNum(2);
	Asset->CameraReferences.SetNum(2);
	for (FInstancedStruct& Reference : Asset->CameraReferences) Reference.InitializeAs(ReferenceType);
	FInstancedOverridablePropertyBag& Parameters =
		reinterpret_cast<FCameraRigAssetReference*>(Asset->CameraReferences[0].GetMutableMemory())->GetParameters();
	if (!FillFixtureBag(Asset->Bags[0]) || !FillFixtureBag(Parameters)) return false;

	// Untouched keeps its default value, so only its override flag shows that it was set.
	Parameters.SetPropertyOverriden(FName(TEXT("Distance")), true);
	Parameters.SetPropertyOverriden(FName(TEXT("Untouched")), true);
	return Draft.Save();
#else
	return false;
#endif
}

FString UChooserFixtureLibrary::ReadPropertyBagFixture()
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	if (!IsOwnedChooserHost()) return {};
	const UUEMCPFixtureBagAsset* Asset = LoadObject<UUEMCPFixtureBagAsset>(nullptr, TEXT("/Game/ChooserFixture/DA_PropertyBags.DA_PropertyBags"));
	if (!Asset) return {};
	TArray<TSharedPtr<FJsonValue>> Bags;
	for (const FInstancedPropertyBag& Bag : Asset->Bags) Bags.Add(MakeShared<FJsonValueObject>(DescribeFixtureBag(Bag, nullptr)));
	TArray<TSharedPtr<FJsonValue>> References;
	for (const FInstancedStruct& Value : Asset->CameraReferences)
	{
		const FCameraRigAssetReference* Reference = FixtureCameraReference(Value);
		if (!Reference) return {};
		References.Add(MakeShared<FJsonValueObject>(DescribeFixtureBag(Reference->GetParameters(), &Reference->GetParameters())));
	}
	const TSharedRef<FJsonObject> Root = MakeShared<FJsonObject>();
	Root->SetArrayField(TEXT("bags"), Bags);
	Root->SetArrayField(TEXT("camera_references"), References);
	FString Json;
	return FJsonSerializer::Serialize(Root, TJsonWriterFactory<>::Create(&Json)) ? Json : FString();
#else
	return {};
#endif
}

bool UChooserFixtureLibrary::SwapChooserFixtureResults()
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	UChooserTable* Table = LoadChooserFixture();
	if (!Table || Table->ResultsStructs.Num() != 3) return false;
	Table->ResultsStructs.Swap(0, 1);
	Table->MarkPackageDirty();
	Table->Compile(true);
	return true;
#else
	return false;
#endif
}

bool UChooserFixtureLibrary::AddUnsupportedChooserColumn()
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	UChooserTable* Table = LoadChooserFixture();
	if (!Table || Table->ColumnsStructs.Num() != 1) return false;
	Table->ColumnsStructs.AddDefaulted_GetRef().InitializeAs<FBoolColumn>();
	Table->MarkPackageDirty();
	return true;
#else
	return false;
#endif
}

bool UChooserFixtureLibrary::SetChooserFixtureComparisons()
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	UChooserTable* Table = LoadChooserFixture();
	if (!Table || Table->ResultsStructs.Num() != 3 || Table->DisabledRows.Num() != 3 ||
		Table->ColumnsStructs.Num() != 1 || !Table->ColumnsStructs[0].GetPtr<FChooserNameColumn>()) return false;
	auto& Cells = Table->ColumnsStructs[0].GetMutable<FChooserNameColumn>().RowValues;
	if (Cells.Num() != 3) return false;
	// A disabled match comes first, followed by NotEqual and then Any.
	Cells.Swap(0, 2);
	Table->DisabledRows.Swap(0, 2);
	Table->ResultsStructs.Swap(0, 2);
	Cells[1].Comparison = ENameColumnCellValueComparison::MatchNotEqual;
	Cells[2].Comparison = ENameColumnCellValueComparison::MatchAny;
	Table->MarkPackageDirty();
	Table->Compile(true);
	return true;
#else
	return false;
#endif
}

FString UChooserFixtureLibrary::EvaluateChooserFixture(FName Key, bool bProvideInput)
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	return EvaluateChooserFixtureTable(LoadChooserFixture(), Key, false, bProvideInput);
#else
	return {};
#endif
}

FString UChooserFixtureLibrary::EvaluateChooserFixtureTable(UObject* TableAsset, FName Key, bool bEnabled, bool bProvideInput)
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	UChooserTable* Table = Cast<UChooserTable>(TableAsset);
	if (!Table) return {};
	FUEMCPChooserInput Input;
	Input.Key = Key;
	Input.bEnabled = bEnabled;
	FChooserEvaluationContext Context;
	if (bProvideInput) Context.AddStructParam(Input);
	FString Result;
	UChooserTable::EvaluateChooser(Context, Table, FObjectChooserBase::FObjectChooserIteratorCallback::CreateLambda([&Result](UObject* Object)
	{
		Result = GetPathNameSafe(Object);
		return FObjectChooserBase::EIteratorStatus::Stop;
	}));
	return Result;
#else
	return {};
#endif
}

UObject* UChooserFixtureLibrary::CreateEmbeddedChooserFixture(UObject* ParentAsset, FName ChildName)
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	UChooserTable* Parent = GetFixtureTable(ParentAsset);
	FText Reason;
	if (!IsOwnedChooserHost() || !Parent || ChildName.IsNone() || !ChildName.IsValidObjectName(Reason) || FindObjectFast<UObject>(Parent, ChildName)) return nullptr;

	UChooserTable* Root = Parent->GetRootChooser();
	Root->Modify();
	UChooserTable* Child = NewObject<UChooserTable>(Parent, ChildName, RF_Transactional);
	Child->RootChooser = Root;
	Root->AddNestedObject(Child);
	Root->MarkPackageDirty();
	return Child;
#else
	return nullptr;
#endif
}

bool UChooserFixtureLibrary::SetChooserFixtureTableResults(UObject* TableAsset, const TArray<UObject*>& RowTargets, UObject* FallbackTarget)
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	UChooserTable* Table = GetFixtureTable(TableAsset);
	if (!IsOwnedChooserHost() || !Table) return false;
	TArray<FInstancedStruct> Rows;
	FInstancedStruct Fallback;
	for (UObject* Target : RowTargets)
		if (!MakeFixtureResult(Table, Target, Rows.AddDefaulted_GetRef())) return false;
	if (FallbackTarget && !MakeFixtureResult(Table, FallbackTarget, Fallback)) return false;

	Table->Modify();
	Table->ResultsStructs = MoveTemp(Rows);
	Table->DisabledRows.Init(false, RowTargets.Num());
	Table->FallbackResult = MoveTemp(Fallback);
	Table->Compile(true);
	Table->MarkPackageDirty();
	return true;
#else
	return false;
#endif
}

FString UChooserFixtureLibrary::GetChooserFixturePropertyText(UObject* TableAsset, FName Field)
{
#if WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
	UChooserTable* Table = GetFixtureTable(TableAsset);
	if (!Table || (Field != TEXT("ResultsStructs") && Field != TEXT("FallbackResult") && Field != TEXT("DisabledRows") &&
		Field != TEXT("NestedObjects") && Field != TEXT("RootChooser"))) return {};
	const FProperty* Property = FindFProperty<FProperty>(UChooserTable::StaticClass(), Field);
	FString Text;
	if (Property) Property->ExportTextItem_Direct(Text, Property->ContainerPtrToValuePtr<void>(Table), nullptr, Table, PPF_None);
	return Text;
#else
	return {};
#endif
}

#if WITH_DEV_AUTOMATION_TESTS && WITH_EDITOR && ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 8
IMPLEMENT_SIMPLE_AUTOMATION_TEST(FChooserExistingResult, "UEMCPFixture.Chooser.ExistingResultPreservesCaller",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FChooserExistingResult::RunTest(const FString&)
{
	// A regression could write an earlier result. Only exercise the public fixed paths in a fresh owned host.
	if (!IsOwnedChooserHost())
	{
		AddError(TEXT("Chooser collision test requires a staged UEMCP-owned fixture host."));
		return false;
	}
	const TCHAR* const Names[] = { TEXT("CT_Selection"), TEXT("Idle"), TEXT("Run"), TEXT("Removed"), TEXT("Fallback") };
	auto IsFree = [](const TCHAR* Name)
	{
		const FString Path = FString(TEXT("/Game/ChooserFixture/")) + Name;
		return !FindPackage(nullptr, *Path) && !FPackageName::DoesPackageExist(Path);
	};
	for (const TCHAR* Name : Names)
		if (!TestTrue(FString::Printf(TEXT("Fresh destination %s"), Name), IsFree(Name))) return false;
	const TCHAR* CallerPath = TEXT("/Game/ChooserFixture/Fallback");
	UPackage* CallerPackage = CreatePackage(CallerPath);
	CallerPackage->SetFlags(RF_Transient);
	CallerPackage->ClearFlags(RF_Standalone);
	TStrongObjectPtr<UAnimMontage> Caller(NewObject<UAnimMontage>(CallerPackage, TEXT("Fallback"), RF_Transient));
	const TWeakObjectPtr<UAnimMontage> WeakCaller(Caller.Get());
	const TWeakObjectPtr<UPackage> WeakPackage(CallerPackage);
	for (int32 Attempt = 0; Attempt < 2; ++Attempt)
	{
		TestFalse(TEXT("Creation refuses the caller's loaded-only destination"), UChooserFixtureLibrary::CreateChooserFixture());
		for (int32 Index = 0; Index < UE_ARRAY_COUNT(Names) - 1; ++Index)
			TestTrue(FString::Printf(TEXT("No loaded or saved package for %s"), Names[Index]), IsFree(Names[Index]));
		TestTrue(TEXT("Caller retains its own object"), FindObject<UAnimMontage>(CallerPackage, TEXT("Fallback")) == Caller.Get());
		TestFalse(TEXT("Caller package stays unsaved"), FPackageName::DoesPackageExist(CallerPath));
		CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
	}
	Caller.Reset();
	CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
	TestFalse(TEXT("Caller's released object is collectible"), WeakCaller.IsValid());
	TestFalse(TEXT("Caller's released package is collectible"), WeakPackage.IsValid());
	return true;
}
#endif
