#include "WorldTickProbe.h"
#include "Components/SceneComponent.h"
#include "Engine/World.h"

AUEMCPWorldTickMover::AUEMCPWorldTickMover()
{
	PrimaryActorTick.bCanEverTick = true;
	SetRootComponent(CreateDefaultSubobject<USceneComponent>(TEXT("Root")));
}

void AUEMCPWorldTickMover::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	++TickCount;
	AddActorWorldOffset(VelocityCmPerSecond * DeltaSeconds);
}

AUEMCPWorldTickObserver::AUEMCPWorldTickObserver()
{
	PrimaryActorTick.bCanEverTick = true;
	PrimaryActorTick.TickGroup = TG_PostUpdateWork;
}

void AUEMCPWorldTickObserver::BeginPlay()
{
	Super::BeginPlay();
	if (ObservedMover)
		UE_LOG(LogTemp, Display, TEXT("UEMCP_WORLD_OBSERVER begin map=%s target=%s initial=%s"),
			*GetWorld()->GetOutermost()->GetName(), *ObservedMover->GetName(), *ObservedMover->GetActorLocation().ToString());
}

void AUEMCPWorldTickObserver::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	++TickCount;
	TickSeconds += DeltaSeconds;
}

void AUEMCPWorldTickObserver::EndPlay(const EEndPlayReason::Type Reason)
{
	if (ObservedMover)
		UE_LOG(LogTemp, Display, TEXT("UEMCP_WORLD_OBSERVER end map=%s target=%s observer_ticks=%d mover_ticks=%d elapsed=%.9f final=%s"),
			*GetWorld()->GetOutermost()->GetName(), *ObservedMover->GetName(), TickCount, ObservedMover->TickCount,
			TickSeconds, *ObservedMover->GetActorLocation().ToString());
	Super::EndPlay(Reason);
}
