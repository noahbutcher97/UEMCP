#pragma once

#include "GameFramework/Actor.h"
#include "WorldTickProbe.generated.h"

UCLASS()
class UEMCPFIXTURE_API AUEMCPWorldTickMover : public AActor
{
	GENERATED_BODY()
public:
	AUEMCPWorldTickMover();
	virtual void Tick(float DeltaSeconds) override;

	UPROPERTY(EditAnywhere, Category="Probe")
	FVector VelocityCmPerSecond = FVector(60, 0, 0);

	int32 TickCount = 0;
};

UCLASS()
class UEMCPFIXTURE_API AUEMCPWorldTickObserver : public AActor
{
	GENERATED_BODY()
public:
	AUEMCPWorldTickObserver();
	virtual void BeginPlay() override;
	virtual void Tick(float DeltaSeconds) override;
	virtual void EndPlay(const EEndPlayReason::Type Reason) override;

	UPROPERTY(EditAnywhere, Category="Probe")
	TObjectPtr<AUEMCPWorldTickMover> ObservedMover;
private:
	double TickSeconds = 0;
	int32 TickCount = 0;
};
