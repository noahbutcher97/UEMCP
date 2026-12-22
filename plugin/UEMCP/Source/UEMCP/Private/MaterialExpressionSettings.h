// Copyright Noah Butcher. All Rights Reserved.
#pragma once
#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

class UMaterialExpression;

namespace UEMCP::MaterialAuthoring
{
	/** One setting of an expression kind, and the engine property behind it. */
	struct FSetting
	{
		const TCHAR* Name;
		const TCHAR* Property;
		/** Array length for colours and vectors. */
		int32 Components = 0;
		/** Dropped from the engine's enumerator names. */
		const TCHAR* EnumPrefix = TEXT("");
	};

	struct FExpressionKind
	{
		const TCHAR* Name;
		TArray<FSetting> Settings;
		UClass* Class() const;
	};

	/** Every kind the authoring tools can add and change. */
	const TArray<FExpressionKind>& ExpressionKinds();
	const FExpressionKind* FindExpressionKind(const FString& Name);
	const FExpressionKind* FindExpressionKind(const UMaterialExpression* Expression);

	/** Writes settings. Try it on a scratch expression first: it can stop part-way when it returns false. */
	bool WriteSettings(const FExpressionKind& Kind, UMaterialExpression* Expression, const FJsonObject& Settings, FString& Problem);

	/** Reads every setting of the kind. False when the expression also holds a changed property that isn't one of them. */
	bool ReadSettings(const FExpressionKind& Kind, const UMaterialExpression* Expression, FJsonObject& Out);
}
