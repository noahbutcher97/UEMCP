// Copyright Noah Butcher. All Rights Reserved.
#if WITH_DEV_AUTOMATION_TESTS
#include "Animation/AnimMontage.h"
#include "Animation/AnimSequence.h"
#include "AssetRegistry/AssetRegistryModule.h"
#include "Dom/JsonObject.h"
#include "Editor.h"
#include "Editor/TransBuffer.h"
#include "MCPCommandRegistry.h"
#include "Misc/AutomationTest.h"
#include "Misc/ScopeExit.h"
#include "UEMCPAnimationFixtureChecks.h"
#include "UObject/StrongObjectPtr.h"

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FUEMCPMontageTimeline, "UEMCP.Animation.MontageTimeline",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)

bool FUEMCPMontageTimeline::RunTest(const FString&)
{
	if (!TestTrue(TEXT("Idle Undo history"), GEditor && GEditor->Trans && !GEditor->Trans->IsActive() && !GUndo)) return false;
	UEMCP::Tests::FAnimationFixtureCaller Caller(*this);
	if (!Caller.SeedRedo()) return false;
	UEMCP::Tests::FScopedFixtureHistory History;
	const FString Name = TEXT("AM_Timeline_") + FGuid::NewGuid().ToString(EGuidFormats::Digits);
	auto Invoke = [](const TCHAR* Command, const TSharedPtr<FJsonObject>& Args)
	{
		TSharedPtr<FJsonObject> Response;
		UEMCP::FMCPCommandRegistry::Get().Dispatch(Command, Args, Response);
		return Response;
	};
	auto Args = MakeShared<FJsonObject>();
	Args->SetStringField(TEXT("name"), Name);
	Args->SetStringField(TEXT("path"), TEXT("/Game/__UEMCPTests"));
	Args->SetStringField(TEXT("anim_sequence"), TEXT("/Engine/Tutorial/SubEditors/TutorialAssets/Character/Tutorial_Walk_Fwd"));
	const FString PackagePath = TEXT("/Game/__UEMCPTests/") + Name;
	const FString Path = PackagePath + TEXT(".") + Name;
	if (!TestNull(TEXT("Fixture destination is new"), FindPackage(nullptr, *PackagePath))) return false;
	UAnimMontage* Montage = nullptr;
	ON_SCOPE_EXIT
	{
		History.ReleaseTransactions();
		if (Montage)
		{
			FAssetRegistryModule::AssetDeleted(Montage);
			Montage->ClearFlags(RF_Public | RF_Standalone);
		}
		if (UPackage* Package = FindPackage(nullptr, *PackagePath))
			UEMCP::Tests::ReleaseFixturePackageFlags(*Package);
	};
	Invoke(TEXT("create_montage"), Args);
	Montage = FindObject<UAnimMontage>(nullptr, *Path);
	if (!TestNotNull(TEXT("Created montage"), Montage)) return false;
	const FAnimSegment* Segment = Montage->SlotAnimTracks.IsEmpty() ? nullptr : Montage->SlotAnimTracks[0].AnimTrack.GetSegmentAtTime(0.f);
	UAnimSequenceBase* SourceClip = Segment ? Segment->GetAnimReference() : nullptr;
	if (!TestNotNull(TEXT("Montage references its source clip"), SourceClip)) return false;
	Caller.Retain(*Montage, *SourceClip);
	Args->SetStringField(TEXT("asset_path"), Path);
	const double End = Montage->CalculateSequenceLength();
	Args->SetNumberField(TEXT("time"), End);
	Args->SetStringField(TEXT("section_name"), TEXT("Within"));
	Montage->GetOutermost()->SetDirtyFlag(false);
	auto Status = [&](const TCHAR* Command)
	{
		const auto R = Invoke(Command, Args);
		return R.IsValid() ? R->GetStringField(TEXT("status")) : FString();
	};
	TestEqual(TEXT("Endpoint section refused"), Status(TEXT("add_montage_section")), FString(TEXT("error")));
	Args->SetNumberField(TEXT("time"), End + 0.001);
	Args->SetStringField(TEXT("notify_class"), TEXT("/Script/Engine.AnimNotify_PlaySound"));
	TestEqual(TEXT("Late cue refused"), Status(TEXT("add_montage_notify")), FString(TEXT("error")));
	TestTrue(TEXT("Rejections preserved asset"), !Montage->GetOutermost()->IsDirty() && Montage->CompositeSections.Num() == 1 && Montage->Notifies.IsEmpty());
	Args->SetNumberField(TEXT("time"), End * 0.5);
	if (!TestEqual(TEXT("Interior section accepted"), Status(TEXT("add_montage_section")), FString(TEXT("success")))) return false;
	TestTrue(TEXT("Manual routing preserved"), Montage->CompositeSections[0].NextSectionName.IsNone());
	Args->SetStringField(TEXT("section_name"), TEXT("Default"));
	Args->SetStringField(TEXT("next_section"), TEXT("Within"));
	if (!TestEqual(TEXT("Route accepted"), Status(TEXT("set_montage_next_section")), FString(TEXT("success")))) return false;
	TestEqual(TEXT("Stored route"), Montage->CompositeSections[0].NextSectionName, FName(TEXT("Within")));
	Status(TEXT("set_montage_next_section"));
	TestTrue(TEXT("One Undo after retry"), History->Undo());
	TestTrue(TEXT("Previous terminal section restored"), Montage->CompositeSections[0].NextSectionName.IsNone());
	TestTrue(TEXT("Redo route"), History->Redo());
	TestEqual(TEXT("Redo restored destination"), Montage->CompositeSections[0].NextSectionName, FName(TEXT("Within")));
	Args->SetNumberField(TEXT("time"), End);
	if (!TestEqual(TEXT("Instant at end accepted"), Status(TEXT("add_montage_notify")), FString(TEXT("success")))) return false;
	TestTrue(TEXT("Notify linked to an animation segment"), Montage->Notifies.Num() == 1 && Montage->Notifies[0].GetSegmentIndex() != INDEX_NONE);
	TestTrue(TEXT("Undo notify"), History->Undo());
	TestTrue(TEXT("Notify removed"), Montage->Notifies.IsEmpty());
	Args->SetStringField(TEXT("notify_class"), TEXT("/Script/Engine.AnimNotifyState_TimedParticleEffect"));
	Args->SetNumberField(TEXT("time"), End - 0.05);
	TestEqual(TEXT("State duration must fit"), Status(TEXT("add_montage_notify")), FString(TEXT("error")));
	Args->SetNumberField(TEXT("time"), End * 0.25);
	if (!TestEqual(TEXT("Interior state accepted"), Status(TEXT("add_montage_notify")), FString(TEXT("success")))) return false;
	TestTrue(TEXT("State end linked"), Montage->Notifies.Num() == 1 && Montage->Notifies[0].EndLink.GetSegmentIndex() != INDEX_NONE);
	// A notify state can begin and end on real segments while crossing an empty stretch.
	auto& First = Montage->SlotAnimTracks[0].AnimTrack.AnimSegments[0];
	First.AnimEndTime = 0.2f;
	FAnimSegment Second = First;
	Second.StartPos = 0.24f;
	Montage->AddSlot(TEXT("Other")).AnimTrack.AnimSegments.Add(Second);
	const int32 BeforeGap = Montage->Notifies.Num();
	Args->SetNumberField(TEXT("time"), 0.175);
	TestEqual(TEXT("Empty interval between state endpoints refused"), Status(TEXT("add_montage_notify")), FString(TEXT("error")));
	TestEqual(TEXT("Refusal preserved cue count"), Montage->Notifies.Num(), BeforeGap);
	Montage->SlotAnimTracks.Last().AnimTrack.AnimSegments[0].StartPos = 0.2f;
	TestEqual(TEXT("Adjacent animation on different slots covers the state"), Status(TEXT("add_montage_notify")), FString(TEXT("success")));
	return true;
}
#endif
