// Copyright Noah Butcher. All Rights Reserved.
#pragma once

#include "CoreMinimal.h"
#include "UObject/Object.h"
#include "UEMCPNativeWorkload.generated.h"

class FJsonObject;
class UWorld;

// Implement on a native class installed in the project or an enabled editor plugin.
// Kind and version are checked against the catalog before invoking Evaluate.
UCLASS(Abstract)
class UEMCP_API UUEMCPNativeWorkload : public UObject
{
	GENERATED_BODY()
public:
	virtual FString WorkloadKind() const { return {}; }
	virtual int32 WorkloadVersion() const { return 0; }
	virtual bool Evaluate(const FJsonObject& Inputs, FJsonObject& Output, FString& Error) const { return false; }
};

// A project registers this handler with mode ticking_game_world. The runner owns the saved
// map's game world and calls Sample after BeginPlay and after the requested world ticks.
UCLASS(Abstract)
class UEMCP_API UUEMCPGameWorldWorkload : public UUEMCPNativeWorkload
{
	GENERATED_BODY()
public:
	virtual bool Sample(const UWorld& World, const FJsonObject& Inputs, FJsonObject& Output, FString& Error) const { return false; }
	virtual bool Evaluate(const FJsonObject& Inputs, FJsonObject& Output, FString& Error) const override final;
};
