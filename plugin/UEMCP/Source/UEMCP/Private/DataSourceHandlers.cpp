// Copyright Noah Butcher. All Rights Reserved.
#include "DataSourceHandlers.h"
#include "ChooserInspection.h"

#include "AssetToolsModule.h"
#include "BlueprintHandlerHelpers.h"
#include "HandlerCommon.h"
#include "IAssetTools.h"
#include "MCPCommandRegistry.h"
#include "MCPResponseBuilder.h"
#include "ReflectionWalker.h"

#include "Engine/DataAsset.h"
#include "Engine/DataTable.h"
#include "Internationalization/StringTable.h"
#include "Internationalization/StringTableCore.h"
#include "Misc/PackageName.h"
#include "ScopedTransaction.h"
#include "TransformParser.h"
#include "UObject/PropertyTempVal.h"
#include "UObject/Package.h"
#include "UObject/SoftObjectPath.h"
#include "UObject/UnrealType.h"
#include "UObject/UObjectIterator.h"

namespace UEMCP
{
	namespace
	{
		// ── get_datatable_contents ────────────────────────────

		void HandleGetDataTableContents(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			if (!Params.IsValid())
			{
				BuildErrorResponse(OutResponse, TEXT("get_datatable_contents requires params.asset_path"), TEXT("MISSING_PARAMS"));
				return;
			}
			FString AssetPath;
			if (!Params->TryGetStringField(TEXT("asset_path"), AssetPath) || AssetPath.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("get_datatable_contents requires non-empty asset_path"), TEXT("MISSING_PARAMS"));
				return;
			}

			const FSoftObjectPath Soft(AssetPath);
			UDataTable* Table = Cast<UDataTable>(Soft.TryLoad());
			if (!Table)
			{
				// Fallback: LoadObject in case path is expressed as a class path
				Table = LoadObject<UDataTable>(nullptr, *AssetPath);
			}
			if (!Table)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Could not resolve UDataTable at '%s'"), *AssetPath),
					TEXT("ASSET_NOT_FOUND"));
				return;
			}

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("asset_path"), Table->GetPathName());
			if (Table->RowStruct)
			{
				Result->SetStringField(TEXT("row_struct"), Table->RowStruct->GetPathName());
				Result->SetArrayField(TEXT("row_struct_properties"), SerializeStructProperties(Table->RowStruct));
			}

			// Row names (fast, always-correct)
			TArray<TSharedPtr<FJsonValue>> RowNames;
			for (const TPair<FName, uint8*>& Pair : Table->GetRowMap())
			{
				RowNames.Add(MakeShared<FJsonValueString>(Pair.Key.ToString()));
			}
			Result->SetArrayField(TEXT("row_names"), RowNames);
			Result->SetNumberField(TEXT("num_rows"), RowNames.Num());

			// CSV is the canonical text representation. Callers that want structured
			// per-row values can parse the CSV or follow up with read_asset_properties
			// (offline) which emits FPropertyTag-decoded maps per row struct.
			Result->SetStringField(TEXT("csv"), Table->GetTableAsCSV());

			BuildSuccessResponse(OutResponse, Result);
		}

		// ── get_string_table_contents ─────────────────────────

		void HandleGetStringTableContents(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			if (!Params.IsValid())
			{
				BuildErrorResponse(OutResponse, TEXT("get_string_table_contents requires params.asset_path"), TEXT("MISSING_PARAMS"));
				return;
			}
			FString AssetPath;
			if (!Params->TryGetStringField(TEXT("asset_path"), AssetPath) || AssetPath.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("get_string_table_contents requires non-empty asset_path"), TEXT("MISSING_PARAMS"));
				return;
			}

			const FSoftObjectPath Soft(AssetPath);
			UStringTable* Table = Cast<UStringTable>(Soft.TryLoad());
			if (!Table)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Could not resolve UStringTable at '%s'"), *AssetPath),
					TEXT("ASSET_NOT_FOUND"));
				return;
			}

			FStringTableConstRef Inner = Table->GetStringTable();
			TArray<TSharedPtr<FJsonValue>> Entries;
			Inner->EnumerateSourceStrings([&Entries](const FString& Key, const FString& Source) -> bool
			{
				TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
				Entry->SetStringField(TEXT("key"),    Key);
				Entry->SetStringField(TEXT("source"), Source);
				Entries.Add(MakeShared<FJsonValueObject>(Entry));
				return true;
			});

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("asset_path"),  Table->GetPathName());
			Result->SetStringField(TEXT("namespace"),   Inner->GetNamespace());
			Result->SetArrayField(TEXT("entries"),      Entries);
			Result->SetNumberField(TEXT("num_entries"), Entries.Num());
			BuildSuccessResponse(OutResponse, Result);
		}

		// Resolve an exact project asset, including a newly created package in memory.
		UObject* ResolveProjectAsset(const FString& Path, UClass* ExpectedClass)
		{
			if (Path.Len() > 512 || !Path.StartsWith(TEXT("/Game/"), ESearchCase::CaseSensitive)) return nullptr;
			const FString Package = FPackageName::ObjectPathToPackageName(Path);
			if (!FPackageName::IsValidLongPackageName(Package)) return nullptr;
			const FString ObjectPath = Package + TEXT(".") + FPackageName::GetLongPackageAssetName(Package);
			if (!Path.Equals(Package) && !Path.Equals(ObjectPath)) return nullptr;
			UObject* Asset = StaticLoadObject(ExpectedClass, nullptr, *ObjectPath, nullptr, LOAD_NoWarn);
			return Asset && Asset->IsAsset() && Asset->GetPathName().Equals(ObjectPath, ESearchCase::CaseSensitive) ? Asset : nullptr;
		}

		// Accept only values representable by the declared leaf type. Validate before opening
		// the transaction so a typo, a lossy integer conversion or a no-op preserves Redo.
		bool CoerceDataAssetNumber(const FNumericProperty* Leaf, const FProperty* Field, double& Value)
		{
			if (!FMath::IsFinite(Value)) return false;
			if ((Field->HasMetaData(TEXT("ClampMin")) && Value < Field->GetDoubleMetaData(TEXT("ClampMin"))) ||
				(Field->HasMetaData(TEXT("ClampMax")) && Value > Field->GetDoubleMetaData(TEXT("ClampMax")))) return false;
			if (Leaf->IsInteger()) return Value >= MIN_int32 && Value <= MAX_int32 && static_cast<int32>(Value) == Value;
			if (CastField<FFloatProperty>(Leaf))
			{
				if (FMath::Abs(Value) > TNumericLimits<float>::Max()) return false;
				Value = static_cast<float>(Value);
			}
			return true;
		}

		TSharedPtr<FJsonValue> ReadDataAssetValue(const FProperty* Property, const void* Address)
		{
			if (const FObjectProperty* Reference = CastField<FObjectProperty>(Property))
			{
				UObject* Target = Reference->GetObjectPropertyValue(Address);
				if (!Target) return MakeShared<FJsonValueNull>();
				if (!Target->IsAsset()) return nullptr;
				return MakeShared<FJsonValueString>(Target->GetPathName());
			}
			if (const FNumericProperty* Numeric = CastField<FNumericProperty>(Property))
			{
				const double Number = Numeric->IsInteger() ? Numeric->GetSignedIntPropertyValue(Address) : Numeric->GetFloatingPointPropertyValue(Address);
				if (!FMath::IsFinite(Number)) return nullptr;
				return MakeShared<FJsonValueNumber>(Number);
			}
			const FVector& Vector = *static_cast<const FVector*>(Address);
			if (Vector.ContainsNaN()) return nullptr;
			return MakeShared<FJsonValueArray>(TArray<TSharedPtr<FJsonValue>>{
				MakeShared<FJsonValueNumber>(Vector.X), MakeShared<FJsonValueNumber>(Vector.Y), MakeShared<FJsonValueNumber>(Vector.Z)});
		}

		bool PrepareDataAssetValue(const TSharedPtr<FJsonObject>& Params, const FProperty* Property, const FProperty* Field, void* OutValue)
		{
			if (const FObjectProperty* Reference = CastField<FObjectProperty>(Property))
			{
				if (Params->HasTypedField<EJson::Null>(TEXT("value")))
				{
					if ((Property->GetPropertyFlags() | Field->GetPropertyFlags()) & (CPF_NoClear | CPF_NonNullable)) return false;
					Reference->SetObjectPropertyValue(OutValue, nullptr);
					return true;
				}
				FString Path;
				if (!Params->HasTypedField<EJson::String>(TEXT("value")) || !Params->TryGetStringField(TEXT("value"), Path)) return false;
				UObject* Target = ResolveProjectAsset(Path, Reference->PropertyClass);
				if (!Target || !Target->IsA(Reference->PropertyClass)) return false;
				Reference->SetObjectPropertyValue(OutValue, Target);
				return true;
			}
			if (const FNumericProperty* Numeric = CastField<FNumericProperty>(Property))
			{
				double Value = 0.0;
				if (!Params->HasTypedField<EJson::Number>(TEXT("value")) || !Params->TryGetNumberField(TEXT("value"), Value) ||
					!CoerceDataAssetNumber(Numeric, Field, Value)) return false;
				if (Numeric->IsInteger()) Numeric->SetIntPropertyValue(OutValue, static_cast<int64>(Value));
				else Numeric->SetFloatingPointPropertyValue(OutValue, Value);
				return true;
			}

			const TArray<TSharedPtr<FJsonValue>>* Items;
			if (!Params->TryGetArrayField(TEXT("value"), Items) || Items->Num() != 3) return false;
			for (const TSharedPtr<FJsonValue>& Item : *Items)
			{
				if (!Item || Item->Type != EJson::Number) return false;
			}
			FVector& Vector = *static_cast<FVector*>(OutValue);
			FString Error;
			return ParseVector3(Params, TEXT("value"), Vector, Error) && !Vector.ContainsNaN() &&
				(!Field->HasMetaData(TEXT("ClampMin")) || Vector.GetMin() >= Field->GetDoubleMetaData(TEXT("ClampMin"))) &&
				(!Field->HasMetaData(TEXT("ClampMax")) || Vector.GetMax() <= Field->GetDoubleMetaData(TEXT("ClampMax")));
		}

		struct FDataAssetPathStep
		{
			FProperty* Field;
			int32 Element;
		};

#if ENGINE_MAJOR_VERSION > 5 || (ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION >= 9)
		using FArrayEventKey = FPropertyChangeEventContainerKey;
		FArrayEventKey ArrayEventKey(FProperty* Field) { return FArrayEventKey(Field); }
#else
		using FArrayEventKey = FString;
		FArrayEventKey ArrayEventKey(FProperty* Field) { return Field->GetName(); }
#endif

		// A Pre/PostEditChange callback can reallocate an array. Never retain an element pointer across one.
		void* ResolveFieldAddress(UDataAsset* Asset, const TArray<FDataAssetPathStep>& Steps)
		{
			void* Address = Asset;
			for (const FDataAssetPathStep& Step : Steps)
			{
				Address = Step.Field->ContainerPtrToValuePtr<void>(Address);
				if (Step.Element != INDEX_NONE)
				{
					FScriptArrayHelper Array(CastFieldChecked<FArrayProperty>(Step.Field), Address);
					if (!Array.IsValidIndex(Step.Element)) return nullptr;
					Address = Array.GetRawPtr(Step.Element);
				}
			}
			return Address;
		}

		bool ParseFieldSegment(FString& Name, int32& Element)
		{
			Element = INDEX_NONE;
			int32 Open;
			if (!Name.FindChar(TEXT('['), Open)) return !Name.Contains(TEXT("]"));
			if (!Open || !Name.EndsWith(TEXT("]"))) return false;
			const FString Digits = Name.Mid(Open + 1, Name.Len() - Open - 2);
			if (Digits.IsEmpty() || Digits.Len() > 10) return false;
			int64 Parsed = 0;
			for (TCHAR Digit : Digits)
			{
				if (Digit < TEXT('0') || Digit > TEXT('9')) return false;
				Parsed = Parsed * 10 + Digit - TEXT('0');
			}
			if (Parsed > MAX_int32) return false;
			Element = static_cast<int32>(Parsed);
			Name.LeftInline(Open);
			return !Name.Contains(TEXT("]"));
		}

		void HandleDataAssetProperty(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse, bool bWrite)
		{
			FString Path, PropertyName;
			if (!Params || !Params->TryGetStringField(TEXT("asset_path"), Path) ||
				!Params->TryGetStringField(TEXT("property_name"), PropertyName) || PropertyName.IsEmpty() || PropertyName.Len() > 512)
			{
				BuildErrorResponse(OutResponse, TEXT("Supply asset_path and a dotted property_name"), TEXT("INVALID_ARGUMENT"));
				return;
			}
			UDataAsset* Asset = Cast<UDataAsset>(ResolveProjectAsset(Path, UDataAsset::StaticClass()));
			if (!Asset)
			{
				BuildErrorResponse(OutResponse, TEXT("Expected an existing /Game DataAsset package or exact object path"), TEXT("ASSET_NOT_FOUND"));
				return;
			}
			if (bWrite && !IsWritableAnimPackage(Asset->GetOutermost()))
			{
				BuildErrorResponse(OutResponse, TEXT("The asset package is read-only"), TEXT("READ_ONLY"));
				return;
			}

			FEditPropertyChain Chain;
			if (PropertyName.StartsWith(TEXT(".")) || PropertyName.EndsWith(TEXT(".")) || PropertyName.Contains(TEXT("..")))
			{
				BuildErrorResponse(OutResponse, TEXT("Property path contains an empty field"), TEXT("INVALID_PROPERTY_PATH"));
				return;
			}
			UStruct* Owner = Asset->GetClass();
			TArray<FDataAssetPathStep> Steps;
			TMap<FArrayEventKey, int32> ArrayIndices;
			TArray<FString> Segments;
			PropertyName.ParseIntoArray(Segments, TEXT("."), false);
			FProperty* Property = nullptr;
			for (int32 Index = 0; Index < Segments.Num(); ++Index)
			{
				FString Name = Segments[Index];
				int32 Element;
				if (!ParseFieldSegment(Name, Element))
				{
					BuildErrorResponse(OutResponse, TEXT("Use Field or Field[nonnegative index]"), TEXT("INVALID_PROPERTY_PATH"));
					return;
				}
				Property = Owner->FindPropertyByName(FName(*Name, FNAME_Find));
				if (!Property || !Property->HasAnyPropertyFlags(CPF_Edit) || Property->HasAnyPropertyFlags(CPF_Transient))
				{
					BuildErrorResponse(OutResponse, FString::Printf(TEXT("Unknown or unavailable field '%s'"), *Segments[Index]), TEXT("INVALID_PROPERTY_PATH"));
					return;
				}
				if (Property->ArrayDim != 1 || Property->HasGetter() || Property->HasSetter())
				{
					BuildErrorResponse(OutResponse, TEXT("Fixed arrays and custom accessors are unsupported"), TEXT("UNSUPPORTED_PROPERTY"));
					return;
				}
				Chain.AddTail(Property);
				Chain.SetActiveMemberPropertyNode(Chain.GetHead()->GetValue());
				Chain.SetActivePropertyNode(Property);
				if (bWrite && (Property->HasAnyPropertyFlags(CPF_EditConst | CPF_DisableEditOnInstance | CPF_NonTransactional) ||
					Property->HasMetaData(TEXT("EditCondition")) || !Asset->CanEditChange(Chain)))
				{
					BuildErrorResponse(OutResponse, TEXT("Field is read-only, conditional or nontransactional"), TEXT("READ_ONLY"));
					return;
				}
				Steps.Add({Property, Element});
				if (Element != INDEX_NONE)
				{
					const FArrayProperty* Array = CastField<FArrayProperty>(Property);
					if (!Array || ArrayIndices.Contains(ArrayEventKey(Property)))
					{
						BuildErrorResponse(OutResponse, TEXT("An index requires a dynamic array with an unambiguous field name"), TEXT("INVALID_PROPERTY_PATH"));
						return;
					}
					ArrayIndices.Add(ArrayEventKey(Property), Element);
					Property = Array->Inner;
				}
				if (Index + 1 < Segments.Num())
				{
					const FStructProperty* Struct = CastField<FStructProperty>(Property);
					if (!Struct)
					{
						BuildErrorResponse(OutResponse, TEXT("Only inline struct fields can be traversed"), TEXT("INVALID_PROPERTY_PATH"));
						return;
					}
					Owner = Struct->Struct;
				}
			}
			const FStructProperty* Struct = CastField<FStructProperty>(Property);
			const bool bVector = Struct && Struct->Struct == TBaseStructure<FVector>::Get();
			const FObjectProperty* Reference = CastField<FObjectProperty>(Property);
			const FProperty* Field = Steps.Last().Field;
			if (Reference && (CastField<FClassProperty>(Property) ||
				(Field->GetPropertyFlags() | Property->GetPropertyFlags()) & (CPF_InstancedReference | CPF_PersistentInstance) ||
				Field->HasMetaData(TEXT("AllowedClasses")) || Field->HasMetaData(TEXT("DisallowedClasses")) ||
				Field->HasMetaData(TEXT("ExactClass")) || Field->HasMetaData(TEXT("MustImplement")) || Field->HasMetaData(TEXT("RequiredAssetDataTags")) ||
				Field->HasMetaData(TEXT("DisallowedAssetDataTags")) || Field->HasMetaData(TEXT("GetAllowedClasses")) ||
				Field->HasMetaData(TEXT("GetDisallowedClasses")) || Field->HasMetaData(TEXT("GetAssetFilter"))))
			{
				BuildErrorResponse(OutResponse, TEXT("Class, instanced and custom-filtered reference fields are unsupported"), TEXT("UNSUPPORTED_PROPERTY"));
				return;
			}
			if (!Reference && !bVector && !CastField<FIntProperty>(Property) && !CastField<FFloatProperty>(Property) && !CastField<FDoubleProperty>(Property))
			{
				BuildErrorResponse(OutResponse, TEXT("Supported leaves are int32, float, double, FVector and hard asset references"), TEXT("UNSUPPORTED_PROPERTY"));
				return;
			}
			void* Address = ResolveFieldAddress(Asset, Steps);
			if (!Address)
			{
				BuildErrorResponse(OutResponse, TEXT("Array index is outside the existing elements"), TEXT("INDEX_OUT_OF_RANGE"));
				return;
			}
			const TSharedPtr<FJsonValue> Previous = ReadDataAssetValue(Property, Address);
			if (!Previous)
			{
				BuildErrorResponse(OutResponse, TEXT("Existing value is outside the supported property contract"), TEXT("INVALID_VALUE"));
				return;
			}
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			if (bWrite)
			{
				FPropertyTempVal NewValue(Property);
				if (!PrepareDataAssetValue(Params, Property, Field, NewValue.Get()))
				{
					BuildErrorResponse(OutResponse, Reference ? TEXT("Supply an existing /Game asset of the declared class, or null for a clearable reference") : bVector ? TEXT("Expected three finite numbers [X,Y,Z] within the field bounds") :
						TEXT("Supply a JSON number within the field's type and clamp bounds"), TEXT("INVALID_VALUE"));
					return;
				}
				const bool bChange = !Property->Identical(Address, NewValue.Get(), 0);
				if (bChange)
				{
					const FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "SetDataAssetProperty", "Edit DataAsset property"));
					Asset->SetFlags(RF_Transactional);
					Asset->Modify();
					Asset->PreEditChange(Chain);
					Address = ResolveFieldAddress(Asset, Steps);
					const bool bElementExists = Address != nullptr;
					if (bElementExists) Property->CopyCompleteValue(Address, NewValue.Get());
					const UObject* EditedObjects[] = {Asset};
					FPropertyChangedEvent Event(Steps.Last().Field, EPropertyChangeType::ValueSet, EditedObjects);
					Event.ObjectIteratorIndex = 0;
					Event.SetArrayIndexPerObject(MakeArrayView(&ArrayIndices, 1));
					Event.SetActiveMemberProperty(Chain.GetHead()->GetValue());
					FPropertyChangedChainEvent Change(Chain, Event);
					Asset->PostEditChangeChainProperty(Change);
					Address = ResolveFieldAddress(Asset, Steps);
					if (!bElementExists || !Address)
					{
						BuildErrorResponse(OutResponse, TEXT("Editor callback removed the selected element. Inspect the asset or use Undo"), TEXT("PROPERTY_CHANGED"));
						return;
					}
				}
				Result->SetField(TEXT("previous_value"), Previous);
			}
			Result->SetStringField(TEXT("asset_path"), Asset->GetOutermost()->GetName());
			Result->SetStringField(TEXT("property_name"), PropertyName);
			const TSharedPtr<FJsonValue> Current = bWrite ? ReadDataAssetValue(Property, Address) : Previous;
			if (!Current)
			{
				BuildErrorResponse(OutResponse, TEXT("Editor callback produced an unsupported value. Inspect the asset or use Undo"), TEXT("INVALID_VALUE"));
				return;
			}
			Result->SetField(TEXT("value"), Current);
			if (bWrite) Result->SetBoolField(TEXT("changed"), !FJsonValue::CompareEqual(*Previous, *Current));
			Result->SetBoolField(TEXT("dirty"), Asset->GetOutermost()->IsDirty());
			BuildSuccessResponse(OutResponse, Result);
		}


		void HandleCreateDataAsset(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			FString Name, ClassPath;
			FString Folder = TEXT("/Game");
			if (!Params.IsValid() || !Params->TryGetStringField(TEXT("name"), Name) ||
				!Params->TryGetStringField(TEXT("subclass"), ClassPath) ||
				(Params->HasField(TEXT("path")) && !Params->TryGetStringField(TEXT("path"), Folder)))
			{
				BuildErrorResponse(OutResponse, TEXT("Supply name, subclass and an optional /Game folder"), TEXT("INVALID_ARGUMENT"));
				return;
			}
			const FString PackageName = Folder + TEXT("/") + Name;
			if (PackageName.Len() > 512 || !PackageName.StartsWith(TEXT("/Game/"), ESearchCase::CaseSensitive) ||
				Name.IsEmpty() || Name.Contains(TEXT("/")) || FName(*Name).IsNone() ||
				!FPackageName::IsValidLongPackageName(PackageName) ||
				!FPackageName::IsValidObjectPath(PackageName + TEXT(".") + Name))
			{
				BuildErrorResponse(OutResponse, TEXT("Use a /Game folder and a single valid asset name"), TEXT("INVALID_PATH"));
				return;
			}
			if (ClassPath.Len() >= NAME_SIZE || !ClassPath.StartsWith(TEXT("/")) ||
				!FPackageName::IsValidObjectPath(ClassPath))
			{
				BuildErrorResponse(OutResponse, TEXT("Use the exact class path from list_data_asset_types"), TEXT("INVALID_ASSET_CLASS"));
				return;
			}
			UClass* Class = ResolveClass(ClassPath, UDataAsset::StaticClass());
			if (!Class || Class->GetPathName() != ClassPath || Class == UDataAsset::StaticClass() ||
				Class->HasAnyClassFlags(CLASS_Abstract | CLASS_Deprecated | CLASS_NewerVersionExists | CLASS_Transient) ||
				!UPackage::StaticClass()->IsChildOf(Class->ClassWithin))
			{
				BuildErrorResponse(OutResponse, TEXT("Expected a concrete package-owned UDataAsset subclass"), TEXT("INVALID_ASSET_CLASS"));
				return;
			}
			if (FindPackage(nullptr, *PackageName) || FPackageName::DoesPackageExist(PackageName))
			{
				BuildErrorResponse(OutResponse, TEXT("Destination package already exists"), TEXT("ASSET_ALREADY_EXISTS"));
				return;
			}
			IAssetTools& AssetTools = FAssetToolsModule::GetModule().Get();
			if (!AssetTools.AllPassWritableFolderFilter({Folder}))
			{
				BuildErrorResponse(OutResponse, TEXT("Destination folder is not writable"), TEXT("INVALID_PATH"));
				return;
			}
			UObject* Asset = AssetTools.CreateAsset(Name, Folder, Class, nullptr);
			if (!Asset)
			{
				BuildErrorResponse(OutResponse, TEXT("AssetTools could not create the DataAsset"), TEXT("CREATE_FAILED"));
				return;
			}
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("asset_path"), Asset->GetOutermost()->GetName());
			Result->SetStringField(TEXT("object_path"), Asset->GetPathName());
			Result->SetStringField(TEXT("class_path"), Asset->GetClass()->GetPathName());
			Result->SetBoolField(TEXT("dirty"), Asset->GetOutermost()->IsDirty());
			BuildSuccessResponse(OutResponse, Result);
		}

		void HandleListDataAssetTypes(const TSharedPtr<FJsonObject>& /*Params*/, TSharedPtr<FJsonObject>& OutResponse)
		{
			// Walk all UClass* in memory, filter to UDataAsset subclasses.
			// Iteration is instant; callers can filter client-side.
			TArray<TSharedPtr<FJsonValue>> Classes;
			// uemcp-allow-class-resolution: enumerates all UClass subclasses (list data-asset types), not identifier→class resolution
			for (TObjectIterator<UClass> It; It; ++It)
			{
				UClass* C = *It;
				if (!C || !C->IsChildOf(UDataAsset::StaticClass()) || C == UDataAsset::StaticClass())
				{
					continue;
				}
				TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
				Entry->SetStringField(TEXT("name"), C->GetName());
				Entry->SetStringField(TEXT("path"), C->GetPathName());
				if (C->GetSuperClass())
				{
					Entry->SetStringField(TEXT("super_class"), C->GetSuperClass()->GetPathName());
				}
				Entry->SetBoolField(TEXT("abstract"), C->HasAnyClassFlags(CLASS_Abstract));
				Entry->SetBoolField(TEXT("native"),   C->HasAnyClassFlags(CLASS_Native));
				Classes.Add(MakeShared<FJsonValueObject>(Entry));
			}

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetArrayField(TEXT("classes"),     Classes);
			Result->SetNumberField(TEXT("num_classes"), Classes.Num());
			BuildSuccessResponse(OutResponse, Result);
		}
	} // anonymous namespace

	void RegisterDataSourceHandlers(FMCPCommandRegistry& Registry)
	{
		RegisterChooserInspection(Registry);
		Registry.Register(TEXT("get_datatable_contents"),     &HandleGetDataTableContents);
		Registry.Register(TEXT("get_string_table_contents"),  &HandleGetStringTableContents);
		Registry.Register(TEXT("list_data_asset_types"),      &HandleListDataAssetTypes);
		Registry.Register(TEXT("create_data_asset"),          &HandleCreateDataAsset);
		Registry.Register(TEXT("get_data_asset_property"), [](const auto& Params, auto& Out) { HandleDataAssetProperty(Params, Out, false); });
		Registry.Register(TEXT("set_data_asset_property"), [](const auto& Params, auto& Out) { HandleDataAssetProperty(Params, Out, true); });
	}
}
