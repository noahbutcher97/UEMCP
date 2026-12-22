// Copyright Noah Butcher. All Rights Reserved.
// Reaches Gameplay Abilities by reflection. Linking its module would stop UEMCP loading in projects that leave the plugin off.
#include "GameplayAbilityHandlers.h"
#include "AssetRegistry/AssetRegistryModule.h"
#include "AssetToolsModule.h"
#include "BlueprintHandlerHelpers.h"
#include "Editor.h"
#include "Engine/Blueprint.h"
#include "Engine/BlueprintGeneratedClass.h"
#include "Factories/Factory.h"
#include "GameplayTagContainer.h"
#include "GameplayTagsManager.h"
#include "Kismet2/BlueprintEditorUtils.h"
#include "Kismet2/KismetEditorUtilities.h"
#include "HandlerCommon.h"
#include "MCPCommandRegistry.h"
#include "MCPResponseBuilder.h"
#include "Misc/DataValidation.h"
#include "Misc/PackageName.h"
#include "ScopedTransaction.h"
#include "UObject/FieldPathProperty.h"
#include "UObject/Package.h"
#include "UObject/UObjectHash.h"

namespace UEMCP::GameplayAbilityAssets
{
using FJson = TSharedPtr<FJsonObject>;
using FValues = TArray<TSharedPtr<FJsonValue>>;
constexpr int32 MaxRows = 64;

enum class EKind : uint8 { Ability, Effect };

// uemcp-allow-class-resolution: probe the optional plugin's own classes without loading its modules.
UClass* LoadedClass(const FString& Path) { return FindObject<UClass>(nullptr, *Path); }
UClass* EngineClass(const TCHAR* Name) { return LoadedClass(FString(TEXT("/Script/GameplayAbilities.")) + Name); }
UClass* BaseClass(EKind Kind) { return EngineClass(Kind == EKind::Ability ? TEXT("GameplayAbility") : TEXT("GameplayEffect")); }

// ── Reflected fields ─────────────────────────────────────────────────────────

/** A /Script class or a Blueprint's class, given as a package name or a class path, only when it is a child of Base. */
UClass* ClassAt(const FString& Path, UClass* Base)
{
	const bool bNative = Path.StartsWith(TEXT("/Script/"));
	const FString Package = FPackageName::ObjectPathToPackageName(Path);
	if (!bNative && (!FPackageName::IsValidLongPackageName(Package) || (!FindPackage(nullptr, *Package) && !FPackageName::DoesPackageExist(Package)))) return nullptr;
	return ResolveClass(Path, Base);
}

/** A field of a UObject or struct value, found by name. */
struct FValueRef
{
	FProperty* Property = nullptr;
	void* Address = nullptr;

	FValueRef() = default;
	FValueRef(const UStruct* Type, void* Container, const TCHAR* Name)
	{
		Property = Type && Container ? Type->FindPropertyByName(Name) : nullptr;
		Address = Property ? Property->ContainerPtrToValuePtr<void>(Container) : nullptr;
	}
	FValueRef(UObject* Object, const TCHAR* Name) : FValueRef(Object ? Object->GetClass() : nullptr, Object, Name) {}

	explicit operator bool() const { return Address != nullptr; }
	const UScriptStruct* Struct() const
	{
		const FStructProperty* AsStruct = CastField<FStructProperty>(Property);
		if (!AsStruct) return nullptr;
		return AsStruct->Struct;
	}
	FValueRef Child(const TCHAR* Name) const { return FValueRef(Struct(), Address, Name); }
	template <typename T> T* As() const { return Struct() == T::StaticStruct() ? static_cast<T*>(Address) : nullptr; }

	double Number() const
	{
		const FNumericProperty* Numeric = CastField<FNumericProperty>(Property);
		return !Numeric ? 0.0 : Numeric->IsInteger() ? static_cast<double>(Numeric->GetSignedIntPropertyValue(Address)) : Numeric->GetFloatingPointPropertyValue(Address);
	}
	void SetNumber(double Value) const
	{
		const FNumericProperty* Numeric = CastField<FNumericProperty>(Property);
		if (!Numeric) return;
		if (Numeric->IsInteger()) Numeric->SetIntPropertyValue(Address, static_cast<int64>(Value));
		else Numeric->SetFloatingPointPropertyValue(Address, Value);
	}
	const UEnum* Enum() const
	{
		if (const FEnumProperty* AsEnum = CastField<FEnumProperty>(Property)) return AsEnum->GetEnum();
		const FByteProperty* AsByte = CastField<FByteProperty>(Property);
		if (!AsByte) return nullptr;
		return AsByte->Enum;
	}
	const FNumericProperty* EnumStorage() const
	{
		const FEnumProperty* AsEnum = CastField<FEnumProperty>(Property);
		return AsEnum ? AsEnum->GetUnderlyingProperty() : CastField<FNumericProperty>(Property);
	}
	FString EnumName() const { return Enum() ? Enum()->GetNameStringByValue(EnumStorage()->GetSignedIntPropertyValue(Address)) : FString(); }
	void SetEnum(int64 Value) const { if (Enum()) EnumStorage()->SetIntPropertyValue(Address, Value); }
	FString Text() const
	{
		FString Value;
		if (Property) Property->ExportTextItem_Direct(Value, Address, nullptr, nullptr, PPF_None);
		return Value;
	}
	/** Drops a curve or other leftover before a plain number goes in. */
	void SetScalable(double Value) const
	{
		if (const UScriptStruct* Type = Struct()) Type->ClearScriptStruct(Address);
		Child(TEXT("Value")).SetNumber(Value);
	}
};

// ── Settings ─────────────────────────────────────────────────────────────────

struct FTagSetting { const TCHAR* Setting; const TCHAR* Property; const TCHAR* Component; };

const FTagSetting AbilityTagSettings[] = {
	{ TEXT("asset_tags"), TEXT("AbilityTags"), nullptr },
	{ TEXT("cancel_abilities_with_tags"), TEXT("CancelAbilitiesWithTag"), nullptr },
	{ TEXT("block_abilities_with_tags"), TEXT("BlockAbilitiesWithTag"), nullptr },
	{ TEXT("activation_owned_tags"), TEXT("ActivationOwnedTags"), nullptr },
	{ TEXT("activation_required_tags"), TEXT("ActivationRequiredTags"), nullptr },
	{ TEXT("activation_blocked_tags"), TEXT("ActivationBlockedTags"), nullptr },
	{ TEXT("source_required_tags"), TEXT("SourceRequiredTags"), nullptr },
	{ TEXT("source_blocked_tags"), TEXT("SourceBlockedTags"), nullptr },
	{ TEXT("target_required_tags"), TEXT("TargetRequiredTags"), nullptr },
	{ TEXT("target_blocked_tags"), TEXT("TargetBlockedTags"), nullptr },
};
// The engine moved these off the effect itself and into components.
const FTagSetting EffectTagSettings[] = {
	{ TEXT("asset_tags"), TEXT("InheritableAssetTags"), TEXT("AssetTagsGameplayEffectComponent") },
	{ TEXT("granted_tags"), TEXT("InheritableGrantedTagsContainer"), TEXT("TargetTagsGameplayEffectComponent") },
	{ TEXT("blocked_ability_tags"), TEXT("InheritableBlockedAbilityTagsContainer"), TEXT("BlockAbilityTagsGameplayEffectComponent") },
};
const FTagSetting EffectRequirementSettings[] = {
	{ TEXT("application_requirements"), TEXT("ApplicationTagRequirements"), TEXT("TargetTagRequirementsGameplayEffectComponent") },
	{ TEXT("ongoing_requirements"), TEXT("OngoingTagRequirements"), TEXT("TargetTagRequirementsGameplayEffectComponent") },
	{ TEXT("removal_requirements"), TEXT("RemovalTagRequirements"), TEXT("TargetTagRequirementsGameplayEffectComponent") },
};
struct FNamedSetting { const TCHAR* Setting; const TCHAR* Property; };
const FNamedSetting AbilityEnumSettings[] = {
	{ TEXT("instancing_policy"), TEXT("InstancingPolicy") },
	{ TEXT("net_execution_policy"), TEXT("NetExecutionPolicy") },
};
const FNamedSetting AbilityEffectSettings[] = {
	{ TEXT("cost_effect"), TEXT("CostGameplayEffectClass") },
	{ TEXT("cooldown_effect"), TEXT("CooldownGameplayEffectClass") },
};
const FNamedSetting EffectEnumSettings[] = {
	{ TEXT("duration_policy"), TEXT("DurationPolicy") },
	{ TEXT("stacking_type"), TEXT("StackingType") },
};

template <typename T, SIZE_T N> const T* FindSetting(const T (&Rows)[N], const FString& Name)
{
	for (const T& Row : Rows) if (Name == Row.Setting) return &Row;
	return nullptr;
}

UObject* FindEffectComponent(UObject* Effect, const TCHAR* ClassName)
{
	const FValueRef Field(Effect, TEXT("GEComponents"));
	const FArrayProperty* Array = CastField<FArrayProperty>(Field.Property);
	const FObjectPropertyBase* Inner = Array ? CastField<FObjectPropertyBase>(Array->Inner) : nullptr;
	const UClass* Class = EngineClass(ClassName);
	if (!Inner || !Class) return nullptr;
	FScriptArrayHelper Items(Array, Field.Address);
	for (int32 Index = 0; Index < Items.Num(); ++Index)
	{
		UObject* Component = Inner->GetObjectPropertyValue(Items.GetRawPtr(Index));
		if (Component && Component->IsA(Class)) return Component;
	}
	return nullptr;
}

UObject* FindOrAddEffectComponent(UObject* Effect, const TCHAR* ClassName)
{
	if (UObject* Existing = FindEffectComponent(Effect, ClassName)) return Existing;
	const FValueRef Field(Effect, TEXT("GEComponents"));
	const FArrayProperty* Array = CastFieldChecked<FArrayProperty>(Field.Property);
	// The same construction as UGameplayEffect::AddComponent.
	UObject* Component = NewObject<UObject>(Effect, EngineClass(ClassName), NAME_None, Effect->GetMaskedFlags(RF_PropagateToSubObjects) | RF_Transactional);
	FScriptArrayHelper Items(Array, Field.Address);
	CastFieldChecked<FObjectPropertyBase>(Array->Inner)->SetObjectPropertyValue(Items.GetRawPtr(Items.AddValue()), Component);
	return Component;
}

/** Every setting is checked while this is built, so applying it can't stop half way. */
struct FPlan
{
	UObject* Defaults = nullptr;
	TArray<TFunction<void()>> Edits;
	FString Code, Message;

	bool Fail(const TCHAR* InCode, const FString& InMessage) { Code = InCode; Message = InMessage; return false; }
	bool Number(const FString& Setting, const TSharedPtr<FJsonValue>& Value, double Min, double Max, double& Out)
	{
		if (Value->Type == EJson::Number && Value->TryGetNumber(Out) && FMath::IsFinite(Out) && Out >= Min && Out <= Max) return true;
		return Fail(TEXT("INVALID_VALUE"), FString::Printf(TEXT("%s must be a number from %g to %g"), *Setting, Min, Max));
	}
	bool Tag(const FString& Setting, const TSharedPtr<FJsonValue>& Value, FGameplayTag& Out)
	{
		FString Name;
		if (Value->Type == EJson::String && Value->TryGetString(Name)) Out = UGameplayTagsManager::Get().RequestGameplayTag(FName(*Name), false);
		return Out.IsValid() || Fail(TEXT("TAG_NOT_FOUND"), FString::Printf(TEXT("%s: the project has no gameplay tag %s. Add it to the project's tags first"), *Setting, *Name));
	}
	bool Tags(const FString& Setting, const TSharedPtr<FJsonValue>& Value, FGameplayTagContainer& Out)
	{
		const FValues* Items = nullptr;
		if (!Value->TryGetArray(Items) || Items->Num() > MaxRows) return Fail(TEXT("INVALID_VALUE"), Setting + TEXT(" must be a list of up to 64 gameplay tags"));
		for (const TSharedPtr<FJsonValue>& Item : *Items)
		{
			FGameplayTag Found;
			if (!Tag(Setting, Item, Found)) return false;
			Out.AddTag(Found);
		}
		return true;
	}
	bool Enum(const FString& Setting, const UEnum* Type, const TSharedPtr<FJsonValue>& Value, int64& Out)
	{
		FString Name;
		if (!Type) return Fail(TEXT("UNSUPPORTED_SETTING"), Setting + TEXT(" doesn't exist in this engine version"));
		if (Value->Type == EJson::String) Value->TryGetString(Name);
		const int32 Index = Name.IsEmpty() ? INDEX_NONE : Type->GetIndexByNameString(Name);
		TArray<FString> Choices;
		for (int32 Entry = 0; Entry < Type->NumEnums() - (Type->ContainsExistingMax() ? 1 : 0); ++Entry)
			if (!Type->HasMetaData(TEXT("Hidden"), Entry)) Choices.AddUnique(Type->GetNameStringByIndex(Entry));
		if (Index == INDEX_NONE || (Type->ContainsExistingMax() && Type->GetValueByIndex(Index) == Type->GetMaxEnumValue()))
			return Fail(TEXT("INVALID_VALUE"), FString::Printf(TEXT("%s must be one of: %s"), *Setting, *FString::Join(Choices, TEXT(", "))));
		Out = Type->GetValueByIndex(Index);
		return true;
	}
};

void NotifyComponent(UObject* Component, const TCHAR* PropertyName)
{
	// The component rebuilds its combined tags and the effect's cached ones from this notice.
	FPropertyChangedEvent Event(Component->GetClass()->FindPropertyByName(PropertyName), EPropertyChangeType::ValueSet);
	Component->PostEditChangeProperty(Event);
}

bool PlanTags(FPlan& Plan, const FTagSetting& Row, const TSharedPtr<FJsonValue>& Value)
{
	FGameplayTagContainer Tags;
	if (!Plan.Tags(Row.Setting, Value, Tags)) return false;
	if (!Row.Component)
	{
		FGameplayTagContainer* Target = FValueRef(Plan.Defaults, Row.Property).As<FGameplayTagContainer>();
		if (!Target) return Plan.Fail(TEXT("UNSUPPORTED_SETTING"), FString(Row.Setting) + TEXT(" doesn't exist in this engine version"));
		Plan.Edits.Add([Target, Tags] { *Target = Tags; });
		return true;
	}
	UClass* Class = EngineClass(Row.Component);
	if (!Class || !FValueRef(Plan.Defaults, TEXT("GEComponents")) || !FValueRef(Class->GetDefaultObject(), Row.Property).Child(TEXT("Added")).As<FGameplayTagContainer>())
		return Plan.Fail(TEXT("UNSUPPORTED_SETTING"), FString(Row.Setting) + TEXT(" doesn't exist in this engine version"));
	Plan.Edits.Add([Effect = Plan.Defaults, Row, Tags]
	{
		UObject* Component = FindOrAddEffectComponent(Effect, Row.Component);
		Component->Modify();
		*FValueRef(Component, Row.Property).Child(TEXT("Added")).As<FGameplayTagContainer>() = Tags;
		NotifyComponent(Component, Row.Property);
	});
	return true;
}

bool PlanRequirements(FPlan& Plan, const FTagSetting& Row, const TSharedPtr<FJsonValue>& Value)
{
	const FJson* Object = nullptr;
	if (!Value->TryGetObject(Object)) return Plan.Fail(TEXT("INVALID_VALUE"), FString(Row.Setting) + TEXT(" must be {require: [...], ignore: [...]}"));
	FGameplayTagContainer Require, Ignore;
	for (const auto& Pair : (*Object)->Values)
	{
		const FString Key(*Pair.Key);
		if (Key != TEXT("require") && Key != TEXT("ignore")) return Plan.Fail(TEXT("INVALID_VALUE"), FString(Row.Setting) + TEXT(" takes only require and ignore"));
		if (!Plan.Tags(FString(Row.Setting) + TEXT(".") + Key, Pair.Value, Key == TEXT("require") ? Require : Ignore)) return false;
	}
	UClass* Class = EngineClass(Row.Component);
	if (!Class || !FValueRef(Class->GetDefaultObject(), Row.Property).Child(TEXT("RequireTags")).As<FGameplayTagContainer>())
		return Plan.Fail(TEXT("UNSUPPORTED_SETTING"), FString(Row.Setting) + TEXT(" doesn't exist in this engine version"));
	Plan.Edits.Add([Effect = Plan.Defaults, Row, Require, Ignore]
	{
		UObject* Component = FindOrAddEffectComponent(Effect, Row.Component);
		Component->Modify();
		const FValueRef Field(Component, Row.Property);
		*Field.Child(TEXT("RequireTags")).As<FGameplayTagContainer>() = Require;
		*Field.Child(TEXT("IgnoreTags")).As<FGameplayTagContainer>() = Ignore;
		NotifyComponent(Component, Row.Property);
	});
	return true;
}

bool PlanEffectReference(FPlan& Plan, const FNamedSetting& Row, const TSharedPtr<FJsonValue>& Value)
{
	const FValueRef Field(Plan.Defaults, Row.Property);
	const FClassProperty* Property = CastField<FClassProperty>(Field.Property);
	if (!Property) return Plan.Fail(TEXT("UNSUPPORTED_SETTING"), FString(Row.Setting) + TEXT(" doesn't exist in this engine version"));
	UClass* Class = nullptr;
	if (Value->Type != EJson::Null)
	{
		FString Path;
		Value->TryGetString(Path);
		Class = ClassAt(Path, Property->MetaClass);
		if (!Class) return Plan.Fail(TEXT("EFFECT_NOT_FOUND"), FString::Printf(TEXT("%s: no gameplay effect at %s"), Row.Setting, *Path));
	}
	Plan.Edits.Add([Property, Address = Field.Address, Class] { Property->SetObjectPropertyValue(Address, Class); });
	return true;
}

/** Accepts Set.Attribute, where Set is a class name or a /Script path. */
FProperty* FindAttribute(const FString& Name)
{
	int32 Split = INDEX_NONE;
	if (!Name.FindLastChar(TEXT(':'), Split) && !Name.FindLastChar(TEXT('.'), Split)) return nullptr;
	const FString Owner = Name.Left(Split);
	const UClass* Class = ResolveClass(Owner, EngineClass(TEXT("AttributeSet")));
	if (!Class) return nullptr;
	FProperty* Property = Class->FindPropertyByName(*Name.Mid(Split + 1));
	const FStructProperty* Data = CastField<FStructProperty>(Property);
	const UScriptStruct* DataType = FindObject<UScriptStruct>(nullptr, TEXT("/Script/GameplayAbilities.GameplayAttributeData"));
	return CastField<FFloatProperty>(Property) || (Data && DataType && Data->Struct->IsChildOf(DataType)) ? Property : nullptr;
}

void SetAttribute(const FValueRef& Field, FProperty* Attribute)
{
	const FValueRef Path = Field.Child(TEXT("Attribute")), Owner = Field.Child(TEXT("AttributeOwner")), Name = Field.Child(TEXT("AttributeName"));
	if (CastField<FFieldPathProperty>(Path.Property)) *static_cast<TFieldPath<FProperty>*>(Path.Address) = Attribute;
	if (const FObjectPropertyBase* Reference = CastField<FObjectPropertyBase>(Owner.Property)) Reference->SetObjectPropertyValue(Owner.Address, Attribute->GetOwnerStruct());
	if (const FStrProperty* String = CastField<FStrProperty>(Name.Property)) String->SetPropertyValue(Name.Address, Attribute->GetName());
}

struct FModifier { FProperty* Attribute = nullptr; int64 Operation = 0; double Magnitude = 0.0; FGameplayTag SetByCaller; };

/** Replaces an array of structs, starting each row from the struct's own defaults. */
template <typename TRow> void PlanRows(FPlan& Plan, const FValueRef& Field, TArray<TRow> Rows, TFunction<void(const FValueRef&, const TRow&)> Write)
{
	Plan.Edits.Add([Field, Rows = MoveTemp(Rows), Write]
	{
		const FArrayProperty* Array = CastFieldChecked<FArrayProperty>(Field.Property);
		FScriptArrayHelper Items(Array, Field.Address);
		Items.EmptyAndAddValues(Rows.Num());
		for (int32 Index = 0; Index < Rows.Num(); ++Index)
		{
			FValueRef Row;
			Row.Property = Array->Inner;
			Row.Address = Items.GetRawPtr(Index);
			Write(Row, Rows[Index]);
		}
	});
}

const UScriptStruct* RowType(const FValueRef& Field)
{
	const FArrayProperty* Array = CastField<FArrayProperty>(Field.Property);
	const FStructProperty* Inner = Array ? CastField<FStructProperty>(Array->Inner) : nullptr;
	if (!Inner) return nullptr;
	return Inner->Struct;
}

bool PlanModifiers(FPlan& Plan, const TSharedPtr<FJsonValue>& Value)
{
	const FValueRef Field(Plan.Defaults, TEXT("Modifiers"));
	const UScriptStruct* Type = RowType(Field);
	const FValues* Items = nullptr;
	if (!Type) return Plan.Fail(TEXT("UNSUPPORTED_SETTING"), TEXT("modifiers don't exist in this engine version"));
	if (!Value->TryGetArray(Items) || Items->Num() > MaxRows) return Plan.Fail(TEXT("INVALID_VALUE"), TEXT("modifiers must be a list of up to 64 rows"));
	const FByteProperty* Operation = CastField<FByteProperty>(Type->FindPropertyByName(TEXT("ModifierOp")));
	const UEnum* OperationType = nullptr;
	if (Operation) OperationType = Operation->Enum;
	TArray<FModifier> Rows;
	for (const TSharedPtr<FJsonValue>& Item : *Items)
	{
		const FString At = FString::Printf(TEXT("modifiers[%d]"), Rows.Num());
		const FJson* Object = nullptr;
		FString Attribute;
		FModifier& Row = Rows.AddDefaulted_GetRef();
		if (!Item->TryGetObject(Object) || !(*Object)->TryGetStringField(TEXT("attribute"), Attribute) || !(*Object)->HasField(TEXT("operation")) ||
			(*Object)->HasField(TEXT("magnitude")) == (*Object)->HasField(TEXT("set_by_caller")))
			return Plan.Fail(TEXT("INVALID_VALUE"), At + TEXT(" needs attribute, operation and one of magnitude or set_by_caller"));
		Row.Attribute = FindAttribute(Attribute);
		if (!Row.Attribute) return Plan.Fail(TEXT("ATTRIBUTE_NOT_FOUND"), FString::Printf(TEXT("%s: no attribute %s. Use AttributeSetClass.Attribute"), *At, *Attribute));
		if (!Plan.Enum(At + TEXT(".operation"), OperationType, (*Object)->TryGetField(TEXT("operation")), Row.Operation)) return false;
		if ((*Object)->HasField(TEXT("magnitude")) ? !Plan.Number(At + TEXT(".magnitude"), (*Object)->TryGetField(TEXT("magnitude")), -MAX_flt, MAX_flt, Row.Magnitude)
			: !Plan.Tag(At + TEXT(".set_by_caller"), (*Object)->TryGetField(TEXT("set_by_caller")), Row.SetByCaller)) return false;
	}
	PlanRows<FModifier>(Plan, Field, MoveTemp(Rows), [](const FValueRef& Target, const FModifier& Row)
	{
		SetAttribute(Target.Child(TEXT("Attribute")), Row.Attribute);
		Target.Child(TEXT("ModifierOp")).SetEnum(Row.Operation);
		const FValueRef Magnitude = Target.Child(TEXT("ModifierMagnitude")), Kind = Magnitude.Child(TEXT("MagnitudeCalculationType"));
		const bool bCaller = Row.SetByCaller.IsValid();
		if (Kind) Kind.SetEnum(Kind.Enum()->GetValueByNameString(bCaller ? TEXT("SetByCaller") : TEXT("ScalableFloat")));
		if (!bCaller) Magnitude.Child(TEXT("ScalableFloatMagnitude")).SetScalable(Row.Magnitude);
		else if (FGameplayTag* Tag = Magnitude.Child(TEXT("SetByCallerMagnitude")).Child(TEXT("DataTag")).As<FGameplayTag>()) *Tag = Row.SetByCaller;
	});
	return true;
}

struct FCue { FGameplayTagContainer Tags; double Min = 0.0, Max = 0.0; };

bool PlanCues(FPlan& Plan, const TSharedPtr<FJsonValue>& Value)
{
	const FValueRef Field(Plan.Defaults, TEXT("GameplayCues"));
	const FValues* Items = nullptr;
	if (!RowType(Field)) return Plan.Fail(TEXT("UNSUPPORTED_SETTING"), TEXT("cues don't exist in this engine version"));
	if (!Value->TryGetArray(Items) || Items->Num() > MaxRows) return Plan.Fail(TEXT("INVALID_VALUE"), TEXT("cues must be a list of up to 64 rows"));
	TArray<FCue> Rows;
	for (const TSharedPtr<FJsonValue>& Item : *Items)
	{
		const FString At = FString::Printf(TEXT("cues[%d]"), Rows.Num());
		const FJson* Object = nullptr;
		FCue& Row = Rows.AddDefaulted_GetRef();
		if (!Item->TryGetObject(Object) || !(*Object)->HasField(TEXT("tags"))) return Plan.Fail(TEXT("INVALID_VALUE"), At + TEXT(" needs tags"));
		if (!Plan.Tags(At + TEXT(".tags"), (*Object)->TryGetField(TEXT("tags")), Row.Tags)) return false;
		if ((*Object)->HasField(TEXT("min_level")) && !Plan.Number(At + TEXT(".min_level"), (*Object)->TryGetField(TEXT("min_level")), 0.0, 1.0e6, Row.Min)) return false;
		if ((*Object)->HasField(TEXT("max_level")) && !Plan.Number(At + TEXT(".max_level"), (*Object)->TryGetField(TEXT("max_level")), 0.0, 1.0e6, Row.Max)) return false;
	}
	PlanRows<FCue>(Plan, Field, MoveTemp(Rows), [](const FValueRef& Target, const FCue& Row)
	{
		if (FGameplayTagContainer* Tags = Target.Child(TEXT("GameplayCueTags")).As<FGameplayTagContainer>()) *Tags = Row.Tags;
		Target.Child(TEXT("MinLevel")).SetNumber(Row.Min);
		Target.Child(TEXT("MaxLevel")).SetNumber(Row.Max);
	});
	return true;
}

bool PlanEnum(FPlan& Plan, const FNamedSetting& Row, const TSharedPtr<FJsonValue>& Value)
{
	const FValueRef Field(Plan.Defaults, Row.Property);
	int64 Parsed = 0;
	if (!Plan.Enum(Row.Setting, Field.Enum(), Value, Parsed)) return false;
	Plan.Edits.Add([Field, Parsed] { Field.SetEnum(Parsed); });
	return true;
}

bool PlanEffectNumber(FPlan& Plan, const FString& Name, const TSharedPtr<FJsonValue>& Value)
{
	UObject* Effect = Plan.Defaults;
	double Number = 0.0;
	if (Name == TEXT("duration"))
	{
		if (!Plan.Number(Name, Value, UE_KINDA_SMALL_NUMBER, 1.0e9, Number)) return false;
		Plan.Edits.Add([Effect, Number]
		{
			const FValueRef Duration(Effect, TEXT("DurationMagnitude")), Kind = Duration.Child(TEXT("MagnitudeCalculationType"));
			if (Kind) Kind.SetEnum(Kind.Enum()->GetValueByNameString(TEXT("ScalableFloat")));
			Duration.Child(TEXT("ScalableFloatMagnitude")).SetScalable(Number);
		});
		return true;
	}
	if (Name == TEXT("period"))
	{
		if (!Plan.Number(Name, Value, 0.0, 1.0e9, Number)) return false;
		Plan.Edits.Add([Effect, Number] { FValueRef(Effect, TEXT("Period")).SetScalable(Number); });
		return true;
	}
	if (!Plan.Number(Name, Value, 0.0, 1.0e6, Number)) return false;
	if (FMath::Frac(Number) != 0.0) return Plan.Fail(TEXT("INVALID_VALUE"), TEXT("stack_limit must be a whole number; 0 means no limit"));
	Plan.Edits.Add([Effect, Number] { FValueRef(Effect, TEXT("StackLimitCount")).SetNumber(Number); });
	return true;
}

/** Settings that Unreal would silently ignore for the effect's duration policy. */
bool CheckEffectPolicy(FPlan& Plan, const FJson& Settings)
{
	FString Policy;
	if (!Settings->TryGetStringField(TEXT("duration_policy"), Policy)) Policy = FValueRef(Plan.Defaults, TEXT("DurationPolicy")).EnumName();
	if (Settings->HasField(TEXT("duration")) && Policy != TEXT("HasDuration")) return Plan.Fail(TEXT("CONFLICTING_SETTINGS"), TEXT("duration only applies when duration_policy is HasDuration"));
	if (Policy != TEXT("Instant")) return true;
	for (const TCHAR* Name : { TEXT("period"), TEXT("granted_tags"), TEXT("blocked_ability_tags"), TEXT("stacking_type"), TEXT("stack_limit"), TEXT("ongoing_requirements"), TEXT("removal_requirements") })
		if (Settings->HasField(Name)) return Plan.Fail(TEXT("CONFLICTING_SETTINGS"), FString(Name) + TEXT(" has no effect when duration_policy is Instant"));
	return true;
}

bool BuildPlan(FPlan& Plan, EKind Kind, UObject* Defaults, const FJson& Settings)
{
	Plan.Defaults = Defaults;
	for (const auto& Pair : Settings->Values)
	{
		const FString Name(*Pair.Key);
		const TSharedPtr<FJsonValue>& Value = Pair.Value;
		bool bKnown = true, bOk = true;
		if (Kind == EKind::Ability)
		{
			if (const FTagSetting* Tags = FindSetting(AbilityTagSettings, Name)) bOk = PlanTags(Plan, *Tags, Value);
			else if (const FNamedSetting* Policy = FindSetting(AbilityEnumSettings, Name)) bOk = PlanEnum(Plan, *Policy, Value);
			else if (const FNamedSetting* Effect = FindSetting(AbilityEffectSettings, Name)) bOk = PlanEffectReference(Plan, *Effect, Value);
			else bKnown = false;
		}
		else if (const FTagSetting* Tags = FindSetting(EffectTagSettings, Name)) bOk = PlanTags(Plan, *Tags, Value);
		else if (const FTagSetting* Requirement = FindSetting(EffectRequirementSettings, Name)) bOk = PlanRequirements(Plan, *Requirement, Value);
		else if (const FNamedSetting* Policy = FindSetting(EffectEnumSettings, Name)) bOk = PlanEnum(Plan, *Policy, Value);
		else if (Name == TEXT("duration") || Name == TEXT("period") || Name == TEXT("stack_limit")) bOk = PlanEffectNumber(Plan, Name, Value);
		else if (Name == TEXT("modifiers")) bOk = PlanModifiers(Plan, Value);
		else if (Name == TEXT("cues")) bOk = PlanCues(Plan, Value);
		else bKnown = false;
		if (!bKnown) return Plan.Fail(TEXT("INVALID_PARAMS"), FString::Printf(TEXT("Unknown setting %s"), *Name));
		if (!bOk) return false;
	}
	return Kind == EKind::Ability || CheckEffectPolicy(Plan, Settings);
}

// ── Reading back ─────────────────────────────────────────────────────────────

FValues TagValues(const FGameplayTagContainer* Tags)
{
	FValues Result;
	if (Tags) for (const FGameplayTag& Tag : *Tags) Result.Add(MakeShared<FJsonValueString>(Tag.ToString()));
	return Result;
}

/** A plain number, or null when a curve scales it. */
void ReadScalable(const FValueRef& Field, const TCHAR* Name, FJsonObject& Out)
{
	const FValueRef Table = Field.Child(TEXT("Curve")).Child(TEXT("CurveTable"));
	const FObjectPropertyBase* Reference = CastField<FObjectPropertyBase>(Table.Property);
	if (Reference && Reference->GetObjectPropertyValue(Table.Address)) Out.SetStringField(FString(Name) + TEXT("_text"), Field.Text());
	else Out.SetNumberField(Name, Field.Child(TEXT("Value")).Number());
}

void ReadMagnitude(const FValueRef& Field, const TCHAR* Name, FJsonObject& Out)
{
	const FString Kind = Field.Child(TEXT("MagnitudeCalculationType")).EnumName();
	if (Kind == TEXT("ScalableFloat")) ReadScalable(Field.Child(TEXT("ScalableFloatMagnitude")), Name, Out);
	else if (Kind == TEXT("SetByCaller"))
	{
		const FGameplayTag* Tag = Field.Child(TEXT("SetByCallerMagnitude")).Child(TEXT("DataTag")).As<FGameplayTag>();
		Out.SetStringField(TEXT("set_by_caller"), Tag ? Tag->ToString() : FString());
	}
	else Out.SetStringField(FString(Name) + TEXT("_text"), Field.Text());
}

template <typename TRead> FValues ReadRows(const FValueRef& Field, TRead Read)
{
	FValues Result;
	if (!RowType(Field)) return Result;
	const FArrayProperty* Array = CastField<FArrayProperty>(Field.Property);
	FScriptArrayHelper Items(Array, Field.Address);
	for (int32 Index = 0; Index < Items.Num(); ++Index)
	{
		FValueRef Row;
		Row.Property = Array->Inner;
		Row.Address = Items.GetRawPtr(Index);
		FJson Entry = MakeShared<FJsonObject>();
		Read(Row, *Entry);
		Result.Add(MakeShared<FJsonValueObject>(Entry));
	}
	return Result;
}

FString AttributeName(const FValueRef& Field)
{
	const FValueRef Path = Field.Child(TEXT("Attribute"));
	const FProperty* Attribute = CastField<FFieldPathProperty>(Path.Property) ? static_cast<TFieldPath<FProperty>*>(Path.Address)->Get() : nullptr;
	return Attribute && Attribute->GetOwnerStruct() ? Attribute->GetOwnerStruct()->GetPathName() + TEXT(".") + Attribute->GetName() : FString();
}

/** Written out from the conditions; the query's own description is empty when code built it. */
FString QueryText(const FGameplayTagQueryExpression& Expression)
{
	TArray<FString> Parts;
	for (const FGameplayTag& Tag : Expression.TagSet) Parts.Add(Tag.ToString());
	for (const FGameplayTagQueryExpression& Inner : Expression.ExprSet) Parts.Add(QueryText(Inner));
	return StaticEnum<EGameplayTagQueryExprType>()->GetNameStringByValue(static_cast<int64>(Expression.ExprType)) + TEXT("(") + FString::Join(Parts, TEXT(", ")) + TEXT(")");
}

FJson ReadRequirements(const FValueRef& Field)
{
	FJson Entry = MakeShared<FJsonObject>();
	Entry->SetArrayField(TEXT("require"), TagValues(Field.Child(TEXT("RequireTags")).As<FGameplayTagContainer>()));
	Entry->SetArrayField(TEXT("ignore"), TagValues(Field.Child(TEXT("IgnoreTags")).As<FGameplayTagContainer>()));
	// These tools don't edit queries, but an effect with only a query is not unconditional.
	const FGameplayTagQuery* Query = Field.Child(TEXT("TagQuery")).As<FGameplayTagQuery>();
	if (Query && !Query->IsEmpty())
	{
		FGameplayTagQueryExpression Expression;
		Query->GetQueryExpr(Expression);
		Entry->SetStringField(TEXT("query_text"), QueryText(Expression));
	}
	return Entry;
}

bool HasRequirements(const FJson& Entry)
{
	return Entry->HasField(TEXT("query_text")) || !Entry->GetArrayField(TEXT("require")).IsEmpty() || !Entry->GetArrayField(TEXT("ignore")).IsEmpty();
}

void ReadEffect(UObject* Effect, FJsonObject& Out)
{
	for (const FNamedSetting& Row : EffectEnumSettings) Out.SetStringField(Row.Setting, FValueRef(Effect, Row.Property).EnumName());
	if (Out.GetStringField(TEXT("duration_policy")) == TEXT("HasDuration")) ReadMagnitude(FValueRef(Effect, TEXT("DurationMagnitude")), TEXT("duration"), Out);
	ReadScalable(FValueRef(Effect, TEXT("Period")), TEXT("period"), Out);
	Out.SetNumberField(TEXT("stack_limit"), FValueRef(Effect, TEXT("StackLimitCount")).Number());
	Out.SetArrayField(TEXT("modifiers"), ReadRows(FValueRef(Effect, TEXT("Modifiers")), [](const FValueRef& Row, FJsonObject& Entry)
	{
		Entry.SetStringField(TEXT("attribute"), AttributeName(Row.Child(TEXT("Attribute"))));
		Entry.SetStringField(TEXT("operation"), Row.Child(TEXT("ModifierOp")).EnumName());
		ReadMagnitude(Row.Child(TEXT("ModifierMagnitude")), TEXT("magnitude"), Entry);
		const FJson Source = ReadRequirements(Row.Child(TEXT("SourceTags"))), Target = ReadRequirements(Row.Child(TEXT("TargetTags")));
		if (HasRequirements(Source)) Entry.SetObjectField(TEXT("source_requirements"), Source);
		if (HasRequirements(Target)) Entry.SetObjectField(TEXT("target_requirements"), Target);
	}));
	Out.SetArrayField(TEXT("cues"), ReadRows(FValueRef(Effect, TEXT("GameplayCues")), [](const FValueRef& Row, FJsonObject& Entry)
	{
		Entry.SetArrayField(TEXT("tags"), TagValues(Row.Child(TEXT("GameplayCueTags")).As<FGameplayTagContainer>()));
		Entry.SetNumberField(TEXT("min_level"), Row.Child(TEXT("MinLevel")).Number());
		Entry.SetNumberField(TEXT("max_level"), Row.Child(TEXT("MaxLevel")).Number());
	}));
	for (const FTagSetting& Row : EffectTagSettings)
	{
		const FValueRef Field(FindEffectComponent(Effect, Row.Component), Row.Property);
		const FGameplayTagContainer* Combined = Field.Child(TEXT("CombinedTags")).As<FGameplayTagContainer>();
		const FGameplayTagContainer* Added = Field.Child(TEXT("Added")).As<FGameplayTagContainer>();
		Out.SetArrayField(Row.Setting, TagValues(Added));
		// A child effect also carries its parent's tags.
		if (Combined && Added && *Combined != *Added) Out.SetArrayField(FString(Row.Setting) + TEXT("_with_inherited"), TagValues(Combined));
	}
	for (const FTagSetting& Row : EffectRequirementSettings)
	{
		Out.SetObjectField(Row.Setting, ReadRequirements(FValueRef(FindEffectComponent(Effect, Row.Component), Row.Property)));
	}
	FValues Components;
	const FValueRef Field(Effect, TEXT("GEComponents"));
	if (const FArrayProperty* Array = CastField<FArrayProperty>(Field.Property))
	{
		FScriptArrayHelper Items(Array, Field.Address);
		for (int32 Index = 0; Index < Items.Num(); ++Index)
			if (const UObject* Component = CastFieldChecked<FObjectPropertyBase>(Array->Inner)->GetObjectPropertyValue(Items.GetRawPtr(Index)))
				Components.Add(MakeShared<FJsonValueString>(Component->GetClass()->GetPathName()));
	}
	Out.SetArrayField(TEXT("components"), Components);
}

void ReadAbility(UObject* Ability, FJsonObject& Out)
{
	for (const FTagSetting& Row : AbilityTagSettings) Out.SetArrayField(Row.Setting, TagValues(FValueRef(Ability, Row.Property).As<FGameplayTagContainer>()));
	for (const FNamedSetting& Row : AbilityEnumSettings) Out.SetStringField(Row.Setting, FValueRef(Ability, Row.Property).EnumName());
	for (const FNamedSetting& Row : AbilityEffectSettings)
	{
		const FValueRef Field(Ability, Row.Property);
		const FClassProperty* Property = CastField<FClassProperty>(Field.Property);
		const UClass* Class = Property ? Cast<UClass>(Property->GetObjectPropertyValue(Field.Address)) : nullptr;
		if (!Class) Out.SetField(Row.Setting, MakeShared<FJsonValueNull>());
		else Out.SetStringField(Row.Setting, Class->ClassGeneratedBy ? Class->GetOutermost()->GetName() : Class->GetPathName());
	}
}

void Reply(FJson& Out, EKind Kind, UBlueprint* Blueprint, bool bWrite)
{
	UObject* Defaults = Blueprint->GeneratedClass->GetDefaultObject();
	TSharedRef<FJsonObject> Result = MakeShared<FJsonObject>(), Settings = MakeShared<FJsonObject>();
	Result->SetStringField(TEXT("asset_path"), Blueprint->GetOutermost()->GetName());
	Result->SetStringField(TEXT("kind"), Kind == EKind::Ability ? TEXT("ability") : TEXT("effect"));
	Result->SetStringField(TEXT("parent_class"), Blueprint->ParentClass ? Blueprint->ParentClass->GetPathName() : FString());
	Kind == EKind::Ability ? ReadAbility(Defaults, *Settings) : ReadEffect(Defaults, *Settings);
	Result->SetObjectField(TEXT("settings"), Settings);
	FDataValidationContext Context;
	AsConst(*Defaults).IsDataValid(Context);
	TArray<FText> Warnings, Errors;
	Context.SplitIssues(Warnings, Errors);
	auto Texts = [](const TArray<FText>& Issues) { FValues Rows; for (const FText& Issue : Issues) Rows.Add(MakeShared<FJsonValueString>(Issue.ToString())); return Rows; };
	Result->SetArrayField(TEXT("validation_errors"), Texts(Errors));
	Result->SetArrayField(TEXT("validation_warnings"), Texts(Warnings));
	Result->SetBoolField(TEXT("dirty"), Blueprint->GetOutermost()->IsDirty());
	if (bWrite) Result->SetBoolField(TEXT("saved"), false);
	BuildSuccessResponse(Out, Result);
}

// ── Commands ─────────────────────────────────────────────────────────────────

bool IsAvailable(FJson& Out)
{
	if (BaseClass(EKind::Ability) && BaseClass(EKind::Effect)) return true;
	BuildErrorResponse(Out, TEXT("Enable the Gameplay Abilities plugin in this project and restart the editor"), TEXT("GAMEPLAY_ABILITIES_DISABLED"));
	return false;
}

bool IsIdle(FJson& Out)
{
	if (GEditor && !GEditor->PlayWorld && !GEditor->IsPlaySessionInProgress() && !GIsTransacting) return true;
	BuildErrorResponse(Out, TEXT("Requires an idle editor outside PIE and Undo/Redo"), TEXT("EDITOR_BUSY"));
	return false;
}

FJson ReadSettings(const FJson& Params)
{
	const FJson* Settings = nullptr;
	return Params->TryGetObjectField(TEXT("settings"), Settings) ? *Settings : MakeShared<FJsonObject>();
}

void ApplyPlan(const FPlan& Plan, UBlueprint* Blueprint)
{
	Blueprint->Modify();
	Plan.Defaults->SetFlags(RF_Transactional);
	Plan.Defaults->Modify();
	for (const TFunction<void()>& Edit : Plan.Edits) Edit();
	Plan.Defaults->PostEditChange();
	FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
}

bool ReadPath(const FJson& Params, FString& Out, FJson& Response)
{
	if (Params && Params->TryGetStringField(TEXT("asset_path"), Out) && Out.StartsWith(TEXT("/Game/"), ESearchCase::CaseSensitive) && Out.Len() <= 512 &&
		FPackageName::IsValidLongPackageName(Out)) return true;
	BuildErrorResponse(Response, TEXT("Supply the exact /Game package name"), TEXT("INVALID_ASSET_PATH"));
	return false;
}

UBlueprint* LoadAsset(const FString& Path, EKind& Kind, FJson& Out)
{
	UBlueprint* Blueprint = LoadObject<UBlueprint>(nullptr, *(Path + TEXT(".") + FPackageName::GetLongPackageAssetName(Path)), nullptr, LOAD_NoWarn);
	const UClass* Class = Blueprint ? Blueprint->GeneratedClass.Get() : nullptr;
	if (Class && Class->IsChildOf(BaseClass(EKind::Ability))) Kind = EKind::Ability;
	else if (Class && Class->IsChildOf(BaseClass(EKind::Effect))) Kind = EKind::Effect;
	else
	{
		BuildErrorResponse(Out, FString::Printf(TEXT("No gameplay ability or effect Blueprint at %s"), *Path), TEXT("ASSET_NOT_FOUND"));
		return nullptr;
	}
	return Blueprint;
}

UClass* ResolveParent(const FJson& Params, EKind Kind)
{
	FString Path;
	if (!Params->TryGetStringField(TEXT("parent_class"), Path)) return BaseClass(Kind);
	UClass* Class = ClassAt(Path, BaseClass(Kind));
	return Class && FKismetEditorUtilities::CanCreateBlueprintOfClass(Class) ? Class : nullptr;
}

UBlueprint* MakeBlueprint(EKind Kind, UClass* Parent, UPackage* Package, const FName Name)
{
	constexpr EObjectFlags Flags = RF_Public | RF_Standalone | RF_Transactional;
	// The engine's own factory gives an ability its graph and event nodes.
	UClass* FactoryClass = Kind == EKind::Ability ? LoadedClass(TEXT("/Script/GameplayAbilitiesEditor.GameplayAbilitiesBlueprintFactory")) : nullptr;
	if (Kind == EKind::Effect || !FactoryClass)
		return FKismetEditorUtilities::CreateBlueprint(Parent, Package, Name, BPTYPE_Normal, UBlueprint::StaticClass(), UBlueprintGeneratedClass::StaticClass());
	UFactory* Factory = NewObject<UFactory>(GetTransientPackage(), FactoryClass);
	const FValueRef ParentField(Factory, TEXT("ParentClass"));
	const FClassProperty* Property = CastField<FClassProperty>(ParentField.Property);
	if (!Property) return nullptr;
	Property->SetObjectPropertyValue(ParentField.Address, Parent);
	return Cast<UBlueprint>(Factory->FactoryCreateNew(Factory->GetSupportedClass(), Package, Name, Flags, nullptr, GWarn));
}

/** Frees the path of a package that was never announced as an asset. */
void Discard(UPackage* Package)
{
	Package->SetDirtyFlag(false);
	ForEachObjectWithPackage(Package, [](UObject* Object) { Object->ClearFlags(RF_Public | RF_Standalone); return true; });
	Package->Rename(*MakeUniqueObjectName(nullptr, UPackage::StaticClass(), TEXT("/Temp/UEMCPDiscarded")).ToString(), nullptr, REN_DontCreateRedirectors | REN_NonTransactional);
}

void Create(const FJson& Params, FJson& Out, EKind Kind)
{
	FString Path;
	if (!IsAvailable(Out) || !IsIdle(Out) || !ReadPath(Params, Path, Out)) return;
	if (FindPackage(nullptr, *Path) || FPackageName::DoesPackageExist(Path))
	{
		BuildErrorResponse(Out, TEXT("Destination package already exists"), TEXT("ASSET_ALREADY_EXISTS"));
		return;
	}
	if (!FAssetToolsModule::GetModule().Get().AllPassWritableFolderFilter({FPackageName::GetLongPackagePath(Path)}))
	{
		BuildErrorResponse(Out, TEXT("This editor does not allow changes in the destination folder"), TEXT("READ_ONLY"));
		return;
	}
	UClass* Parent = ResolveParent(Params, Kind);
	if (!Parent)
	{
		BuildErrorResponse(Out, TEXT("parent_class must be a Blueprintable class of the same kind, as a /Script path or a /Game Blueprint path"), TEXT("INVALID_PARENT_CLASS"));
		return;
	}
	// Check the settings against the parent first, so a refusal leaves no asset behind.
	const FJson Settings = ReadSettings(Params);
	FPlan Check;
	if (!BuildPlan(Check, Kind, Parent->GetDefaultObject(), Settings))
	{
		BuildErrorResponse(Out, Check.Message + TEXT(". Nothing was created"), Check.Code);
		return;
	}
	UPackage* Package = CreatePackage(*Path);
	UBlueprint* Blueprint = MakeBlueprint(Kind, Parent, Package, *FPackageName::GetLongPackageAssetName(Path));
	if (!Blueprint || !Blueprint->GeneratedClass)
	{
		Discard(Package);
		BuildErrorResponse(Out, TEXT("Unreal could not create the Blueprint"), TEXT("CREATE_FAILED"));
		return;
	}
	FPlan Plan;
	if (!BuildPlan(Plan, Kind, Blueprint->GeneratedClass->GetDefaultObject(), Settings))
	{
		Discard(Package);
		BuildErrorResponse(Out, Plan.Message + TEXT(". Nothing was created"), Plan.Code);
		return;
	}
	FAssetRegistryModule::AssetCreated(Blueprint);
	Package->MarkPackageDirty();
	ApplyPlan(Plan, Blueprint);
	Reply(Out, Kind, Blueprint, true);
}

void Modify(const FJson& Params, FJson& Out, EKind Expected)
{
	FString Path;
	EKind Kind = Expected;
	if (!IsAvailable(Out) || !IsIdle(Out) || !ReadPath(Params, Path, Out)) return;
	UBlueprint* Blueprint = LoadAsset(Path, Kind, Out);
	if (!Blueprint) return;
	if (Kind != Expected)
	{
		BuildErrorResponse(Out, FString::Printf(TEXT("%s is a gameplay %s"), *Path, Kind == EKind::Ability ? TEXT("ability") : TEXT("effect")), TEXT("WRONG_ASSET_KIND"));
		return;
	}
	if (!IsWritableAnimPackage(Blueprint->GetOutermost()))
	{
		BuildErrorResponse(Out, TEXT("The Blueprint package is read-only"), TEXT("READ_ONLY"));
		return;
	}
	const FJson Settings = ReadSettings(Params);
	FPlan Plan;
	if (Settings->Values.IsEmpty()) Plan.Fail(TEXT("INVALID_PARAMS"), TEXT("Supply at least one setting"));
	else BuildPlan(Plan, Kind, Blueprint->GeneratedClass->GetDefaultObject(), Settings);
	if (!Plan.Code.IsEmpty())
	{
		BuildErrorResponse(Out, Plan.Message + TEXT(". Nothing was changed"), Plan.Code);
		return;
	}
	const FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "EditGameplayAsset", "Edit gameplay ability or effect"));
	ApplyPlan(Plan, Blueprint);
	Reply(Out, Kind, Blueprint, true);
}

void Get(const FJson& Params, FJson& Out)
{
	FString Path;
	EKind Kind = EKind::Ability;
	if (!IsAvailable(Out) || !ReadPath(Params, Path, Out)) return;
	if (UBlueprint* Blueprint = LoadAsset(Path, Kind, Out)) Reply(Out, Kind, Blueprint, false);
}
}

namespace UEMCP
{
	void RegisterGameplayAbilityHandlers(FMCPCommandRegistry& Registry)
	{
		using namespace GameplayAbilityAssets;
		Registry.Register(TEXT("get_gameplay_asset"), &Get);
		Registry.Register(TEXT("create_gameplay_ability"), [](const FJson& Params, FJson& Out) { Create(Params, Out, EKind::Ability); });
		Registry.Register(TEXT("create_gameplay_effect"), [](const FJson& Params, FJson& Out) { Create(Params, Out, EKind::Effect); });
		Registry.Register(TEXT("modify_gameplay_ability"), [](const FJson& Params, FJson& Out) { Modify(Params, Out, EKind::Ability); });
		Registry.Register(TEXT("modify_gameplay_effect"), [](const FJson& Params, FJson& Out) { Modify(Params, Out, EKind::Effect); });
	}
}
