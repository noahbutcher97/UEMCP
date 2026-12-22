// Copyright Noah Butcher. All Rights Reserved.
#if WITH_DEV_AUTOMATION_TESTS && WITH_EDITOR
#include "AssetToolsModule.h"
#include "Dom/JsonObject.h"
#include "Editor.h"
#include "Engine/Blueprint.h"
#include "GameplayTagContainer.h"
#include "Kismet2/KismetEditorUtilities.h"
#include "MCPCommandRegistry.h"
#include "Misc/AutomationTest.h"
#include "Misc/NamePermissionList.h"
#include "Misc/PackageName.h"
#include "Misc/ScopeExit.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "UEMCPFixtureLifetime.h"
#include "UObject/Package.h"
#include "UObject/UObjectHash.h"

namespace UEMCP::GameplayAbilityTests
{
	using FJson = TSharedPtr<FJsonObject>;

	/** An unsaved asset path, released when the test ends. */
	struct FAsset
	{
		FString Path = TEXT("/Game/__UEMCPTests/GA_") + FGuid::NewGuid().ToString(EGuidFormats::Digits);
		~FAsset()
		{
			if (UPackage* Package = FindPackage(nullptr, *Path)) Tests::ReleaseFixturePackageFlags(*Package);
			CollectGarbage(GARBAGE_COLLECTION_KEEPFLAGS);
		}
		UBlueprint* Blueprint() const { return FindObject<UBlueprint>(nullptr, *(Path + TEXT(".") + FPackageName::GetLongPackageAssetName(Path))); }
		FJson Call(const TCHAR* Command, const FString& Settings = FString(), const TCHAR* Extra = TEXT("")) const
		{
			const FString Text = FString::Printf(TEXT("{\"asset_path\":\"%s\"%s%s}"), *Path, Extra, Settings.IsEmpty() ? TEXT("") : *(TEXT(",\"settings\":") + Settings));
			FJson Args, Response;
			FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Args);
			FMCPCommandRegistry::Get().Dispatch(Command, Args, Response);
			return Response;
		}
		FString Read() const { return Text(Settings(Call(TEXT("get_gameplay_asset")))); }

		static FString Code(const FJson& Response)
		{
			FString Value;
			if (Response) Response->TryGetStringField(TEXT("code"), Value);
			return Value;
		}
		static FJson Settings(const FJson& Response)
		{
			const FJson* Result = nullptr;
			const FJson* Value = nullptr;
			return Response && Response->TryGetObjectField(TEXT("result"), Result) && (*Result)->TryGetObjectField(TEXT("settings"), Value) ? *Value : nullptr;
		}
		static FString Text(const FJson& Value)
		{
			FString Out;
			if (Value) FJsonSerializer::Serialize(Value.ToSharedRef(), TJsonWriterFactory<>::Create(&Out));
			return Out;
		}
	};

	FString First(const FJson& Settings, const TCHAR* Field)
	{
		const TArray<TSharedPtr<FJsonValue>>* Values = nullptr;
		return Settings && Settings->TryGetArrayField(Field, Values) && Values->Num() == 1 ? (*Values)[0]->AsString() : FString();
	}

	bool SetOngoingQuery(UBlueprint* Blueprint, const TCHAR* TagName)
	{
		TArray<UObject*> Parts;
		GetObjectsWithOuter(Blueprint->GeneratedClass->GetDefaultObject(), Parts);
		for (UObject* Part : Parts)
		{
			const FStructProperty* Field = CastField<FStructProperty>(Part->GetClass()->FindPropertyByName(TEXT("OngoingTagRequirements")));
			const FStructProperty* Query = Field ? CastField<FStructProperty>(Field->Struct->FindPropertyByName(TEXT("TagQuery"))) : nullptr;
			if (!Query || Query->Struct != FGameplayTagQuery::StaticStruct()) continue;
			*Query->ContainerPtrToValuePtr<FGameplayTagQuery>(Field->ContainerPtrToValuePtr<void>(Part)) =
				FGameplayTagQuery::MakeQuery_MatchAnyTags(FGameplayTagContainer(FGameplayTag::RequestGameplayTag(TagName)));
			return true;
		}
		return false;
	}

	const TCHAR* const Burn = TEXT("{\"duration_policy\":\"HasDuration\",\"duration\":4,\"period\":0.5,\"stacking_type\":\"AggregateByTarget\",\"stack_limit\":3,")
		TEXT("\"granted_tags\":[\"Fixture.State.Stunned\"],\"asset_tags\":[\"Fixture.Combat.Block\"],\"ongoing_requirements\":{\"ignore\":[\"Fixture.Combat.Parry\"]},")
		TEXT("\"cues\":[{\"tags\":[\"Audio.SFX.Footstep\"],\"max_level\":2}],\"modifiers\":[")
		TEXT("{\"attribute\":\"/Script/GameplayAbilities.AbilitySystemTestAttributeSet.Health\",\"operation\":\"Additive\",\"magnitude\":-5},")
		TEXT("{\"attribute\":\"AbilitySystemTestAttributeSet.Mana\",\"operation\":\"Additive\",\"set_by_caller\":\"Fixture.Combat.Block\"}]}");
}

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FUEMCPGameplayAbilityAuthoring, "UEMCP.GameplayAbilities.Authoring",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FUEMCPGameplayAbilityAuthoring::RunTest(const FString&)
{
	using namespace UEMCP::GameplayAbilityTests;
	FAsset Effect, Ability, Child, Denied;
	UEMCP::Tests::FScopedFixtureHistory History;
	if (!FindObject<UClass>(nullptr, TEXT("/Script/GameplayAbilities.GameplayEffect")))
	{
		TestEqual(TEXT("A project without the plugin gets a clear refusal"), FAsset::Code(Effect.Call(TEXT("get_gameplay_asset"))), FString(TEXT("GAMEPLAY_ABILITIES_DISABLED")));
		AddInfo(TEXT("Skipped: Gameplay Abilities is not enabled in this project"));
		return true;
	}

	TestEqual(TEXT("A bad setting stops the create"), FAsset::Code(Effect.Call(TEXT("create_gameplay_effect"), TEXT("{\"granted_tags\":[\"No.Such.Tag\"]}"))), FString(TEXT("TAG_NOT_FOUND")));
	TestNull(TEXT("A refused create leaves no asset"), Effect.Blueprint());
	TestEqual(TEXT("An effect can't have an ability parent"), FAsset::Code(Effect.Call(TEXT("create_gameplay_effect"), FString(), TEXT(",\"parent_class\":\"/Script/GameplayAbilities.GameplayAbility\""))), FString(TEXT("INVALID_PARENT_CLASS")));

	const FJson Created = Effect.Call(TEXT("create_gameplay_effect"), Burn);
	const FJson Settings = FAsset::Settings(Created);
	if (!TestTrue(FString::Printf(TEXT("The effect is created: %s"), *FAsset::Text(Created)), Settings.IsValid())) return false;
	TestEqual(TEXT("Duration"), Settings->GetNumberField(TEXT("duration")), 4.0);
	TestEqual(TEXT("Period"), Settings->GetNumberField(TEXT("period")), 0.5);
	TestEqual(TEXT("Stack limit"), Settings->GetNumberField(TEXT("stack_limit")), 3.0);
	TestEqual(TEXT("Stacking"), Settings->GetStringField(TEXT("stacking_type")), FString(TEXT("AggregateByTarget")));
	TestEqual(TEXT("Granted tag"), First(Settings, TEXT("granted_tags")), FString(TEXT("Fixture.State.Stunned")));
	TestEqual(TEXT("Asset tag"), First(Settings, TEXT("asset_tags")), FString(TEXT("Fixture.Combat.Block")));
	TestEqual(TEXT("Requirement"), First(Settings->GetObjectField(TEXT("ongoing_requirements")), TEXT("ignore")), FString(TEXT("Fixture.Combat.Parry")));
	TestEqual(TEXT("One component per kind of tag"), Settings->GetArrayField(TEXT("components")).Num(), 3);
	TestEqual(TEXT("One cue"), Settings->GetArrayField(TEXT("cues")).Num(), 1);
	const TArray<TSharedPtr<FJsonValue>>& Modifiers = Settings->GetArrayField(TEXT("modifiers"));
	if (TestEqual(TEXT("Two modifiers"), Modifiers.Num(), 2))
	{
		TestEqual(TEXT("Attribute"), Modifiers[0]->AsObject()->GetStringField(TEXT("attribute")), FString(TEXT("/Script/GameplayAbilities.AbilitySystemTestAttributeSet.Health")));
		TestEqual(TEXT("Magnitude"), Modifiers[0]->AsObject()->GetNumberField(TEXT("magnitude")), -5.0);
		TestEqual(TEXT("Set by caller"), Modifiers[1]->AsObject()->GetStringField(TEXT("set_by_caller")), FString(TEXT("Fixture.Combat.Block")));
	}
	TestEqual(TEXT("The engine finds nothing wrong"), Created->GetObjectField(TEXT("result"))->GetArrayField(TEXT("validation_errors")).Num(), 0);
	TestEqual(TEXT("A second create is refused"), FAsset::Code(Effect.Call(TEXT("create_gameplay_effect"))), FString(TEXT("ASSET_ALREADY_EXISTS")));
	TestEqual(TEXT("The wrong tool is refused"), FAsset::Code(Effect.Call(TEXT("modify_gameplay_ability"), TEXT("{\"asset_tags\":[]}"))), FString(TEXT("WRONG_ASSET_KIND")));

	const FString Before = Effect.Read();
	struct FRefusal { const TCHAR* Settings; const TCHAR* Code; };
	for (const FRefusal& Case : {
		FRefusal{ TEXT("{\"duration\":9,\"asset_tags\":[\"No.Such.Tag\"]}"), TEXT("TAG_NOT_FOUND") },
		FRefusal{ TEXT("{\"duration\":9,\"modifiers\":[{\"attribute\":\"AbilitySystemTestAttributeSet.Nope\",\"operation\":\"Additive\",\"magnitude\":1}]}"), TEXT("ATTRIBUTE_NOT_FOUND") },
		FRefusal{ TEXT("{\"duration\":9,\"stacking_type\":\"Sideways\"}"), TEXT("INVALID_VALUE") },
		FRefusal{ TEXT("{\"duration\":9,\"duration_policy\":\"Infinite\"}"), TEXT("CONFLICTING_SETTINGS") },
		FRefusal{ TEXT("{\"duration_policy\":\"Instant\",\"period\":1}"), TEXT("CONFLICTING_SETTINGS") },
		FRefusal{ TEXT("{\"duration\":9,\"damage\":1}"), TEXT("INVALID_PARAMS") },
		FRefusal{ TEXT("{}"), TEXT("INVALID_PARAMS") } })
	{
		Effect.Blueprint()->GetOutermost()->SetDirtyFlag(false);
		TestEqual(FString::Printf(TEXT("%s is refused"), Case.Settings), FAsset::Code(Effect.Call(TEXT("modify_gameplay_effect"), Case.Settings)), FString(Case.Code));
		TestEqual(FString::Printf(TEXT("%s changes nothing"), Case.Settings), Effect.Read(), Before);
		TestFalse(FString::Printf(TEXT("%s leaves the package clean"), Case.Settings), Effect.Blueprint()->GetOutermost()->IsDirty());
	}

	const FJson Changed = FAsset::Settings(Effect.Call(TEXT("modify_gameplay_effect"), TEXT("{\"duration\":9,\"modifiers\":[],\"granted_tags\":[\"Fixture.Combat.Parry\"],\"blocked_ability_tags\":[\"Fixture.Combat.Block\"]}")));
	if (!TestTrue(TEXT("The effect changes"), Changed.IsValid())) return false;
	TestEqual(TEXT("New duration"), Changed->GetNumberField(TEXT("duration")), 9.0);
	TestEqual(TEXT("Modifiers are replaced"), Changed->GetArrayField(TEXT("modifiers")).Num(), 0);
	TestEqual(TEXT("Other settings stay"), Changed->GetNumberField(TEXT("period")), 0.5);
	const FString After = Effect.Read();
	TestTrue(TEXT("One Undo restores every setting"), GEditor->UndoTransaction() && Effect.Read() == Before);
	TestTrue(TEXT("One Redo applies them again"), GEditor->RedoTransaction() && Effect.Read() == After);

	FKismetEditorUtilities::CompileBlueprint(Effect.Blueprint(), EBlueprintCompileOptions::SkipGarbageCollection);
	TestTrue(TEXT("The effect compiles"), Effect.Blueprint()->Status != BS_Error);
	TestEqual(TEXT("Compiling keeps the settings"), Effect.Read(), After);

	const FString EffectClass = Effect.Blueprint()->GeneratedClass->GetPathName();
	const FJson Inherited = Child.Call(TEXT("create_gameplay_effect"), FString(), *FString::Printf(TEXT(",\"parent_class\":\"%s\""), *EffectClass));
	if (!TestTrue(FString::Printf(TEXT("A class path works as the parent: %s"), *FAsset::Text(Inherited)), FAsset::Settings(Inherited).IsValid())) return false;
	TestEqual(TEXT("The same path is returned"), Inherited->GetObjectField(TEXT("result"))->GetStringField(TEXT("parent_class")), EffectClass);

	TestTrue(TEXT("A tag query is set on the effect"), SetOngoingQuery(Effect.Blueprint(), TEXT("Fixture.Combat.Block")));
	const FJson Queried = FAsset::Settings(Effect.Call(TEXT("get_gameplay_asset")));
	TestTrue(FString::Printf(TEXT("The query is reported: %s"), *FAsset::Text(Queried)),
		Queried && Queried->GetObjectField(TEXT("ongoing_requirements"))->HasField(TEXT("query_text")) &&
		Queried->GetObjectField(TEXT("ongoing_requirements"))->GetStringField(TEXT("query_text")) == TEXT("AnyTagsMatch(Fixture.Combat.Block)"));

	{
		const TSharedRef<FPathPermissionList> Folders = FAssetToolsModule::GetModule().Get().GetWritableFolderPermissionList();
		const FName Owner(TEXT("UEMCPGameplayAbilityTests"));
		Folders->AddDenyListItem(Owner, TEXT("/Game/__UEMCPTests"));
		ON_SCOPE_EXIT { Folders->UnregisterOwner(Owner); };
		TestEqual(TEXT("A denied folder is refused"), FAsset::Code(Denied.Call(TEXT("create_gameplay_effect"))), FString(TEXT("READ_ONLY")));
		TestNull(TEXT("Nothing is created there"), FindPackage(nullptr, *Denied.Path));
	}

	const FJson Dash = Ability.Call(TEXT("create_gameplay_ability"), FString::Printf(TEXT("{\"asset_tags\":[\"Fixture.Combat.Parry\"],\"activation_blocked_tags\":[\"Fixture.State.Stunned\"],\"net_execution_policy\":\"ServerOnly\",\"cooldown_effect\":\"%s\"}"), *Effect.Path));
	const FJson DashSettings = FAsset::Settings(Dash);
	if (!TestTrue(FString::Printf(TEXT("The ability is created: %s"), *FAsset::Text(Dash)), DashSettings.IsValid())) return false;
	TestTrue(TEXT("The ability has its event graph"), !Ability.Blueprint()->UbergraphPages.IsEmpty());
	TestEqual(TEXT("Ability tag"), First(DashSettings, TEXT("asset_tags")), FString(TEXT("Fixture.Combat.Parry")));
	TestEqual(TEXT("Policy"), DashSettings->GetStringField(TEXT("net_execution_policy")), FString(TEXT("ServerOnly")));
	TestEqual(TEXT("Cooldown"), DashSettings->GetStringField(TEXT("cooldown_effect")), Effect.Path);
	TestEqual(TEXT("A missing effect is refused"), FAsset::Code(Ability.Call(TEXT("modify_gameplay_ability"), TEXT("{\"cost_effect\":\"/Game/No/Such\"}"))), FString(TEXT("EFFECT_NOT_FOUND")));
	const FJson Cleared = FAsset::Settings(Ability.Call(TEXT("modify_gameplay_ability"), TEXT("{\"cooldown_effect\":null}")));
	TestTrue(TEXT("null clears an effect"), Cleared && Cleared->HasTypedField<EJson::Null>(TEXT("cooldown_effect")));
	FKismetEditorUtilities::CompileBlueprint(Ability.Blueprint(), EBlueprintCompileOptions::SkipGarbageCollection);
	TestTrue(TEXT("The ability compiles"), Ability.Blueprint()->Status != BS_Error);
	return true;
}
#endif
