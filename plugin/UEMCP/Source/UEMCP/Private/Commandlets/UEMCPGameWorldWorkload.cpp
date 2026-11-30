// Copyright Noah Butcher. All Rights Reserved.
#include "UEMCPGameWorldWorkload.h"
#include "Dom/JsonObject.h"
#include "Engine/Engine.h"
#include "Engine/Level.h"
#include "Engine/EngineBaseTypes.h"
#include "Engine/World.h"
#include "EngineUtils.h"
#include "GameFramework/Actor.h"
#include "Misc/PackageName.h"
#include "Misc/ScopeExit.h"
#include "UObject/StrongObjectPtr.h"

void UUEMCPWorkloadGameInstance::InitializeWorld(UWorld& World)
{
	WorldContext = &GEngine->CreateNewWorldContext(EWorldType::Game);
	WorldContext->SetCurrentWorld(&World);
	WorldContext->OwningGameInstance = this;
	World.SetGameInstance(this);
	Init();
}

bool UUEMCPGameWorldWorkload::Evaluate(const FJsonObject& Inputs, FJsonObject& Output, FString& Error) const
{
	FString Map;
	double StepCount = -1;
	if (!IsRunningCommandlet() || !GEngine || !Inputs.TryGetStringField(TEXT("map"), Map) ||
		!Map.StartsWith(TEXT("/Game/")) || !FPackageName::IsValidLongPackageName(Map) ||
		!Inputs.TryGetNumberField(TEXT("steps"), StepCount) || !(StepCount >= 0 && StepCount <= 3600) ||
		static_cast<int32>(StepCount) != StepCount)
	{
		Error = TEXT("Expected a saved /Game map and 0–3600 fixed game-world steps.");
		return false;
	}
	const FName PackageName(*Map);
	if (FindPackage(nullptr, *Map) || UWorld::WorldTypePreLoadMap.Contains(PackageName))
	{
		Error = TEXT("The commandlet requires a fresh map package; the requested world is already loaded or loading.");
		return false;
	}
	UWorld::WorldTypePreLoadMap.Add(PackageName, EWorldType::Game);
	UPackage* Package = LoadPackage(nullptr, *Map, LOAD_None);
	UWorld::WorldTypePreLoadMap.Remove(PackageName);
	UWorld* World = Package ? UWorld::FindWorldInPackage(Package) : nullptr;
	if (!World || !World->GetOutermost()->GetName().Equals(Map, ESearchCase::CaseSensitive) ||
		World->WorldType != EWorldType::Game || World->IsInitialized() || !World->PersistentLevel ||
		World->GetWorldPartition() || World->PersistentLevel->IsUsingExternalActors() || World->GetStreamingLevels().Num())
	{
		Error = TEXT("Expected a non-partitioned game map with one persistent level and locally saved actors.");
		return false;
	}

	TStrongObjectPtr<UWorld> HeldWorld(World);
	TStrongObjectPtr<UUEMCPWorkloadGameInstance> Instance(NewObject<UUEMCPWorkloadGameInstance>(GEngine));
	UWorld* PreviousWorld = GWorld;
	GWorld = World;
	Instance->InitializeWorld(*World);
	World->InitWorld();
	ON_SCOPE_EXIT
	{
		if (World->AreActorsInitialized())
		{
			// Match game-world travel teardown, including each actor's EndPlay.
			for (FActorIterator Actor(World); Actor; ++Actor)
			{
				Actor->RouteEndPlay(EEndPlayReason::LevelTransition);
			}
		}
		Instance->Shutdown();
		GEngine->ShutdownWorldNetDriver(World);
		World->DestroyWorld(false);
		GEngine->DestroyWorldContext(World);
		GWorld = PreviousWorld;
	};

	const FURL URL(nullptr, *Map, TRAVEL_Absolute);
	if (!World->SetGameMode(URL))
	{
		Error = TEXT("The map could not start a local game mode.");
		return false;
	}
	World->InitializeActorsForPlay(URL);
	World->BeginPlay();
	if (!World->HasBegunPlay())
	{
		Error = TEXT("The game mode did not start play in the saved world.");
		return false;
	}
	const auto Initial = MakeShared<FJsonObject>();
	const auto Final = MakeShared<FJsonObject>();
	if (!Sample(*World, Inputs, *Initial, Error)) return false;
	constexpr float StepSeconds = 1.0f / 60.0f;
	const int32 Steps = static_cast<int32>(StepCount);
	const double Start = World->GetTimeSeconds();
	for (int32 Step = 0; Step < Steps; ++Step)
	{
		// The engine's tick scheduler uses the frame counter to visit each tick function once.
		++GFrameCounter;
		World->Tick(LEVELTICK_All, StepSeconds);
	}
	if (!Sample(*World, Inputs, *Final, Error)) return false;
	Output.SetStringField(TEXT("mode"), TEXT("ticking_game_world"));
	Output.SetStringField(TEXT("map"), Map);
	Output.SetNumberField(TEXT("steps"), Steps);
	Output.SetNumberField(TEXT("step_seconds"), StepSeconds);
	Output.SetNumberField(TEXT("elapsed_world_seconds"), World->GetTimeSeconds() - Start);
	Output.SetObjectField(TEXT("initial"), Initial);
	Output.SetObjectField(TEXT("final"), Final);
	return true;
}

bool UUEMCPActorWorldMotion::Sample(const UWorld& World, const FJsonObject& Inputs, FJsonObject& Output, FString& Error) const
{
	FString Name;
	Inputs.TryGetStringField(TEXT("actor"), Name);
	for (const AActor* Actor : World.PersistentLevel->Actors)
	{
		if (!IsValid(Actor) || !Actor->GetName().Equals(Name, ESearchCase::CaseSensitive)) continue;
		if (!Actor->HasActorBegunPlay() || !Actor->GetRootComponent())
		{
			Error = TEXT("The named actor needs a root component and must have begun play.");
			return false;
		}
		const FVector Location = Actor->GetActorLocation();
		if (Location.ContainsNaN())
		{
			Error = TEXT("The actor's location is not finite.");
			return false;
		}
		const auto Position = MakeShared<FJsonObject>();
		Position->SetNumberField(TEXT("x"), Location.X);
		Position->SetNumberField(TEXT("y"), Location.Y);
		Position->SetNumberField(TEXT("z"), Location.Z);
		Output.SetStringField(TEXT("actor"), Name);
		Output.SetBoolField(TEXT("begun_play"), true);
		Output.SetObjectField(TEXT("position_cm"), Position);
		return true;
	}
	Error = TEXT("No actor with that exact object name exists in the persistent level.");
	return false;
}
