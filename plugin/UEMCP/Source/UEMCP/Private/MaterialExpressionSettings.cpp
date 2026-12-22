// Copyright Noah Butcher. All Rights Reserved.
#include "MaterialExpressionSettings.h"
#include "Engine/Texture.h"
#include "HandlerCommon.h"
#include "Materials/MaterialExpression.h"
#include "Materials/MaterialExpressionTextureBase.h"

namespace UEMCP::MaterialAuthoring
{
UClass* FExpressionKind::Class() const
{
	const FString Leaf = FCString::Strcmp(Name, TEXT("FunctionCall")) == 0 ? TEXT("MaterialFunctionCall") : Name;
	// uemcp-allow-class-resolution: fixed engine classes from the table below, always loaded.
	return FindObject<UClass>(nullptr, *(TEXT("/Script/Engine.MaterialExpression") + Leaf));
}

const TArray<FExpressionKind>& ExpressionKinds()
{
	static const FSetting A{ TEXT("const_a"), TEXT("ConstA") }, B{ TEXT("const_b"), TEXT("ConstB") };
	static const FSetting Parameter{ TEXT("name"), TEXT("ParameterName") }, Group{ TEXT("group"), TEXT("Group") }, Sort{ TEXT("sort_priority"), TEXT("SortPriority") };
	static const FSetting Texture{ TEXT("texture"), TEXT("Texture") }, Sampler{ TEXT("sampler_type"), TEXT("SamplerType"), 0, TEXT("SAMPLERTYPE_") };
	static const FSetting Description{ TEXT("description"), TEXT("Description") };
	static const TArray<FExpressionKind> Kinds = {
		{ TEXT("Constant"), { { TEXT("value"), TEXT("R") } } },
		{ TEXT("Constant2Vector"), { { TEXT("r"), TEXT("R") }, { TEXT("g"), TEXT("G") } } },
		{ TEXT("Constant3Vector"), { { TEXT("value"), TEXT("Constant"), 3 } } },
		{ TEXT("Constant4Vector"), { { TEXT("value"), TEXT("Constant"), 4 } } },
		{ TEXT("Add"), { A, B } }, { TEXT("Subtract"), { A, B } }, { TEXT("Multiply"), { A, B } }, { TEXT("Divide"), { A, B } },
		{ TEXT("Min"), { A, B } }, { TEXT("Max"), { A, B } },
		{ TEXT("LinearInterpolate"), { A, B, { TEXT("const_alpha"), TEXT("ConstAlpha") } } },
		{ TEXT("Clamp"), { { TEXT("min"), TEXT("MinDefault") }, { TEXT("max"), TEXT("MaxDefault") } } },
		{ TEXT("Power"), { { TEXT("exponent"), TEXT("ConstExponent") } } },
		{ TEXT("Saturate"), {} }, { TEXT("OneMinus"), {} }, { TEXT("Abs"), {} }, { TEXT("Frac"), {} }, { TEXT("Floor"), {} },
		{ TEXT("Normalize"), {} }, { TEXT("DotProduct"), {} }, { TEXT("CrossProduct"), {} }, { TEXT("AppendVector"), {} },
		{ TEXT("ComponentMask"), { { TEXT("r"), TEXT("R") }, { TEXT("g"), TEXT("G") }, { TEXT("b"), TEXT("B") }, { TEXT("a"), TEXT("A") } } },
		{ TEXT("Sine"), { { TEXT("period"), TEXT("Period") } } },
		{ TEXT("Time"), {} }, { TEXT("VertexColor"), {} },
		{ TEXT("Fresnel"), { { TEXT("exponent"), TEXT("Exponent") }, { TEXT("base_reflect_fraction"), TEXT("BaseReflectFraction") } } },
		{ TEXT("Panner"), { { TEXT("speed_x"), TEXT("SpeedX") }, { TEXT("speed_y"), TEXT("SpeedY") } } },
		{ TEXT("TextureCoordinate"), { { TEXT("coordinate_index"), TEXT("CoordinateIndex") }, { TEXT("u_tiling"), TEXT("UTiling") }, { TEXT("v_tiling"), TEXT("VTiling") } } },
		{ TEXT("ScalarParameter"), { Parameter, { TEXT("value"), TEXT("DefaultValue") }, { TEXT("min"), TEXT("SliderMin") }, { TEXT("max"), TEXT("SliderMax") }, Group, Sort } },
		{ TEXT("VectorParameter"), { Parameter, { TEXT("value"), TEXT("DefaultValue"), 4 }, Group, Sort } },
		{ TEXT("StaticSwitchParameter"), { Parameter, { TEXT("value"), TEXT("DefaultValue") }, Group, Sort } },
		{ TEXT("TextureObject"), { Texture, Sampler } },
		{ TEXT("TextureSample"), { Texture, Sampler } },
		{ TEXT("TextureSampleParameter2D"), { Parameter, Texture, Sampler, Group, Sort } },
		{ TEXT("FunctionInput"), { { TEXT("name"), TEXT("InputName") }, { TEXT("input_type"), TEXT("InputType"), 0, TEXT("FunctionInput_") },
			{ TEXT("preview_value"), TEXT("PreviewValue"), 4 }, { TEXT("use_preview_as_default"), TEXT("bUsePreviewValueAsDefault") }, Description, Sort } },
		{ TEXT("FunctionOutput"), { { TEXT("name"), TEXT("OutputName") }, Description, Sort } },
		{ TEXT("FunctionCall"), {} },
	};
	return Kinds;
}

const FExpressionKind* FindExpressionKind(const FString& Name)
{
	return ExpressionKinds().FindByPredicate([&Name](const FExpressionKind& Kind) { return Name.Equals(Kind.Name, ESearchCase::CaseSensitive); });
}

const FExpressionKind* FindExpressionKind(const UMaterialExpression* Expression)
{
	return Expression ? ExpressionKinds().FindByPredicate([Expression](const FExpressionKind& Kind) { return Expression->GetClass() == Kind.Class(); }) : nullptr;
}

bool ReadNumber(const TSharedPtr<FJsonValue>& Value, double& Out)
{
	return Value->Type == EJson::Number && Value->TryGetNumber(Out) && FMath::IsFinite(Out) && FMath::Abs(Out) <= MAX_flt;
}

/** The floats of a colour or a float vector. */
float* FloatComponents(const FProperty* Property, void* Address)
{
	const FStructProperty* Struct = CastField<FStructProperty>(Property);
	const bool bFloats = Struct && (Struct->Struct == TBaseStructure<FLinearColor>::Get() || Struct->Struct->GetFName() == TEXT("Vector4f"));
	return bFloats ? static_cast<float*>(Address) : nullptr;
}

const UEnum* EnumOf(const FProperty* Property)
{
	const FByteProperty* Byte = CastField<FByteProperty>(Property);
	if (!Byte) return nullptr;
	return Byte->Enum;
}

/** Returns what was expected, or an empty string once the value is written. */
FString WriteSetting(const FSetting& Setting, FProperty* Property, void* Address, const TSharedPtr<FJsonValue>& Value)
{
	double Number = 0.0;
	FString Text;
	if (Setting.Components > 0)
	{
		const TArray<TSharedPtr<FJsonValue>>* Items = nullptr;
		float* Target = FloatComponents(Property, Address);
		const FString Expected = FString::Printf(TEXT("a list of %d numbers"), Setting.Components);
		if (!Target) return TEXT("a property this engine version has");
		if (!Value->TryGetArray(Items) || Items->Num() != Setting.Components) return Expected;
		for (int32 Index = 0; Index < Items->Num(); ++Index)
		{
			if (!ReadNumber((*Items)[Index], Number)) return Expected;
			Target[Index] = static_cast<float>(Number);
		}
		return FString();
	}
	if (const FBoolProperty* Bool = CastField<FBoolProperty>(Property))
	{
		if (Value->Type != EJson::Boolean) return TEXT("true or false");
		Bool->SetPropertyValue(Address, Value->AsBool());
		return FString();
	}
	if (const UEnum* Enum = EnumOf(Property))
	{
		const int32 Index = Value->Type == EJson::String ? Enum->GetIndexByNameString(Setting.EnumPrefix + Value->AsString()) : INDEX_NONE;
		if (Index != INDEX_NONE && Enum->GetValueByIndex(Index) != Enum->GetMaxEnumValue())
		{
			CastFieldChecked<FByteProperty>(Property)->SetPropertyValue(Address, static_cast<uint8>(Enum->GetValueByIndex(Index)));
			return FString();
		}
		TArray<FString> Choices;
		for (int32 Entry = 0; Entry < Enum->NumEnums() - 1; ++Entry) Choices.Add(Enum->GetNameStringByIndex(Entry).Replace(Setting.EnumPrefix, TEXT(""), ESearchCase::CaseSensitive));
		return TEXT("one of ") + FString::Join(Choices, TEXT(", "));
	}
	if (const FNumericProperty* Numeric = CastField<FNumericProperty>(Property))
	{
		if (!ReadNumber(Value, Number)) return TEXT("a finite number");
		if (!Numeric->IsInteger()) Numeric->SetFloatingPointPropertyValue(Address, Number);
		else if (FMath::Frac(Number) != 0.0 || FMath::Abs(Number) > 1.0e6) return TEXT("a whole number");
		else Numeric->SetIntPropertyValue(Address, static_cast<int64>(Number));
		return FString();
	}
	if (Value->Type != EJson::String) return TEXT("text");
	Text = Value->AsString();
	if (const FNameProperty* Name = CastField<FNameProperty>(Property))
	{
		if (Text.IsEmpty() || Text.Len() > 128 || FName(*Text).IsNone()) return TEXT("a name of 1 to 128 characters");
		Name->SetPropertyValue(Address, FName(*Text));
		return FString();
	}
	if (const FStrProperty* String = CastField<FStrProperty>(Property))
	{
		if (Text.Len() > 1024) return TEXT("at most 1024 characters");
		String->SetPropertyValue(Address, Text);
		return FString();
	}
	const FObjectPropertyBase* Object = CastField<FObjectPropertyBase>(Property);
	UObject* Asset = Object ? FSoftObjectPath(ToObjectPath(Text)).TryLoad() : nullptr;
	if (!Asset || !Asset->IsA(Object->PropertyClass)) return TEXT("the path of an existing texture");
	Object->SetObjectPropertyValue(Address, Asset);
	return FString();
}

bool WriteSettings(const FExpressionKind& Kind, UMaterialExpression* Expression, const FJsonObject& Settings, FString& Problem)
{
	for (const auto& Pair : Settings.Values)
	{
		const FString Name(*Pair.Key);
		const FSetting* Setting = Kind.Settings.FindByPredicate([&Name](const FSetting& Row) { return Name == Row.Name; });
		FProperty* Property = Setting ? Expression->GetClass()->FindPropertyByName(Setting->Property) : nullptr;
		if (!Property)
		{
			TArray<FString> Names;
			for (const FSetting& Row : Kind.Settings) Names.Add(Row.Name);
			Problem = FString::Printf(TEXT("%s has no setting %s. It takes: %s"), Kind.Name, *Name, Names.IsEmpty() ? TEXT("none") : *FString::Join(Names, TEXT(", ")));
			return false;
		}
		const FString Expected = WriteSetting(*Setting, Property, Property->ContainerPtrToValuePtr<void>(Expression), Pair.Value);
		if (!Expected.IsEmpty())
		{
			Problem = FString::Printf(TEXT("%s.%s must be %s"), Kind.Name, *Name, *Expected);
			return false;
		}
	}
	// A normal map read as colour fails to compile, so follow the texture unless the caller chose.
	UMaterialExpressionTextureBase* Sample = Cast<UMaterialExpressionTextureBase>(Expression);
	if (Sample && Settings.HasField(TEXT("texture")) && !Settings.HasField(TEXT("sampler_type"))) Sample->AutoSetSampleType();
	return true;
}

TSharedPtr<FJsonValue> ReadSetting(const FSetting& Setting, const FProperty* Property, const void* Address)
{
	if (const float* Floats = Setting.Components > 0 ? FloatComponents(Property, const_cast<void*>(Address)) : nullptr)
	{
		TArray<TSharedPtr<FJsonValue>> Items;
		for (int32 Index = 0; Index < Setting.Components; ++Index) Items.Add(MakeShared<FJsonValueNumber>(Floats[Index]));
		return MakeShared<FJsonValueArray>(Items);
	}
	if (const FBoolProperty* Bool = CastField<FBoolProperty>(Property)) return MakeShared<FJsonValueBoolean>(Bool->GetPropertyValue(Address));
	if (const UEnum* Enum = EnumOf(Property))
		return MakeShared<FJsonValueString>(Enum->GetNameStringByValue(CastFieldChecked<FByteProperty>(Property)->GetPropertyValue(Address)).Replace(Setting.EnumPrefix, TEXT(""), ESearchCase::CaseSensitive));
	if (const FNumericProperty* Numeric = CastField<FNumericProperty>(Property))
		return MakeShared<FJsonValueNumber>(Numeric->IsInteger() ? static_cast<double>(Numeric->GetSignedIntPropertyValue(Address)) : Numeric->GetFloatingPointPropertyValue(Address));
	if (const FNameProperty* Name = CastField<FNameProperty>(Property)) return MakeShared<FJsonValueString>(Name->GetPropertyValue(Address).ToString());
	if (const FStrProperty* String = CastField<FStrProperty>(Property)) return MakeShared<FJsonValueString>(String->GetPropertyValue(Address));
	const FObjectPropertyBase* Object = CastField<FObjectPropertyBase>(Property);
	const UObject* Asset = Object ? Object->GetObjectPropertyValue(Address) : nullptr;
	if (Asset) return MakeShared<FJsonValueString>(Asset->GetPathName());
	return MakeShared<FJsonValueNull>();
}

bool ReadSettings(const FExpressionKind& Kind, const UMaterialExpression* Expression, FJsonObject& Out)
{
	const UClass* Class = Expression->GetClass();
	bool bComplete = true;
	for (TFieldIterator<FProperty> It(Class); It && It->GetOwnerClass() != UMaterialExpression::StaticClass(); ++It)
	{
		const FSetting* Setting = Kind.Settings.FindByPredicate([&It](const FSetting& Row) { return It->GetFName() == Row.Property; });
		if (Setting) Out.SetField(Setting->Name, ReadSetting(*Setting, *It, It->ContainerPtrToValuePtr<void>(Expression)));
		// A function call's target is reported as function_path.
		else if (It->HasAnyPropertyFlags(CPF_Edit) && It->GetFName() != TEXT("MaterialFunction") && !It->Identical_InContainer(Expression, Class->GetDefaultObject())) bComplete = false;
	}
	return bComplete;
}
}
