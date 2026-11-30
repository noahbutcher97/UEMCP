// Copyright Noah Butcher. All Rights Reserved.
#pragma once
#include "Containers/UnrealString.h"
#include "Templates/Function.h"

namespace UEMCP
{
	class FMCPCommandRegistry;
	void RegisterOwnedPieHandlers(FMCPCommandRegistry& Registry);
	void ShutdownOwnedPieHandlers();
	bool IsCurrentPieEpoch(const FString& Expected);
#if WITH_DEV_AUTOMATION_TESTS
	void WithOwnedPieHistoryHeadroomForTest(int32 AdditionalSlots, TFunctionRef<void()> Run);
#endif
}
