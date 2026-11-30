// Copyright Noah Butcher. All Rights Reserved.
#pragma once

#include "Engine/GameInstance.h"
#include "UEMCPNativeWorkload.h"
#include "UEMCPGameWorldWorkload.generated.h"

UCLASS()
class UUEMCPWorkloadGameInstance : public UGameInstance
{
	GENERATED_BODY()
public:
	void InitializeWorld(UWorld& World);
};

UCLASS()
class UUEMCPActorWorldMotion : public UUEMCPGameWorldWorkload
{
	GENERATED_BODY()
public:
	virtual FString WorkloadKind() const override { return TEXT("actor_world_motion"); }
	virtual int32 WorkloadVersion() const override { return 1; }
	virtual bool Sample(const UWorld& World, const FJsonObject& Inputs, FJsonObject& Output, FString& Error) const override;
};
