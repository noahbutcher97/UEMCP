// Copyright Noah Butcher. All Rights Reserved.
#include "GraphTraversalHandlers.h"
#include "MCPCommandRegistry.h"
#include "MCPResponseBuilder.h"
#include "Misc/PackageName.h"
#include "Misc/SecureHash.h"
#include "RigVMModelAccess.h"
#include "RigVMModel/Nodes/RigVMTemplateNode.h"
#include "RigVMModel/RigVMClient.h"
#include "RigVMModel/RigVMGraph.h"
#include "RigVMModel/RigVMLink.h"
#include "RigVMModel/RigVMNode.h"
#include "RigVMModel/RigVMPin.h"
#if WITH_EDITORONLY_DATA && __has_include("RigVMRuntimeAsset.h")
#include "RigVMRuntimeAsset.h"
#endif
#include "SavedInspectionSource.h"

namespace UEMCP
{
	namespace
	{
		void ModelUnavailable(TSharedPtr<FJsonObject>& OutResponse)
		{
			BuildErrorResponse(OutResponse, TEXT("No live authoring model is available for this RigVM asset. Use read_package_inspection with kind rigvm to inspect supported saved data."), TEXT("RIGVM_EDITOR_MODEL_UNAVAILABLE"));
		}

		// Covers everything the read returns, so an edit can refuse a model that changed since the caller looked.
		// Nodes and links are sorted first: undoing a removal puts the same node back at a different index.
		FString RigVMRevision(const TArray<TSharedPtr<FJsonValue>>& Graphs)
		{
			FString Text;
			for (const TSharedPtr<FJsonValue>& Graph : Graphs)
			{
				Text += Graph->AsObject()->GetStringField(TEXT("path")) + TEXT("\n");
				for (const TCHAR* Field : { TEXT("nodes"), TEXT("links") })
				{
					TArray<FString> Entries;
					for (const TSharedPtr<FJsonValue>& Entry : Graph->AsObject()->GetArrayField(Field)) Entries.Add(SerializeResponse(Entry->AsObject()));
					Entries.Sort([](const FString& A, const FString& B) { return A.Compare(B, ESearchCase::CaseSensitive) < 0; });
					Text += FString::Join(Entries, TEXT("\n")) + TEXT("\n");
				}
			}
			const FTCHARToUTF8 Bytes(*Text);
			FSHAHash Hash;
			FSHA1::HashBuffer(Bytes.Get(), Bytes.Length(), Hash.Hash);
			return Hash.ToString();
		}
	}

	bool ResolveRigVMTarget(const TSharedPtr<FJsonObject>& Params, FRigVMTarget& Out, TSharedPtr<FJsonObject>& OutResponse)
	{
		FString& Package = Out.Package;
		if (!Params || !Params->TryGetStringField(TEXT("asset_path"), Package) || !Package.StartsWith(TEXT("/Game/"), ESearchCase::CaseSensitive) ||
			!FPackageName::IsValidLongPackageName(Package) || Package.Len() > 512)
		{
			BuildErrorResponse(OutResponse, TEXT("Supply a /Game package path to a RigVM model asset"), TEXT("INVALID_ASSET_PATH"));
			return false;
		}
		const FString ObjectPath = Package + TEXT(".") + FPackageName::GetLongPackageAssetName(Package);
		Out.Asset = LoadObject<UObject>(nullptr, *ObjectPath, nullptr, LOAD_NoWarn);
		Out.HostObject = Out.Asset;
		Out.Host = Cast<IRigVMClientHost>(Out.Asset);
		bool bRigAsset = Out.Host != nullptr;
#if WITH_EDITORONLY_DATA && __has_include("RigVMRuntimeAsset.h")
		if (!Out.Host)
		{
			if (IRigVMRuntimeAssetInterface* RuntimeAsset = Cast<IRigVMRuntimeAssetInterface>(Out.Asset))
			{
				bRigAsset = true;
				UObject* EditorData = RuntimeAsset->GetEditorOnlyData();
				if (EditorData && EditorData->IsIn(Out.Asset))
				{
					Out.HostObject = EditorData;
					Out.Host = Cast<IRigVMClientHost>(EditorData);
				}
			}
		}
#endif
		if (!bRigAsset || !Out.Asset->GetPathName().Equals(ObjectPath, ESearchCase::CaseSensitive))
		{
			BuildErrorResponse(OutResponse, TEXT("Expected an existing RigVM model asset at the exact path"), TEXT("NOT_RIGVM_ASSET"));
			return false;
		}
		Out.Client = Out.Host ? Out.Host->GetRigVMClient() : nullptr;
		if (!Out.Client) { ModelUnavailable(OutResponse); return false; }
		return true;
	}

	TSharedPtr<FJsonObject> ReadRigVMModel(const FRigVMTarget& Target, int32 MaxPins, TSharedPtr<FJsonObject>& OutResponse)
	{
		auto TooLarge = [&OutResponse]()
		{
			BuildErrorResponse(OutResponse, TEXT("Rig exceeds the requested pin limit or the bounded graph, node, link or text budget"), TEXT("RIGVM_INSPECTION_LIMIT"));
		};
		int32 PinCount = 0, NodeCount = 0, LinkCount = 0;
		int64 TextUnits = 0;
		TSharedRef<FJsonObject> Result = MakeShared<FJsonObject>();
		TArray<TSharedPtr<FJsonValue>> Graphs, Issues;
		const TArray<URigVMGraph*> AllModels = Target.Client->GetAllModels(true, true);
		if (AllModels.IsEmpty()) { ModelUnavailable(OutResponse); return nullptr; }
		if (AllModels.Num() > 128) { TooLarge(); return nullptr; }
		for (URigVMGraph* Graph : AllModels)
		{
			if (!Graph) { Issues.Add(MakeShared<FJsonValueString>(TEXT("Missing model"))); continue; }
			NodeCount += Graph->GetNodes().Num();
			LinkCount += Graph->GetLinks().Num();
			if (NodeCount > 1024 || LinkCount > 4096) { TooLarge(); return nullptr; }
			TSharedRef<FJsonObject> Model = MakeShared<FJsonObject>();
			Model->SetStringField(TEXT("path"), Graph->GetNodePath());
			TArray<TSharedPtr<FJsonValue>> Nodes, Links;
			for (const URigVMNode* Node : Graph->GetNodes())
			{
				if (!Node) { Issues.Add(MakeShared<FJsonValueString>(Graph->GetNodePath() + TEXT(": missing node"))); continue; }
				TSharedRef<FJsonObject> Entry = MakeShared<FJsonObject>();
				Entry->SetStringField(TEXT("name"), Node->GetName());
				Entry->SetStringField(TEXT("class"), Node->GetClass()->GetPathName());
				// Units and templates share a class, so the class alone can't tell an add from a subtract.
				if (const URigVMTemplateNode* Typed = Cast<URigVMTemplateNode>(Node))
				{
					const UScriptStruct* Struct = Typed->GetScriptStruct();
					const FString StructPath = Struct ? Struct->GetPathName() : FString(), Notation = Typed->GetNotation().ToString();
					TextUnits += static_cast<int64>(StructPath.Len()) + Notation.Len();
					if (Struct)
					{
						Entry->SetStringField(TEXT("struct"), StructPath);
						Entry->SetStringField(TEXT("method"), Typed->GetMethodName().ToString());
					}
					if (!Notation.IsEmpty() && Notation != TEXT("None")) Entry->SetStringField(TEXT("template"), Notation);
				}
				const FVector2D Position = Node->GetPosition();
				Entry->SetArrayField(TEXT("position"), { MakeShared<FJsonValueNumber>(Position.X), MakeShared<FJsonValueNumber>(Position.Y) });
				TArray<TSharedPtr<FJsonValue>> Pins;
				TArray<URigVMPin*> Pending;
				if (Node->GetPins().Num() > MaxPins - PinCount) { TooLarge(); return nullptr; }
				Pending.Append(Node->GetPins());
				for (int32 I = 0; I < Pending.Num(); ++I)
				{
					const URigVMPin* Pin = Pending[I];
					if (!Pin) { Issues.Add(MakeShared<FJsonValueString>(Node->GetNodePath(true) + TEXT(": missing pin"))); continue; }
					if (Pending.Num() + Pin->GetSubPins().Num() > MaxPins - PinCount) { TooLarge(); return nullptr; }
					Pending.Append(Pin->GetSubPins());
					const FString PinPath = Pin->GetPinPath(), Type = Pin->GetCPPType(), Default = Pin->GetDefaultValue();
					TextUnits += static_cast<int64>(PinPath.Len()) + Type.Len() + Default.Len();
					if (TextUnits > 256 * 1024) { TooLarge(); return nullptr; }
					TSharedRef<FJsonObject> Value = MakeShared<FJsonObject>();
					Value->SetStringField(TEXT("path"), PinPath);
					Value->SetStringField(TEXT("type"), Type);
					Value->SetStringField(TEXT("direction"), StaticEnum<ERigVMPinDirection>()->GetNameStringByValue(static_cast<int64>(Pin->GetDirection())));
					Value->SetStringField(TEXT("default"), Default);
					Pins.Add(MakeShared<FJsonValueObject>(Value));
				}
				PinCount += Pending.Num();
				if (Node->HasOrphanedPins()) Issues.Add(MakeShared<FJsonValueString>(Node->GetNodePath(true) + TEXT(": orphaned pins omitted")));
				Entry->SetArrayField(TEXT("pins"), Pins);
				Nodes.Add(MakeShared<FJsonValueObject>(Entry));
			}
			for (const URigVMLink* Link : Graph->GetLinks())
			{
				if (!Link || !Link->GetSourcePin() || !Link->GetTargetPin())
				{
					Issues.Add(MakeShared<FJsonValueString>(Graph->GetNodePath() + TEXT(": unresolved link")));
					continue;
				}
				TSharedRef<FJsonObject> Edge = MakeShared<FJsonObject>();
				const FString SourcePath = Link->GetSourcePin()->GetPinPath(), TargetPath = Link->GetTargetPin()->GetPinPath();
				TextUnits += static_cast<int64>(SourcePath.Len()) + TargetPath.Len();
				if (TextUnits > 256 * 1024) { TooLarge(); return nullptr; }
				Edge->SetStringField(TEXT("source"), SourcePath);
				Edge->SetStringField(TEXT("target"), TargetPath);
				Links.Add(MakeShared<FJsonValueObject>(Edge));
			}
			Model->SetArrayField(TEXT("nodes"), Nodes);
			Model->SetArrayField(TEXT("links"), Links);
			Graphs.Add(MakeShared<FJsonValueObject>(Model));
		}
		Result->SetStringField(TEXT("asset_path"), Target.Package);
		Result->SetNumberField(TEXT("schema_version"), 1);
		Result->SetBoolField(TEXT("complete"), Issues.IsEmpty());
		Result->SetArrayField(TEXT("issues"), Issues);
		Result->SetArrayField(TEXT("graphs"), Graphs);
		Result->SetStringField(TEXT("revision"), RigVMRevision(Graphs));
		return Result;
	}

	namespace
	{
		void InspectRigVMGraph(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			FRigVMTarget Target;
			if (!ResolveRigVMTarget(Params, Target, OutResponse)) return;
			int32 MaxPins = MaxRigVMPins;
			if (Params->HasField(TEXT("max_pins")) && (!Params->TryGetNumberField(TEXT("max_pins"), MaxPins) || MaxPins < 1 || MaxPins > MaxRigVMPins))
			{
				BuildErrorResponse(OutResponse, TEXT("max_pins must be in [1,4096]"), TEXT("INVALID_ARGUMENT"));
				return;
			}
			const TSharedPtr<FJsonObject> Result = ReadRigVMModel(Target, MaxPins, OutResponse);
			if (!Result) return;
			AddInspectionSource(*Result, *Target.Asset, Params);
			BuildSuccessResponse(OutResponse, Result);
		}
	}

	void RegisterRigVMHandlers(FMCPCommandRegistry& Registry)
	{
		Registry.Register(TEXT("get_rigvm_graph"), &InspectRigVMGraph);
	}
}
