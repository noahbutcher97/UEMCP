// Copyright Noah Butcher. All Rights Reserved.
#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

class IRigVMClientHost;
struct FRigVMClient;

namespace UEMCP
{
	/** An asset's live RigVM authoring model. HostObject owns the client: the asset itself, or its editor-only data. */
	struct FRigVMTarget
	{
		FString Package;
		UObject* Asset = nullptr;
		UObject* HostObject = nullptr;
		IRigVMClientHost* Host = nullptr;
		FRigVMClient* Client = nullptr;
	};

	/** Resolves asset_path, or fills OutResponse with a typed error. */
	bool ResolveRigVMTarget(const TSharedPtr<FJsonObject>& Params, FRigVMTarget& OutTarget, TSharedPtr<FJsonObject>& OutResponse);

	/** Reads every graph with its revision. Returns null after filling OutResponse with a typed error. */
	TSharedPtr<FJsonObject> ReadRigVMModel(const FRigVMTarget& Target, int32 MaxPins, TSharedPtr<FJsonObject>& OutResponse);

	inline constexpr int32 MaxRigVMPins = 4096;
}
