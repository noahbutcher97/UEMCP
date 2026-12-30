#pragma once
#include "Engine/DataAsset.h"
#include "Kismet/BlueprintFunctionLibrary.h"
#if __has_include("StructUtils/InstancedStruct.h")
#include "StructUtils/InstancedStruct.h"
#else
#include "InstancedStruct.h"
#endif
#if __has_include("StructUtils/PropertyBag.h")
#include "StructUtils/PropertyBag.h"
#else
#include "PropertyBag.h"
#endif
#include "ChooserFixtureLibrary.generated.h"

UENUM(BlueprintType)
enum class EUEMCPFilterMode : uint8
{
	First,
	Second
};

USTRUCT()
struct FUEMCPChooserInput
{
	GENERATED_BODY()

	UPROPERTY()
	FName Key;

	UPROPERTY(EditAnywhere, Category = "Fixture")
	bool bEnabled = false;

	UPROPERTY(EditAnywhere, Category = "Fixture")
	EUEMCPFilterMode Mode = EUEMCPFilterMode::First;

	UPROPERTY(EditAnywhere, Category = "Fixture")
	float Angle = 0;
};

USTRUCT()
struct FUEMCPFixturePayload
{
	GENERATED_BODY()

	UPROPERTY(EditAnywhere, Category = "Fixture")
	int32 Count = 0;

	UPROPERTY(EditAnywhere, Category = "Fixture")
	FInstancedStruct Nested;
};

UCLASS()
class UUEMCPFixtureInstancedAsset : public UDataAsset
{
	GENERATED_BODY()
public:
	UPROPERTY(EditAnywhere, Category = "Fixture")
	FInstancedStruct Value;

	UPROPERTY(EditAnywhere, Category = "Fixture")
	TArray<FInstancedStruct> Values;

	UPROPERTY(EditAnywhere, Category = "Fixture")
	FUEMCPFixturePayload Payload;
};

// Arrays keep an empty bag in the saved package. A plain property could be left out as unchanged.
UCLASS(BlueprintType)
class UUEMCPFixtureBagAsset : public UDataAsset
{
	GENERATED_BODY()

public:
	UPROPERTY(EditAnywhere, Category = "Fixture")
	TArray<FInstancedPropertyBag> Bags;

	UPROPERTY(EditAnywhere, Category = "Fixture")
	TArray<FInstancedStruct> CameraReferences;
};

// Test-only author and independent UE evaluator for an owned editor fixture.
UCLASS()
class UChooserFixtureLibrary : public UBlueprintFunctionLibrary
{
	GENERATED_BODY()
public:
	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static bool CreateChooserFixture();

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static bool CreateFilterChooserFixture();

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static FString EvaluateFilterChooserFixture(EUEMCPFilterMode Mode, float Angle);

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static bool CreateInstancedStructFixture();

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static bool CreatePropertyBagFixture();

	// Unreal's own reading of the saved bags, as JSON. Empty when the asset cannot be read.
	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static FString ReadPropertyBagFixture();

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static bool SwapChooserFixtureResults();

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static bool SetChooserFixtureComparisons();

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static bool AddUnsupportedChooserColumn();

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static FString EvaluateChooserFixture(FName Key, bool bProvideInput = true);

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static FString EvaluateChooserFixtureTable(UObject* TableAsset, FName Key, bool bEnabled, bool bProvideInput = true);

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static UObject* CreateEmbeddedChooserFixture(UObject* ParentAsset, FName ChildName);

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static bool SetChooserFixtureTableResults(UObject* TableAsset, const TArray<UObject*>& RowTargets, UObject* FallbackTarget);

	UFUNCTION(BlueprintCallable, Category = "Fixture")
	static FString GetChooserFixturePropertyText(UObject* TableAsset, FName Field);
};
