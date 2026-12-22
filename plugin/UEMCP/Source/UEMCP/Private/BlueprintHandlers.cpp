// Copyright Noah Butcher. All Rights Reserved.
#include "BlueprintHandlers.h"
#include "Misc/DefaultValueHelper.h"
#include "Internationalization/Regex.h"
#include "Misc/Parse.h"
#include "CachePoseAuthoring.h"
#include "Animation/AnimBlueprint.h"
#include "AnimationStateGraph.h"

#include "BlueprintHandlerHelpers.h"
#include "AnimGraphNode_Base.h"
#include "AnimationGraphSchema.h"
#include "K2Node_Knot.h"
#include "K2Node_FormatText.h"
#include "K2Node_EaseFunction.h"
#include "Kismet/KismetMathLibrary.h"
#include "K2Node_ConstructObjectFromClass.h"
#include "K2Node_GetClassDefaults.h"
#include "ScopedTransaction.h"
#include "BlueprintLookupHelper.h"
#include "CompileDiagnosticHandler.h"
#include "HandlerCommon.h"
#include "LoadAssetPIESafe.h"
#include "MCPCommandRegistry.h"
#include "MCPResponseBuilder.h"
#include "PropertyHandlerRegistry.h"
#include "TransformParser.h"

#include "AssetRegistry/AssetRegistryModule.h"
#include "Components/PrimitiveComponent.h"
#include "Components/StaticMeshComponent.h"
#include "EdGraph/EdGraph.h"
#include "EdGraph/EdGraphNode.h"
#include "EdGraph/EdGraphPin.h"
#include "EdGraphSchema_K2.h"
#include "EditorAssetLibrary.h"
#include "Engine/Blueprint.h"
#include "Engine/BlueprintGeneratedClass.h"
#include "Engine/SCS_Node.h"
#include "Engine/SimpleConstructionScript.h"
#include "Engine/StaticMesh.h"
#include "Factories/BlueprintFactory.h"
#include "GameFramework/Actor.h"
#include "GameFramework/Pawn.h"
#include "K2Node_CallFunction.h"
#include "K2Node_CallParentFunction.h"
#include "K2Node_DynamicCast.h"
#include "K2Node_Event.h"
#include "K2Node_ExecutionSequence.h"
#include "K2Node_FunctionEntry.h"
#include "K2Node_FunctionResult.h"
#include "K2Node_IfThenElse.h"
#include "K2Node_Self.h"
#include "K2Node_VariableGet.h"
#include "K2Node_VariableSet.h"
#include "Kismet/KismetSystemLibrary.h"
#include "Kismet2/BlueprintEditorUtils.h"
#include "Kismet2/KismetEditorUtilities.h"
#include "Materials/MaterialInterface.h"
#include "Misc/PackageName.h"
#include "UObject/Package.h"
#include "UObject/UnrealType.h"

namespace UEMCP
{
	namespace
	{
		// ── Path / lookup helpers ───────────────────────────────────────────────
		//
		// blueprint_name accepts either a bare asset name (legacy convention; kept
		// for back-compat with Epic-template-derived projects) or a fully-qualified
		// /Game/... path. Resolution is delegated to UEMCP::ResolveBlueprintAssetPath
		// which adds an AssetRegistry fallback for projects whose Blueprint content
		// tree doesn't sit under /Game/Blueprints/ (D109).

		/**
		 * Resolve blueprint_name → UBlueprint*, encoding the standard error envelope
		 * for missing/empty params and not-found / ambiguous cases. Returns nullptr
		 * on failure; caller should `return` immediately when nullptr is returned.
		 *
		 * Centralizes the most-frequent failure paths (~80% of BP-write handlers).
		 * Error codes are surfaced as-is from the resolver: BLUEPRINT_NOT_FOUND or
		 * BLUEPRINT_AMBIGUOUS. Callers that need branching can switch on the code.
		 */
		UBlueprint* ResolveBlueprint(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse, FString* OutName = nullptr)
		{
			if (!Params.IsValid())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'blueprint_name' parameter"), TEXT("MISSING_PARAMS"));
				return nullptr;
			}
			FString Name;
			if (!Params->TryGetStringField(TEXT("blueprint_name"), Name) || Name.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'blueprint_name' parameter"), TEXT("MISSING_PARAMS"));
				return nullptr;
			}
			FString PackagePath, ResolveError, ResolveErrorCode;
			if (!ResolveBlueprintAssetPath(Name, PackagePath, ResolveError, ResolveErrorCode))
			{
				BuildErrorResponse(OutResponse, ResolveError, ResolveErrorCode);
				return nullptr;
			}
			UBlueprint* BP = LoadObject<UBlueprint>(nullptr, *PackagePath);
			if (!BP)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Failed to load Blueprint: %s"), *PackagePath),
					TEXT("BLUEPRINT_LOAD_FAILED"));
				return nullptr;
			}
			if (OutName) *OutName = Name;
			return BP;
		}

		/** Find an SCS_Node by component variable name. nullptr on miss. */
		USCS_Node* FindSCSNode(UBlueprint* Blueprint, const FString& ComponentName)
		{
			if (!Blueprint || !Blueprint->SimpleConstructionScript) return nullptr;
			for (USCS_Node* Node : Blueprint->SimpleConstructionScript->GetAllNodes())
			{
				if (Node && Node->GetVariableName().ToString() == ComponentName)
				{
					return Node;
				}
			}
			return nullptr;
		}

		// TryReadVector3 / TryReadRotator removed (W-E adoption — use UEMCP::ParseVector3 /
		// ParseRotator from TransformParser.h instead). Output formatters and 2D readers stay
		// local since TransformParser does input parsing only.

		/** Read [x, y] array from params; falls back to (0,0) if absent. */
		FVector2D ReadVector2DOrZero(const TSharedPtr<FJsonObject>& Params, const TCHAR* Field)
		{
			const TArray<TSharedPtr<FJsonValue>>* Arr = nullptr;
			if (!Params->TryGetArrayField(Field, Arr) || Arr == nullptr || Arr->Num() < 2)
			{
				return FVector2D::ZeroVector;
			}
			return FVector2D((*Arr)[0]->AsNumber(), (*Arr)[1]->AsNumber());
		}

		// ── Generic UProperty setter (delegates to PropertyHandlerRegistry — W-E adoption) ─
		//
		// Resolves the property by name, then dispatches by FProperty class via
		// FPropertyHandlerRegistry::Handle. Registry covers Int/Float/Double/Bool/Str/Name
		// scalars + Byte/Enum (oracle-parity name resolution). Same shape used by
		// SetActorPropertyValue; both call sites converged on the registry.

		bool SetUProperty(UObject* Object, const FString& PropertyName,
			const TSharedPtr<FJsonValue>& Value, FString& OutErrorMessage)
		{
			if (!Object)
			{
				OutErrorMessage = TEXT("Invalid object");
				return false;
			}
			FProperty* Property = Object->GetClass()->FindPropertyByName(*PropertyName);
			if (!Property)
			{
				OutErrorMessage = FString::Printf(TEXT("Property not found: %s"), *PropertyName);
				return false;
			}
			if (!UEMCP::FPropertyHandlerRegistry::Get().Handle(Object, Property, Value, OutErrorMessage))
			{
				if (OutErrorMessage.IsEmpty())
				{
					OutErrorMessage = FString::Printf(TEXT("Unsupported property type for '%s'"), *PropertyName);
				}
				return false;
			}
			return true;
		}

		// ── Graph helpers ────────────────────────────────────────────────────────
		//
		// Mirror the shared graph-helper behavior for ConnectGraphNodes and
		// FindPin. These local helpers avoid a dependency on
		// another plugin while preserving the established behavior modulo style.

		UClass* ResolveBlueprintTargetClassByName(const FString& Identifier);

		UEdGraph* FindGraphByName(UBlueprint* Blueprint, const FString& GraphName)
		{
			if (!Blueprint) return nullptr;
			auto MatchGraph = [&GraphName](UEdGraph* Graph) -> bool
			{
				return Graph && Graph->GetName().Equals(GraphName, ESearchCase::IgnoreCase);
			};
			for (UEdGraph* Graph : Blueprint->UbergraphPages)
			{
				if (MatchGraph(Graph)) return Graph;
			}
			for (UEdGraph* Graph : Blueprint->FunctionGraphs)
			{
				if (MatchGraph(Graph)) return Graph;
			}
			for (UEdGraph* Graph : Blueprint->MacroGraphs)
			{
				if (MatchGraph(Graph)) return Graph;
			}
			for (UEdGraph* Graph : Blueprint->DelegateSignatureGraphs)
			{
				if (MatchGraph(Graph)) return Graph;
			}
			return nullptr;
		}

		UEdGraph* FindFunctionGraphByName(UBlueprint* Blueprint, const FString& GraphName)
		{
			if (!Blueprint) return nullptr;
			for (UEdGraph* Graph : Blueprint->FunctionGraphs)
			{
				if (Graph && Graph->GetName().Equals(GraphName, ESearchCase::IgnoreCase))
				{
					return Graph;
				}
			}
			return nullptr;
		}

		enum class EGraphTarget { Name, Read, WirePreview, Wire };

		UEdGraph* ResolveTargetGraph(UBlueprint* Blueprint, const TSharedPtr<FJsonObject>& Params,
			TSharedPtr<FJsonObject>& OutResponse, EGraphTarget Target = EGraphTarget::Name)
		{
			auto CheckWireAccess = [&](UEdGraph* Graph) -> UEdGraph*
			{
				if (Graph && Target == EGraphTarget::Wire &&
					(FBlueprintEditorUtils::IsGraphReadOnly(Graph) || !IsWritableAnimPackage(Blueprint->GetOutermost())))
				{
					BuildErrorResponse(OutResponse, TEXT("Graph or Blueprint package is read-only"), TEXT("READ_ONLY_GRAPH"));
					return nullptr;
				}
				return Graph;
			};
			FString GraphName;
			if (Target != EGraphTarget::Name && Params.IsValid() && Params->HasField(TEXT("graph_guid")))
			{
				FString Text;
				FGuid Id;
				if (!Params->TryGetStringField(TEXT("graph_guid"), Text) || !FGuid::Parse(Text, Id) || !Id.IsValid())
				{
					BuildErrorResponse(OutResponse, TEXT("Expected a valid graph GUID"), TEXT("INVALID_GRAPH_ID"));
					return nullptr;
				}
				TArray<UEdGraph*> Graphs;
				Blueprint->GetAllGraphs(Graphs);
				UEdGraph* Match = nullptr;
				for (UEdGraph* Graph : Graphs)
				{
					if (!Graph || Graph->GraphGuid != Id) continue;
					if (Match && Match != Graph)
					{
						BuildErrorResponse(OutResponse, TEXT("Multiple graphs have the supplied GUID"), TEXT("GRAPH_AMBIGUOUS"));
						return nullptr;
					}
					Match = Graph;
				}
				if (UEdGraph* Graph = Match)
				{
					if (Params->TryGetStringField(TEXT("graph_name"), GraphName) && !GraphName.IsEmpty() && !GraphName.Equals(Graph->GetName(), ESearchCase::IgnoreCase))
					{
						BuildErrorResponse(OutResponse, TEXT("Graph name and GUID identify different graphs"), TEXT("GRAPH_IDENTITY_MISMATCH"));
						return nullptr;
					}
					if (Target == EGraphTarget::Read) return Graph;
					const auto* Schema = Graph->GetSchema();
					const bool bPlainK2 = Schema && Schema->GetClass() == UEdGraphSchema_K2::StaticClass();
					const bool bPawnEvent = bPlainK2 && Blueprint->ParentClass && Blueprint->ParentClass->IsChildOf(APawn::StaticClass()) &&
						Blueprint->BlueprintType == BPTYPE_Normal && Graph->GetOuter() == Blueprint && Blueprint->UbergraphPages.Contains(Graph);
					const bool bAnimGraph = Cast<UAnimBlueprint>(Blueprint) && Schema &&
						((Graph->GetFName() == TEXT("AnimGraph") && Graph->GetOuter() == Blueprint && Schema->IsA<UAnimationGraphSchema>()) ||
						Graph->IsA<UAnimationStateGraph>() || bPlainK2);
					if (!bPawnEvent && !bAnimGraph)
					{
						BuildErrorResponse(OutResponse, TEXT("GUID wiring requires an owned Pawn Event Graph or a supported AnimBP graph"), TEXT("UNSUPPORTED_GRAPH"));
						return nullptr;
					}
					return CheckWireAccess(Graph);
				}
				BuildErrorResponse(OutResponse, TEXT("Graph GUID is stale or belongs to another Blueprint"), TEXT("GRAPH_NOT_FOUND"));
				return nullptr;
			}
			if (!Params.IsValid() || !Params->TryGetStringField(TEXT("graph_name"), GraphName) || GraphName.IsEmpty()
				|| GraphName.Equals(TEXT("EventGraph"), ESearchCase::IgnoreCase))
			{
				UEdGraph* EventGraph = FBlueprintEditorUtils::FindEventGraph(Blueprint);
				if (!EventGraph)
				{
					BuildErrorResponse(OutResponse, TEXT("Failed to get event graph"), TEXT("NO_GRAPH"));
				}
				return CheckWireAccess(EventGraph);
			}

			UEdGraph* Graph = FindGraphByName(Blueprint, GraphName);
			if (!Graph)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Blueprint graph not found: %s"), *GraphName),
					TEXT("GRAPH_NOT_FOUND"));
			}
			return CheckWireAccess(Graph);
		}

		TArray<TSharedPtr<FJsonValue>> PinsToJson(const UEdGraphNode* Node)
		{
			TArray<TSharedPtr<FJsonValue>> Pins;
			if (!Node) return Pins;
			for (const UEdGraphPin* Pin : Node->Pins)
			{
				Pins.Add(MakeShared<FJsonValueObject>(PinToJson(Pin)));
			}
			return Pins;
		}

		TSharedPtr<FJsonObject> NodeResultToJson(const UEdGraphNode* Node, const UEdGraph* Graph)
		{
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			if (!Node) return Result;
			Result->SetStringField(TEXT("node_id"), Node->NodeGuid.ToString());
			Result->SetStringField(TEXT("node_class"), Node->GetClass()->GetName());
			if (Graph)
			{
				Result->SetStringField(TEXT("graph_name"), Graph->GetName());
			}
			Result->SetArrayField(TEXT("pins"), PinsToJson(Node));
			return Result;
		}

		TSharedPtr<FJsonObject> NodeResultToJsonWithRole(const FString& Role, const UEdGraphNode* Node, const UEdGraph* Graph)
		{
			TSharedPtr<FJsonObject> Result = NodeResultToJson(Node, Graph);
			Result->SetStringField(TEXT("role"), Role);
			return Result;
		}

		TSharedPtr<FJsonObject> PinToJsonWithRole(const FString& Role, const UEdGraphPin* Pin)
		{
			TSharedPtr<FJsonObject> Result = PinToJson(Pin);
			Result->SetStringField(TEXT("role"), Role);
			return Result;
		}

		TSharedPtr<FJsonObject> LinkToJson(const FString& Role, const UEdGraphNode* SourceNode, const UEdGraphPin* SourcePin,
			const UEdGraphNode* TargetNode, const UEdGraphPin* TargetPin)
		{
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("role"), Role);
			if (SourceNode)
			{
				Result->SetStringField(TEXT("source_node_id"), SourceNode->NodeGuid.ToString());
			}
			if (TargetNode)
			{
				Result->SetStringField(TEXT("target_node_id"), TargetNode->NodeGuid.ToString());
			}
			if (SourcePin)
			{
				Result->SetObjectField(TEXT("source_pin"), PinToJson(SourcePin));
			}
			if (TargetPin)
			{
				Result->SetObjectField(TEXT("target_pin"), PinToJson(TargetPin));
			}
			return Result;
		}

		FString PinLinkIdentity(const UEdGraphPin* Pin)
		{
			if (!Pin) return FString();
			const UEdGraphNode* Node = Pin->GetOwningNode();
			return FString::Printf(TEXT("%s:%s"),
				Node ? *Node->NodeGuid.ToString() : TEXT("NO_NODE"),
				*Pin->PinId.ToString());
		}

		FString UndirectedPinLinkKey(const UEdGraphPin* A, const UEdGraphPin* B)
		{
			const FString AKey = PinLinkIdentity(A);
			const FString BKey = PinLinkIdentity(B);
			return AKey.Compare(BKey, ESearchCase::CaseSensitive) <= 0
				? FString::Printf(TEXT("%s|%s"), *AKey, *BKey)
				: FString::Printf(TEXT("%s|%s"), *BKey, *AKey);
		}

		TSharedPtr<FJsonObject> BlueprintPinLinkToJson(const UEdGraphPin* Pin, const UEdGraphPin* LinkedPin)
		{
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			const UEdGraphNode* Node = Pin ? Pin->GetOwningNode() : nullptr;
			const UEdGraphNode* LinkedNode = LinkedPin ? LinkedPin->GetOwningNode() : nullptr;

			if (Node)
			{
				Result->SetStringField(TEXT("node_id"), Node->NodeGuid.ToString());
			}
			if (Pin)
			{
				Result->SetStringField(TEXT("pin"), Pin->PinName.ToString());
				Result->SetStringField(TEXT("direction"), PinDirectionToString(Pin->Direction));
				Result->SetObjectField(TEXT("pin_info"), PinToJson(Pin));
			}
			if (LinkedNode)
			{
				Result->SetStringField(TEXT("linked_node_id"), LinkedNode->NodeGuid.ToString());
			}
			if (LinkedPin)
			{
				Result->SetStringField(TEXT("linked_pin"), LinkedPin->PinName.ToString());
				Result->SetStringField(TEXT("linked_direction"), PinDirectionToString(LinkedPin->Direction));
				Result->SetObjectField(TEXT("linked_pin_info"), PinToJson(LinkedPin));
			}

			const UEdGraphPin* SourcePin = Pin;
			const UEdGraphPin* TargetPin = LinkedPin;
			if (Pin && LinkedPin && Pin->Direction == EGPD_Input && LinkedPin->Direction == EGPD_Output)
			{
				SourcePin = LinkedPin;
				TargetPin = Pin;
			}
			else if (Pin && LinkedPin && Pin->Direction == EGPD_Output && LinkedPin->Direction == EGPD_Input)
			{
				SourcePin = Pin;
				TargetPin = LinkedPin;
			}

			const UEdGraphNode* SourceNode = SourcePin ? SourcePin->GetOwningNode() : nullptr;
			const UEdGraphNode* TargetNode = TargetPin ? TargetPin->GetOwningNode() : nullptr;
			if (SourceNode)
			{
				Result->SetStringField(TEXT("source_node_id"), SourceNode->NodeGuid.ToString());
			}
			if (SourcePin)
			{
				Result->SetStringField(TEXT("source_pin"), SourcePin->PinName.ToString());
				Result->SetStringField(TEXT("source_direction"), PinDirectionToString(SourcePin->Direction));
				Result->SetObjectField(TEXT("source_pin_info"), PinToJson(SourcePin));
			}
			if (TargetNode)
			{
				Result->SetStringField(TEXT("target_node_id"), TargetNode->NodeGuid.ToString());
			}
			if (TargetPin)
			{
				Result->SetStringField(TEXT("target_pin"), TargetPin->PinName.ToString());
				Result->SetStringField(TEXT("target_direction"), PinDirectionToString(TargetPin->Direction));
				Result->SetObjectField(TEXT("target_pin_info"), PinToJson(TargetPin));
			}
			return Result;
		}

		TArray<TSharedPtr<FJsonValue>> CollectPinLinksJson(const UEdGraphPin* Pin, const UEdGraphPin* OnlyLinkedPin = nullptr)
		{
			TArray<TSharedPtr<FJsonValue>> Links;
			if (!Pin) return Links;
			for (const UEdGraphPin* LinkedPin : Pin->LinkedTo)
			{
				if (!LinkedPin || (OnlyLinkedPin && LinkedPin != OnlyLinkedPin))
				{
					continue;
				}
				Links.Add(MakeShared<FJsonValueObject>(BlueprintPinLinkToJson(Pin, LinkedPin)));
			}
			return Links;
		}

		void AddUniquePinLinksJson(const UEdGraphPin* Pin, TArray<TSharedPtr<FJsonValue>>& Links, TSet<FString>& SeenLinks)
		{
			if (!Pin) return;
			for (const UEdGraphPin* LinkedPin : Pin->LinkedTo)
			{
				if (!LinkedPin) continue;
				const FString LinkKey = UndirectedPinLinkKey(Pin, LinkedPin);
				if (SeenLinks.Contains(LinkKey))
				{
					continue;
				}
				SeenLinks.Add(LinkKey);
				Links.Add(MakeShared<FJsonValueObject>(BlueprintPinLinkToJson(Pin, LinkedPin)));
			}
		}

		UEdGraphNode* FindNodeByGuid(UEdGraph* Graph, const FString& NodeId)
		{
			if (!Graph) return nullptr;
			for (UEdGraphNode* Node : Graph->Nodes)
			{
				if (Node && Node->NodeGuid.ToString() == NodeId)
				{
					return Node;
				}
			}
			return nullptr;
		}

		bool HasBlueprintMemberVariable(UBlueprint* Blueprint, const FString& VarName)
		{
			if (!Blueprint || VarName.IsEmpty()) return false;
			const FName Name(*VarName);
			for (const FBPVariableDescription& Var : Blueprint->NewVariables)
			{
				if (Var.VarName == Name)
				{
					return true;
				}
			}
			return Blueprint->GeneratedClass && Blueprint->GeneratedClass->FindPropertyByName(Name) != nullptr;
		}

		void RemoveCreatedAssignmentNodes(UBlueprint* Blueprint, UEdGraphNode* First, UEdGraphNode* Second)
		{
			if (Blueprint && Second)
			{
				FBlueprintEditorUtils::RemoveNode(Blueprint, Second, true);
			}
			if (Blueprint && First)
			{
				FBlueprintEditorUtils::RemoveNode(Blueprint, First, true);
			}
		}

		void BuildPinCompatibilityError(TSharedPtr<FJsonObject>& OutResponse, const FString& Message,
			const UEdGraphPin* SourcePin, const UEdGraphPin* TargetPin)
		{
			TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
			if (SourcePin)
			{
				Detail->SetObjectField(TEXT("source_pin"), PinToJson(SourcePin));
				Detail->SetObjectField(TEXT("source_pin_type"), PinTypeToJson(SourcePin->PinType));
			}
			if (TargetPin)
			{
				Detail->SetObjectField(TEXT("target_pin"), PinToJson(TargetPin));
				Detail->SetObjectField(TEXT("target_pin_type"), PinTypeToJson(TargetPin->PinType));
			}
			BuildErrorResponse(OutResponse, Message, TEXT("INCOMPATIBLE_PINS"), Detail);
		}

		bool TryLinkPins(UEdGraph* Graph, UEdGraphPin* SourcePin, UEdGraphPin* TargetPin,
			TSharedPtr<FJsonObject>& OutResponse, bool bRequireDirectConnection = false)
		{
			if (!SourcePin || !TargetPin)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to resolve source or target pin"), TEXT("PIN_NOT_FOUND"));
				return false;
			}

			const UEdGraphSchema_K2* K2Schema = Cast<const UEdGraphSchema_K2>(Graph ? Graph->GetSchema() : nullptr);
			if (K2Schema)
			{
				const FPinConnectionResponse Response = K2Schema->CanCreateConnection(SourcePin, TargetPin);
				if (Response.Response == CONNECT_RESPONSE_DISALLOW)
				{
					BuildPinCompatibilityError(OutResponse,
						Response.Message.IsEmpty()
							? TEXT("Pins are not compatible")
							: Response.Message.ToString(),
						SourcePin,
						TargetPin);
					return false;
				}
			}

			if (bRequireDirectConnection)
			{
				if (!K2Schema || K2Schema->CanCreateConnection(SourcePin, TargetPin).Response != CONNECT_RESPONSE_MAKE ||
					!K2Schema->TryCreateConnection(SourcePin, TargetPin))
				{
					BuildErrorResponse(OutResponse, TEXT("Assignment requires a direct connection without displacement or conversion"), TEXT("DIRECT_CONNECTION_REQUIRED"));
					return false;
				}
				return true;
			}
			SourcePin->MakeLinkTo(TargetPin);
			return true;
		}

		/**
		 * Envelope-owning wrapper around UEMCP::FormatLiteralForPinCategory: the
		 * mapping is in BlueprintHandlerHelpers.cpp (unit-tested); this keeps the
		 * parts that need the pin — the error detail block and the DefaultValue
		 * write. The !Pin guard stays here because the pure function needs a pin
		 * type; the !Value guard lives in the pure function and emits the same
		 * message and code, so the combined behavior is unchanged.
		 */
		bool TryApplyLiteralAssignmentDefault(UEdGraphPin* Pin, const TSharedPtr<FJsonValue>& Value,
			TSharedPtr<FJsonObject>& OutResponse)
		{
			if (!Pin)
			{
				BuildErrorResponse(OutResponse, TEXT("Literal assignment requires a target value pin and value"), TEXT("MISSING_PARAMS"));
				return false;
			}

			FString DefaultValue, Error, ErrorCode;
			if (!FormatLiteralForPinCategory(Pin->PinType, Value, DefaultValue, Error, ErrorCode))
			{
				if (ErrorCode == TEXT("UNSUPPORTED_LITERAL_TYPE"))
				{
					TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
					Detail->SetObjectField(TEXT("target_pin"), PinToJson(Pin));
					Detail->SetObjectField(TEXT("target_pin_type"), PinTypeToJson(Pin->PinType));
					BuildErrorResponse(OutResponse, Error, ErrorCode, Detail);
					return false;
				}
				BuildErrorResponse(OutResponse, Error, ErrorCode);
				return false;
			}

			Pin->DefaultValue = DefaultValue;
			return true;
		}

		bool ResolveMathFunctionName(const FString& Operation, const FString& ValueType, FString& OutFunctionName)
		{
			const FString Op = Operation.ToLower();
			const FString Type = ValueType.IsEmpty() ? TEXT("Float") : ValueType;
			if (Op == TEXT("makevector"))
			{
				OutFunctionName = TEXT("MakeVector");
				return true;
			}
			if (Op == TEXT("breakvector"))
			{
				OutFunctionName = TEXT("BreakVector");
				return true;
			}
			if (Op == TEXT("scalevector"))
			{
				OutFunctionName = TEXT("Multiply_VectorFloat");
				return true;
			}
			if (Op == TEXT("distance"))
			{
				if (!Type.Equals(TEXT("Vector"), ESearchCase::IgnoreCase))
				{
					return false;
				}
				OutFunctionName = TEXT("Vector_Distance");
				return true;
			}

			FString Suffix;
			if (Type.Equals(TEXT("Int"), ESearchCase::IgnoreCase) || Type.Equals(TEXT("Integer"), ESearchCase::IgnoreCase))
			{
				Suffix = TEXT("_IntInt");
			}
			else if (Type.Equals(TEXT("Vector"), ESearchCase::IgnoreCase))
			{
				Suffix = TEXT("_VectorVector");
			}
			else
			{
				Suffix = TEXT("_DoubleDouble");
			}

			if (Op == TEXT("add")) OutFunctionName = TEXT("Add") + Suffix;
			else if (Op == TEXT("subtract")) OutFunctionName = TEXT("Subtract") + Suffix;
			else if (Op == TEXT("multiply")) OutFunctionName = TEXT("Multiply") + Suffix;
			else if (Op == TEXT("less")) OutFunctionName = TEXT("Less") + Suffix;
			else if (Op == TEXT("greater")) OutFunctionName = TEXT("Greater") + Suffix;
			else if (Op == TEXT("lessequal")) OutFunctionName = TEXT("LessEqual") + Suffix;
			else if (Op == TEXT("greaterequal")) OutFunctionName = TEXT("GreaterEqual") + Suffix;
			else return false;

			if (Type.Equals(TEXT("Vector"), ESearchCase::IgnoreCase)
				&& !(Op == TEXT("add") || Op == TEXT("subtract") || Op == TEXT("multiply")))
			{
				return false;
			}
			return true;
		}

		/**
		 * Resolve a pin by name with oracle's 3-tier fallback:
		 * 1) exact match (case-sensitive)
		 * 2) case-insensitive match
		 * 3) first non-exec output pin (only for VariableGet output direction)
		 */
		UEdGraphPin* FindPin(UEdGraphNode* Node, const FString& PinName, EEdGraphPinDirection Direction)
		{
			if (!Node) return nullptr;
			// Tier 1 — exact match
			for (UEdGraphPin* Pin : Node->Pins)
			{
				if (Pin && Pin->Direction == Direction && Pin->PinName.ToString() == PinName)
				{
					return Pin;
				}
			}
			// Tier 2 — case-insensitive
			for (UEdGraphPin* Pin : Node->Pins)
			{
				if (Pin && Pin->Direction == Direction && Pin->PinName.ToString().Equals(PinName, ESearchCase::IgnoreCase))
				{
					return Pin;
				}
			}
			// Tier 3 — first non-exec output for VariableGet (oracle parity)
			if (Direction == EGPD_Output && Node->IsA<UK2Node_VariableGet>())
			{
				for (UEdGraphPin* Pin : Node->Pins)
				{
					if (Pin && Pin->Direction == EGPD_Output && Pin->PinType.PinCategory != UEdGraphSchema_K2::PC_Exec)
					{
						return Pin;
					}
				}
			}
			return nullptr;
		}

		UEdGraphPin* FindNamedPinNoFallback(UEdGraphNode* Node, const FString& PinName, EEdGraphPinDirection Direction)
		{
			if (!Node) return nullptr;
			for (UEdGraphPin* Pin : Node->Pins)
			{
				if (Pin && Pin->Direction == Direction && Pin->PinName.ToString() == PinName)
				{
					return Pin;
				}
			}
			for (UEdGraphPin* Pin : Node->Pins)
			{
				if (Pin && Pin->Direction == Direction && Pin->PinName.ToString().Equals(PinName, ESearchCase::IgnoreCase))
				{
					return Pin;
				}
			}
			return nullptr;
		}

		bool TryParsePinDirection(const FString& Raw, EEdGraphPinDirection& OutDirection)
		{
			if (Raw.Equals(TEXT("input"), ESearchCase::IgnoreCase))
			{
				OutDirection = EGPD_Input;
				return true;
			}
			if (Raw.Equals(TEXT("output"), ESearchCase::IgnoreCase))
			{
				OutDirection = EGPD_Output;
				return true;
			}
			return false;
		}

		UEdGraphPin* FindNamedPinOptionalDirection(UEdGraphNode* Node, const FString& PinName,
			bool bHasDirection, EEdGraphPinDirection Direction, bool& bOutAmbiguous)
		{
			bOutAmbiguous = false;
			if (bHasDirection)
			{
				return FindNamedPinNoFallback(Node, PinName, Direction);
			}

			UEdGraphPin* InputPin = FindNamedPinNoFallback(Node, PinName, EGPD_Input);
			UEdGraphPin* OutputPin = FindNamedPinNoFallback(Node, PinName, EGPD_Output);
			if (InputPin && OutputPin)
			{
				bOutAmbiguous = true;
				return nullptr;
			}
			return InputPin ? InputPin : OutputPin;
		}

		bool IsStructuralBlueprintNode(const UEdGraphNode* Node)
		{
			return Node
				&& (Node->IsA<UK2Node_Event>()
					|| Node->IsA<UK2Node_FunctionEntry>()
					|| Node->IsA<UK2Node_FunctionResult>());
		}

		TSharedPtr<FJsonObject> NodeCleanupResultToJson(const FString& NodeId, const FString& NodeClass,
			const FString& Reason = FString())
		{
			TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
			Obj->SetStringField(TEXT("node_id"), NodeId);
			if (!NodeClass.IsEmpty())
			{
				Obj->SetStringField(TEXT("node_class"), NodeClass);
			}
			if (!Reason.IsEmpty())
			{
				Obj->SetStringField(TEXT("reason"), Reason);
			}
			return Obj;
		}

		/**
		 * Apply pin default values from a JSON object — mirrors oracle's
		 * add_blueprint_function_node pin-default coercion (Section 3.4).
		 * Quietly skips pins not found (oracle warns then continues).
		 */
		// The comment above describes the original reference behavior.
		// A supplied default must describe a real input literal on the new node. Use
		// K2's value/object/text representation so class and asset references are
		// validated against their pin type as well as resolved by name.
		// FParse::Value considers a named field present even when Atod silently
		// converts its value to zero. Require each numeric token to parse in full
		// before asking K2 to interpret vector, rotation, transform or color text.
		bool HasFiniteNumericFields(FString Input, int32 MinCount, int32 MaxCount, const FString& AllowedKeys)
		{
			Input.TrimStartAndEndInline();
			if (Input.StartsWith(TEXT("(")) && Input.EndsWith(TEXT(")")))
			{
				Input = Input.Mid(1, Input.Len() - 2).TrimStartAndEnd();
			}
			static const FRegexPattern Field(TEXT(R"((?:([A-Za-z]+)\s*=\s*)?([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)[fF]?)"));
			FRegexMatcher Matcher(Field, Input);
			int32 End = 0;
			int32 Count = 0;
			TSet<FString> Keys;
			while (Matcher.FindNext())
			{
				const FString Gap = Input.Mid(End, Matcher.GetMatchBeginning() - End);
				const FString Key = Matcher.GetCaptureGroup(1).ToUpper();
				// Positional components use commas. Named forms also admit e.g.
				// "X=2 Y=3 Z=4" from FVector::ToString().
				if (Count == 0 ? !Gap.IsEmpty() : !(Gap.TrimStartAndEnd() == TEXT(",") ||
					(!Key.IsEmpty() && !Gap.IsEmpty() && Gap.TrimStartAndEnd().IsEmpty()))) return false;
				if (!Key.IsEmpty())
				{
					if (Keys.Num() != Count || Keys.Contains(Key) || !AllowedKeys.Contains(TEXT("|") + Key + TEXT("|"))) return false;
					Keys.Add(Key);
				}
				else if (!Keys.IsEmpty()) return false;
				if (++Count > MaxCount || !FMath::IsFinite(FCString::Atod(*Matcher.GetCaptureGroup(2)))) return false;
				End = Matcher.GetMatchEnding();
			}
			return End == Input.Len() && Count >= MinCount;
		}

		// The VM emits integers from decimal text. Resolve any explicit hex
		// form and verify the target range before handing the literal to K2.
		bool NormalizeIntegerText(FString& Text, const int64 Min, const int64 Max)
		{
			FString Digits = Text.TrimStartAndEnd();
			const bool bNegative = Digits.RemoveFromStart(TEXT("-"));
			if (!bNegative) Digits.RemoveFromStart(TEXT("+"));
			const int32 Base = Digits.RemoveFromStart(TEXT("0x"), ESearchCase::IgnoreCase) ? 16 : 10;
			if (Digits.IsEmpty()) return false;
			uint64 Magnitude = 0;
			const uint64 Limit = bNegative ? (uint64(0) - static_cast<uint64>(Min)) : static_cast<uint64>(Max);
			for (const TCHAR Character : Digits)
			{
				if (!FChar::IsHexDigit(Character)) return false;
				const uint64 Digit = FParse::HexDigit(Character);
				if (Digit >= static_cast<uint64>(Base) || Digit > Limit || Magnitude > (Limit - Digit) / Base) return false;
				Magnitude = Magnitude * Base + Digit;
			}
			const int64 Result = bNegative && Magnitude == Limit ? Min :
				(bNegative ? -static_cast<int64>(Magnitude) : static_cast<int64>(Magnitude));
			Text = LexToString(Result);
			return true;
		}

		bool PreparePinDefault(UEdGraphPin& Pin, const TSharedPtr<FJsonValue>& Value, const UEdGraphSchema_K2& Schema,
			FString& Error)
		{
			const FName Category = Pin.PinType.PinCategory;
			if (Pin.bDefaultValueIsIgnored || Pin.bDefaultValueIsReadOnly || Category == UEdGraphSchema_K2::PC_Exec)
			{
				Error = TEXT("This pin does not accept a literal");
				return false;
			}

			FString Literal;
			TObjectPtr<UObject> Object = nullptr;
			FText Text;
			if (Category == UEdGraphSchema_K2::PC_Class)
			{
				if (Value->Type != EJson::String)
				{
					Error = TEXT("Expected a class name or path");
					return false;
				}
				const FString Identifier = Value->AsString();
				if (!Identifier.IsEmpty() && !Identifier.Equals(TEXT("None"), ESearchCase::IgnoreCase))
				{
					Object = ResolveBlueprintTargetClassByName(Identifier);
					if (!Object)
					{
						Error = TEXT("Unknown class ") + Identifier;
						return false;
					}
				}
			}
			else
			{
				FString Input;
				const bool bPlainByte = Category == UEdGraphSchema_K2::PC_Byte && !Pin.PinType.PinSubCategoryObject.Get();
				const bool bInteger = bPlainByte || Category == UEdGraphSchema_K2::PC_Int || Category == UEdGraphSchema_K2::PC_Int64;
				if (Pin.PinType.PinSubCategoryObject == TBaseStructure<FVector>::Get())
				{
					FVector Vector = FVector::ZeroVector;
					if (Value->Type == EJson::Array)
					{
						const TArray<TSharedPtr<FJsonValue>>& XYZ = Value->AsArray();
						if (XYZ.Num() != 3 || XYZ[0]->Type != EJson::Number || XYZ[1]->Type != EJson::Number || XYZ[2]->Type != EJson::Number)
						{
							Error = TEXT("Expected three numeric vector components");
							return false;
						}
						Vector = FVector(XYZ[0]->AsNumber(), XYZ[1]->AsNumber(), XYZ[2]->AsNumber());
					}
					else if (Value->Type != EJson::String || !HasFiniteNumericFields(Value->AsString(), 3, 3, TEXT("|X|Y|Z|")) ||
						(!FDefaultValueHelper::ParseVector(Value->AsString(), Vector) && !Vector.InitFromString(Value->AsString())))
					{
						Error = TEXT("Expected a vector literal");
						return false;
					}
					Input = FString::Printf(TEXT("%.17g,%.17g,%.17g"), Vector.X, Vector.Y, Vector.Z);
				}
				else if (bInteger && (Value->Type == EJson::Number || Value->Type == EJson::String))
				{
					if (Value->Type == EJson::Number)
					{
						constexpr double MaxSafeInteger = 9007199254740991.0; // 2^53 - 1
						const double Number = Value->AsNumber();
						if (!FMath::IsFinite(Number) || FMath::Abs(Number) > MaxSafeInteger || Number != static_cast<int64>(Number))
						{
							Error = TEXT("Expected a safe integral JSON number; use an integer string for larger values");
							return false;
						}
						Input = LexToString(static_cast<int64>(Number));
					}
					else
					{
						Input = Value->AsString();
					}
					const int64 Min = bPlainByte ? 0 : (Category == UEdGraphSchema_K2::PC_Int ? MIN_int32 : MIN_int64);
					const int64 Max = bPlainByte ? 255 : (Category == UEdGraphSchema_K2::PC_Int ? MAX_int32 : MAX_int64);
					if (!NormalizeIntegerText(Input, Min, Max))
					{
						Error = TEXT("Expected an integer within the pin's range");
						return false;
					}
				}
				else if (Value->Type == EJson::String)
				{
					Input = Value->AsString();
					const UObject* StructType = Pin.PinType.PinSubCategoryObject.Get();
					if (!Input.IsEmpty() && Category == UEdGraphSchema_K2::PC_Struct)
					{
						bool bValid = true;
						if (StructType == TVariantStructure<FVector3f>::Get() || StructType == TBaseStructure<FRotator>::Get())
						{
							bValid = HasFiniteNumericFields(Input, 3, 3, StructType == TBaseStructure<FRotator>::Get() ? TEXT("|X|Y|Z|P|R|PITCH|YAW|ROLL|") : TEXT("|X|Y|Z|"));
						}
						else if (StructType == TBaseStructure<FLinearColor>::Get())
						{
							bValid = HasFiniteNumericFields(Input, 3, 4, TEXT("|R|G|B|A|"));
						}
						else if (StructType == TBaseStructure<FTransform>::Get())
						{
							TArray<FString> Parts;
							Input.ParseIntoArray(Parts, TEXT("|"), false);
							bValid = Parts.Num() == 3 && HasFiniteNumericFields(Parts[0], 3, 3, TEXT("|X|Y|Z|")) &&
								HasFiniteNumericFields(Parts[1], 3, 3, TEXT("|X|Y|Z|P|R|PITCH|YAW|ROLL|")) && HasFiniteNumericFields(Parts[2], 3, 3, TEXT("|X|Y|Z|"));
						}
						if (!bValid)
						{
							Error = TEXT("Expected finite numeric components");
							return false;
						}
					}
				if (Category == UEdGraphSchema_K2::PC_Real || Category == UEdGraphSchema_K2::PC_Float)
					{
					if (!HasFiniteNumericFields(Input, 1, 1, TEXT("")))
					{
						Error = TEXT("Expected a finite number");
						return false;
					}
					const bool bSinglePrecision = Category == UEdGraphSchema_K2::PC_Float ||
						Pin.PinType.PinSubCategory == UEdGraphSchema_K2::PC_Float;
					const double Number = FCString::Atod(*Input);
					if (!IsRepresentableRealPinValue(Number, bSinglePrecision))
					{
						Error = TEXT("Numeric literal exceeds the pin's finite range");
						return false;
					}
					if (Number == 0.0)
					{
						// Once decimal text underflows double, a cast alone cannot distinguish it from a literal zero.
						for (const TCHAR Digit : Input)
						{
							if (Digit == TCHAR('e') || Digit == TCHAR('E')) break;
							if (Digit >= TCHAR('1') && Digit <= TCHAR('9'))
							{
								Error = TEXT("Nonzero numeric literal underflows the pin's range");
								return false;
							}
						}
					}
					}
					if (Category == UEdGraphSchema_K2::PC_Boolean && !Input.Equals(TEXT("true"), ESearchCase::IgnoreCase)
						&& !Input.Equals(TEXT("false"), ESearchCase::IgnoreCase) && Input != TEXT("0") && Input != TEXT("1"))
					{
						Error = TEXT("Expected a boolean");
						return false;
					}
				}
				else
				{
					FString Code;
					if (!FormatLiteralForPinCategory(Pin.PinType, Value, Input, Error, Code)) return false;
				}
				Schema.GetPinDefaultValuesFromString(Pin.PinType, Pin.GetOwningNode(), Input, Literal, Object, Text, false);
				if ((Category == UEdGraphSchema_K2::PC_Object || Category == UEdGraphSchema_K2::PC_Interface)
					&& !Input.IsEmpty() && !Input.Equals(TEXT("None"), ESearchCase::IgnoreCase) && !Object)
				{
					Error = TEXT("Unknown object ") + Input;
					return false;
				}
			}
			Error = Schema.IsPinDefaultValid(&Pin, Literal, Object, Text);
			if (!Error.IsEmpty()) return false;
			Pin.DefaultValue = Literal;
			Pin.DefaultObject = Object;
			Pin.DefaultTextValue = Text;
			return true;
		}

		bool PublishWriterNode(UK2Node* Node, UBlueprint* Blueprint, UEdGraph* Graph, const TSharedPtr<FJsonObject>& Params,
			TSharedPtr<FJsonObject>& OutResponse)
		{
			// The outer graph supplies the Blueprint context for pin allocation and
			// schema validation. The node becomes a graph member only after every
			// requested literal is valid.
			Node->CreateNewGuid();
			Node->PostPlacedNewNode();
			Node->AllocateDefaultPins();
			TMap<FName, FString> ExpectedDefaults;
			if (Params->HasField(TEXT("params")))
			{
				const TSharedPtr<FJsonObject>* Defaults = nullptr;
				if (!Params->TryGetObjectField(TEXT("params"), Defaults) || !Defaults || !Defaults->IsValid())
				{
					BuildErrorResponse(OutResponse, TEXT("Expected an object mapping input pin names to literals"), TEXT("INVALID_PIN_DEFAULT"));
					Node->MarkAsGarbage();
					return false;
				}
				const UEdGraphSchema_K2* Schema = Cast<UEdGraphSchema_K2>(Graph->GetSchema());
				for (const auto& Pair : (*Defaults)->Values)
				{
					UEdGraphPin* Pin = Node->FindPin(FName(*Pair.Key), EGPD_Input);
					if (!Pin)
					{
						TArray<FString> Names;
						for (const UEdGraphPin* Input : Node->Pins)
						{
							if (Input && Input->Direction == EGPD_Input && Input->PinType.PinCategory != UEdGraphSchema_K2::PC_Exec)
								Names.Add(Input->PinName.ToString());
						}
						BuildErrorResponse(OutResponse, FString::Printf(TEXT("Unknown input '%s'. Available inputs: %s"),
							*Pair.Key, *FString::Join(Names, TEXT(", "))), TEXT("PIN_NOT_FOUND"));
						Node->MarkAsGarbage();
						return false;
					}
					FString Error;
					if (!Schema || ExpectedDefaults.Contains(Pin->PinName) || !PreparePinDefault(*Pin, Pair.Value, *Schema, Error))
					{
						if (!Schema) Error = TEXT("Expected a K2 graph schema");
						else if (ExpectedDefaults.Contains(Pin->PinName)) Error = TEXT("Input pin was supplied twice");
						BuildErrorResponse(OutResponse, FString::Printf(TEXT("Invalid default for input '%s': %s"), *Pair.Key, *Error),
							TEXT("INVALID_PIN_DEFAULT"));
						Node->MarkAsGarbage();
						return false;
					}
					ExpectedDefaults.Add(Pin->PinName, Pin->GetDefaultAsString());
				}
			}
			// Resolve inputs afresh across notifications. A node can change its pins
			// in response to another default, including a class picker.
			for (const auto& Pair : ExpectedDefaults)
			{
				if (UEdGraphPin* Pin = Node->FindPin(Pair.Key, EGPD_Input))
				{
					Node->PinDefaultValueChanged(Pin);
				}
			}
			for (const auto& Pair : ExpectedDefaults)
			{
				const UEdGraphPin* Pin = Node->FindPin(Pair.Key, EGPD_Input);
				if (!Pin || Pin->GetDefaultAsString() != Pair.Value)
				{
					BuildErrorResponse(OutResponse, FString::Printf(TEXT("Node did not retain the requested default for '%s'"), *Pair.Key.ToString()),
						TEXT("INVALID_PIN_DEFAULT"));
					Node->MarkAsGarbage();
					return false;
				}
			}
			FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "AddBlueprintWriterNode", "Add Blueprint node"));
			Blueprint->Modify();
			Graph->Modify();
			Graph->AddNode(Node);
			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			return true;
		}


		/**
		 * Find an existing UK2Node_Event in Graph whose member name matches EventName.
		 * Oracle uses this for dedup before creating a new event node.
		 */
		UK2Node_Event* FindExistingEventNode(UEdGraph* Graph, const FString& EventName)
		{
			if (!Graph) return nullptr;
			const FName Member(*EventName);
			for (UEdGraphNode* Node : Graph->Nodes)
			{
				if (UK2Node_Event* Ev = Cast<UK2Node_Event>(Node))
				{
					if (Ev->EventReference.GetMemberName() == Member)
					{
						return Ev;
					}
				}
			}
			return nullptr;
		}

		UEdGraphPin* FindFirstNonExecPin(UEdGraphNode* Node, EEdGraphPinDirection Direction)
		{
			if (!Node) return nullptr;
			for (UEdGraphPin* Pin : Node->Pins)
			{
				if (Pin && Pin->Direction == Direction && Pin->PinType.PinCategory != UEdGraphSchema_K2::PC_Exec)
				{
					return Pin;
				}
			}
			return nullptr;
		}

		UEdGraphPin* FindInputPinByNames(UEdGraphNode* Node, const TArray<FString>& PinNames)
		{
			for (const FString& PinName : PinNames)
			{
				if (UEdGraphPin* Pin = FindPin(Node, PinName, EGPD_Input))
				{
					return Pin;
				}
			}
			return nullptr;
		}

		void SetStringPinDefault(UEdGraphNode* Node, const TArray<FString>& PinNames, const FString& Value)
		{
			if (UEdGraphPin* Pin = FindInputPinByNames(Node, PinNames))
			{
				Pin->DefaultValue = Value;
			}
		}

		void SetNumberPinDefault(UEdGraphNode* Node, const TArray<FString>& PinNames, double Value)
		{
			if (UEdGraphPin* Pin = FindInputPinByNames(Node, PinNames))
			{
				Pin->DefaultValue = FString::SanitizeFloat(Value);
			}
		}

		void SetBoolPinDefault(UEdGraphNode* Node, const TArray<FString>& PinNames, bool bValue)
		{
			if (UEdGraphPin* Pin = FindInputPinByNames(Node, PinNames))
			{
				Pin->DefaultValue = bValue ? TEXT("true") : TEXT("false");
			}
		}

		UEdGraph* ResolveOrCreateFunctionGraph(UBlueprint* Blueprint, const FString& FunctionName,
			bool bCreateIfMissing, bool& bCreated, TSharedPtr<FJsonObject>& OutResponse)
		{
			bCreated = false;
			if (UEdGraph* Existing = FindFunctionGraphByName(Blueprint, FunctionName))
			{
				return Existing;
			}

			if (FindGraphByName(Blueprint, FunctionName))
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Callback graph is not a function graph: %s"), *FunctionName),
					TEXT("CALLBACK_GRAPH_NOT_FUNCTION"));
				return nullptr;
			}

			if (!bCreateIfMissing)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Callback function graph not found: %s"), *FunctionName),
					TEXT("CALLBACK_GRAPH_NOT_FOUND"));
				return nullptr;
			}

			UEdGraph* FunctionGraph = FBlueprintEditorUtils::CreateNewGraph(
				Blueprint,
				FName(*FunctionName),
				UEdGraph::StaticClass(),
				UEdGraphSchema_K2::StaticClass());
			if (!FunctionGraph)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create callback function graph"), TEXT("CREATE_FAILED"));
				return nullptr;
			}
			FBlueprintEditorUtils::AddFunctionGraph<UClass>(Blueprint, FunctionGraph, false, nullptr);
			bCreated = true;
			return FunctionGraph;
		}

		UK2Node_Event* FindOrCreateReceiveBeginPlay(UBlueprint* Blueprint, UEdGraph* EventGraph,
			bool& bCreated, TSharedPtr<FJsonObject>& OutResponse)
		{
			bCreated = false;
			if (UK2Node_Event* Existing = FindExistingEventNode(EventGraph, TEXT("ReceiveBeginPlay")))
			{
				return Existing;
			}

			UK2Node_Event* BeginPlay = NewObject<UK2Node_Event>(EventGraph, NAME_None, RF_Transactional);
			if (!BeginPlay)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create ReceiveBeginPlay node"), TEXT("CREATE_FAILED"));
				return nullptr;
			}

			UFunction* EventFunc = Blueprint && Blueprint->GeneratedClass
				? Blueprint->GeneratedClass->FindFunctionByName(TEXT("ReceiveBeginPlay"))
				: nullptr;
			if (EventFunc)
			{
				BeginPlay->EventReference.SetFromField<UFunction>(EventFunc, true);
			}
			else
			{
				BeginPlay->EventReference.SetExternalMember(TEXT("ReceiveBeginPlay"), AActor::StaticClass());
			}
			BeginPlay->bOverrideFunction = true;
			BeginPlay->NodePosX = 0;
			BeginPlay->NodePosY = 0;
			EventGraph->AddNode(BeginPlay);
			BeginPlay->CreateNewGuid();
			BeginPlay->PostPlacedNewNode();
			BeginPlay->AllocateDefaultPins();
			bCreated = true;
			return BeginPlay;
		}

		void RollbackTimerAuthoring(UBlueprint* Blueprint, UEdGraph* CallbackGraph, bool bFunctionGraphCreated,
			UK2Node_Event* BeginPlayNode, bool bBeginPlayCreated, UK2Node_Self* SelfNode, UK2Node_CallFunction* TimerNode)
		{
			if (SelfNode)
			{
				FBlueprintEditorUtils::RemoveNode(Blueprint, SelfNode, true);
			}
			if (TimerNode)
			{
				FBlueprintEditorUtils::RemoveNode(Blueprint, TimerNode, true);
			}
			if (BeginPlayNode && bBeginPlayCreated)
			{
				FBlueprintEditorUtils::RemoveNode(Blueprint, BeginPlayNode, true);
			}
			if (CallbackGraph && bFunctionGraphCreated)
			{
				FBlueprintEditorUtils::RemoveGraph(Blueprint, CallbackGraph);
			}
		}

		UFunction* ResolveK2SetTimerFunction()
		{
			UClass* KismetSystemClass = UKismetSystemLibrary::StaticClass();
			if (!KismetSystemClass) return nullptr;
			if (UFunction* Function = KismetSystemClass->FindFunctionByName(TEXT("K2_SetTimer")))
			{
				return Function;
			}
			for (TFieldIterator<UFunction> It(KismetSystemClass); It; ++It)
			{
				if (It->GetName().Equals(TEXT("K2_SetTimer"), ESearchCase::IgnoreCase))
				{
					return *It;
				}
			}
			return nullptr;
		}

		// ═══════════════════════════════════════════════════════════════════════
		// Handlers
		// ═══════════════════════════════════════════════════════════════════════

		// ── 1. create_blueprint ──────────────────────────────────────────────────
		void HandleCreateBlueprint(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			if (!Params.IsValid())
			{
				BuildErrorResponse(OutResponse, TEXT("create_blueprint requires params.name"), TEXT("MISSING_PARAMS"));
				return;
			}
			FString Name;
			if (!Params->TryGetStringField(TEXT("name"), Name) || Name.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			// §4: optional `path` override (mirrors create_montage / create_material).
			// Default `/Game/Blueprints/` preserves pre-§4 callers; trailing slash
			// normalized so callers passing either form land at the same location.
			FString PackagePath;
			if (!Params->TryGetStringField(TEXT("path"), PackagePath) || PackagePath.IsEmpty())
			{
				PackagePath = TEXT("/Game/Blueprints/");
			}
			if (!PackagePath.EndsWith(TEXT("/")))
			{
				PackagePath += TEXT("/");
			}
			if (UEditorAssetLibrary::DoesAssetExist(PackagePath + Name))
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Blueprint already exists: %s"), *Name),
					TEXT("BLUEPRINT_EXISTS"));
				return;
			}

			// Preserve reflected names and /Script/<module>.<class> paths. C++ A-prefix
			// spellings are only a short-name fallback; never rewrite a supplied path.
			// Content-path Blueprint parents remain unsupported. An omitted parent
			// defaults to Actor, but an explicit unresolved/wrong-base parent is refused.
			UClass* ParentClass = AActor::StaticClass();
			FString ParentName;
			if (Params->TryGetStringField(TEXT("parent_class"), ParentName) && !ParentName.IsEmpty())
			{
				UClass* Found = nullptr;
				TArray<FString> Candidates;
				if (!ParentName.Contains(TEXT("/")) || ParentName.StartsWith(TEXT("/Script/")))
				{
					Candidates.Add(ParentName);
					if (!ParentName.Contains(TEXT("/")) && ParentName.Len() > 1
						&& ParentName.StartsWith(TEXT("A")) && FChar::IsUpper(ParentName[1]))
					{
						Candidates.Add(ParentName.Mid(1));
					}
					for (const FString& Candidate : Candidates)
					{
						Found = UEMCP::ResolveClass(Candidate, AActor::StaticClass());
						if (Found) break;
					}
				}
				if (Found)
				{
					ParentClass = Found;
				}
				else
				{
					TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
					TArray<TSharedPtr<FJsonValue>> AllowedExamples;
					AllowedExamples.Add(MakeShared<FJsonValueString>(TEXT("Pawn")));
					AllowedExamples.Add(MakeShared<FJsonValueString>(TEXT("Actor")));
					AllowedExamples.Add(MakeShared<FJsonValueString>(TEXT("Character")));
					AllowedExamples.Add(MakeShared<FJsonValueString>(TEXT("PlayerController")));
					Detail->SetArrayField (TEXT("allowed_examples"), AllowedExamples);
					Detail->SetStringField(TEXT("provided"),         ParentName);
					Detail->SetStringField(TEXT("attempted_paths"),
						FString::Join(Candidates, TEXT(", ")));
					BuildErrorResponse(OutResponse,
						FString::Printf(TEXT("Invalid parent_class: %s (expected an Actor-derived class name or /Script path)"), *ParentName),
						TEXT("INVALID_PARENT_CLASS"),
						Detail);
					return;
				}
			}

			UBlueprintFactory* Factory = NewObject<UBlueprintFactory>();
			Factory->ParentClass = ParentClass;

			UPackage* Package = CreatePackage(*(PackagePath + Name));
			UBlueprint* NewBP = Cast<UBlueprint>(Factory->FactoryCreateNew(
				UBlueprint::StaticClass(), Package, *Name,
				RF_Standalone | RF_Public, nullptr, GWarn));
			if (!NewBP)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create blueprint"), TEXT("CREATE_FAILED"));
				return;
			}

			FAssetRegistryModule::AssetCreated(NewBP);
			Package->MarkPackageDirty();

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("name"), Name);
			Result->SetStringField(TEXT("path"), PackagePath + Name);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 2. add_component_to_blueprint ─────────────────────────────────────────
		void HandleAddComponentToBlueprint(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			FString BPName;
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse, &BPName);
			if (!Blueprint) return;

			FString ComponentType, ComponentName;
			if (!Params->TryGetStringField(TEXT("component_type"), ComponentType))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'component_type' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!Params->TryGetStringField(TEXT("component_name"), ComponentName))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'component_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			// Flexible class resolution — exact, +Component suffix, U+ prefix, U+name+Component.
			// Build candidate identifiers, resolve each load-first, filtered to UActorComponent.
			TArray<FString> Candidates;
			Candidates.Add(ComponentType);
			if (!ComponentType.EndsWith(TEXT("Component")))
			{
				Candidates.Add(ComponentType + TEXT("Component"));
			}
			if (!ComponentType.StartsWith(TEXT("U")))
			{
				Candidates.Add(TEXT("U") + ComponentType);
				if (!ComponentType.EndsWith(TEXT("Component")))
				{
					Candidates.Add(TEXT("U") + ComponentType + TEXT("Component"));
				}
			}
			Candidates.Add(FString::Printf(TEXT("/Script/Engine.%s"), *ComponentType));
			if (!ComponentType.EndsWith(TEXT("Component")))
			{
				Candidates.Add(FString::Printf(TEXT("/Script/Engine.%sComponent"), *ComponentType));
			}

			UClass* ComponentClass = nullptr;
			for (const FString& Candidate : Candidates)
			{
				ComponentClass = UEMCP::ResolveClass(Candidate, UActorComponent::StaticClass());
				if (ComponentClass) break;
			}

			if (!ComponentClass || !ComponentClass->IsChildOf(UActorComponent::StaticClass()))
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Unknown component type: %s"), *ComponentType),
					TEXT("UNKNOWN_COMPONENT_TYPE"));
				return;
			}

			USCS_Node* NewNode = Blueprint->SimpleConstructionScript->CreateNode(ComponentClass, *ComponentName);
			if (!NewNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to add component to blueprint"), TEXT("CREATE_FAILED"));
				return;
			}

			// Apply transform if the template is a SceneComponent.
			if (USceneComponent* SceneComp = Cast<USceneComponent>(NewNode->ComponentTemplate))
			{
				FVector Loc(0.0f), Scale(1.0f);
				FRotator Rot(0.0f);
				FString TransformErr;
				if (Params->HasField(TEXT("location")) && UEMCP::ParseVector3(Params, TEXT("location"), Loc, TransformErr))
					SceneComp->SetRelativeLocation(Loc);
				if (Params->HasField(TEXT("rotation")) && UEMCP::ParseRotator(Params, TEXT("rotation"), Rot, TransformErr))
					SceneComp->SetRelativeRotation(Rot);
				if (Params->HasField(TEXT("scale")) && UEMCP::ParseVector3(Params, TEXT("scale"), Scale, TransformErr))
					SceneComp->SetRelativeScale3D(Scale);
			}

			Blueprint->SimpleConstructionScript->AddNode(NewNode);
			// Oracle parity: auto-compile after adding (gotcha documented in tools.yaml).
			FKismetEditorUtilities::CompileBlueprint(Blueprint);

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("component_name"), ComponentName);
			Result->SetStringField(TEXT("component_type"), ComponentType);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 3. set_component_property ─────────────────────────────────────────────
		void HandleSetComponentProperty(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString ComponentName, PropertyName;
			if (!Params->TryGetStringField(TEXT("component_name"), ComponentName))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'component_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!Params->TryGetStringField(TEXT("property_name"), PropertyName))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'property_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!Params->HasField(TEXT("property_value")))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'property_value' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			USCS_Node* Node = FindSCSNode(Blueprint, ComponentName);
			if (!Node || !Node->ComponentTemplate)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Component not found: %s"), *ComponentName),
					TEXT("COMPONENT_NOT_FOUND"));
				return;
			}
			UObject* Template = Node->ComponentTemplate;
			TSharedPtr<FJsonValue> Value = Params->Values.FindRef(TEXT("property_value"));
			FProperty* Property = FindFProperty<FProperty>(Template->GetClass(), *PropertyName);
			if (!Property)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Property %s not found on component %s"), *PropertyName, *ComponentName),
					TEXT("PROPERTY_NOT_FOUND"));
				return;
			}

			Template->Modify();
			bool bSuccess = false;
			FString Err;

			// Vector struct (with scalar broadcast) — keep oracle behavior.
			if (FStructProperty* StructProp = CastField<FStructProperty>(Property))
			{
				if (StructProp->Struct == TBaseStructure<FVector>::Get())
				{
					if (Value->Type == EJson::Array)
					{
						const TArray<TSharedPtr<FJsonValue>>& Arr = Value->AsArray();
						if (Arr.Num() == 3)
						{
							FVector Vec(Arr[0]->AsNumber(), Arr[1]->AsNumber(), Arr[2]->AsNumber());
							StructProp->CopySingleValue(StructProp->ContainerPtrToValuePtr<void>(Template), &Vec);
							bSuccess = true;
						}
						else
						{
							Err = FString::Printf(TEXT("Vector property requires 3 values, got %d"), Arr.Num());
						}
					}
					else if (Value->Type == EJson::Number)
					{
						const float V = Value->AsNumber();
						FVector Vec(V, V, V);
						StructProp->CopySingleValue(StructProp->ContainerPtrToValuePtr<void>(Template), &Vec);
						bSuccess = true;
					}
					else
					{
						Err = TEXT("Vector property requires either a single number or array of 3 numbers");
					}
				}
				else if (StructProp->Struct == TBaseStructure<FRotator>::Get() && Value->Type == EJson::Array)
				{
					const TArray<TSharedPtr<FJsonValue>>& Arr = Value->AsArray();
					if (Arr.Num() == 3)
					{
						FRotator Rot(Arr[0]->AsNumber(), Arr[1]->AsNumber(), Arr[2]->AsNumber());
						StructProp->CopySingleValue(StructProp->ContainerPtrToValuePtr<void>(Template), &Rot);
						bSuccess = true;
					}
					else
					{
						Err = FString::Printf(TEXT("Rotator property requires 3 values, got %d"), Arr.Num());
					}
				}
				else
				{
					bSuccess = SetUProperty(Template, PropertyName, Value, Err);
				}
			}
			else
			{
				bSuccess = SetUProperty(Template, PropertyName, Value, Err);
			}

			Template->PostEditChange();

			if (!bSuccess)
			{
				BuildErrorResponse(OutResponse, Err, TEXT("PROPERTY_SET_FAILED"));
				return;
			}

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("component"), ComponentName);
			Result->SetStringField(TEXT("property"), PropertyName);
			Result->SetBoolField(TEXT("success"), true);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 4. compile_blueprint ──────────────────────────────────────────────────
		void HandleCompileBlueprint(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			FString BPName;
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse, &BPName);
			if (!Blueprint) return;

			BuildSuccessResponse(OutResponse, BuildBlueprintCompileDiagnosticResult(Blueprint, BPName));
		}

		void HandleCompileAndSaveBlueprint(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			FString BPName;
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse, &BPName);
			if (!Blueprint) return;

			bool bFailOnCompileError = true;
			Params->TryGetBoolField(TEXT("fail_on_compile_error"), bFailOnCompileError);

			TSharedPtr<FJsonObject> CompileResult = BuildBlueprintCompileDiagnosticResult(Blueprint, BPName);
			bool bCompiledOk = false;
			CompileResult->TryGetBoolField(TEXT("compiled_ok"), bCompiledOk);

			UPackage* Package = Blueprint->GetOutermost();
			const FString PackagePath = Package ? Package->GetName() : FString();
			const bool bDirtyBefore = Package ? Package->IsDirty() : false;

			TSharedPtr<FJsonObject> SaveResult = MakeShared<FJsonObject>();
			SaveResult->SetBoolField(TEXT("saved"), false);
			SaveResult->SetBoolField(TEXT("dirty_before"), bDirtyBefore);
			SaveResult->SetBoolField(TEXT("dirty_after"), Package ? Package->IsDirty() : false);
			SaveResult->SetStringField(TEXT("package_path"), PackagePath);

			if (!bCompiledOk && bFailOnCompileError)
			{
				SaveResult->SetBoolField(TEXT("skipped"), true);
				SaveResult->SetStringField(TEXT("reason"), TEXT("COMPILE_FAILED"));

				TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
				Detail->SetBoolField(TEXT("compiled_ok"), false);
				Detail->SetBoolField(TEXT("saved"), false);
				Detail->SetObjectField(TEXT("compile"), CompileResult);
				Detail->SetObjectField(TEXT("save"), SaveResult);
				BuildErrorResponse(OutResponse, TEXT("Blueprint compile failed; save skipped"), TEXT("COMPILE_FAILED"), Detail);
				return;
			}

			bool bSaved = false;
			if (!PackagePath.IsEmpty())
			{
				bSaved = UEditorAssetLibrary::SaveAsset(PackagePath, false);
			}
			const bool bDirtyAfter = Package ? Package->IsDirty() : false;

			SaveResult->SetBoolField(TEXT("saved"), bSaved);
			SaveResult->SetBoolField(TEXT("dirty_after"), bDirtyAfter);

			if (!bSaved)
			{
				TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
				Detail->SetBoolField(TEXT("compiled_ok"), bCompiledOk);
				Detail->SetBoolField(TEXT("saved"), false);
				Detail->SetObjectField(TEXT("compile"), CompileResult);
				Detail->SetObjectField(TEXT("save"), SaveResult);
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Failed to save Blueprint package: %s"), *PackagePath),
					TEXT("SAVE_FAILED"),
					Detail);
				return;
			}

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetBoolField(TEXT("compiled_ok"), bCompiledOk);
			Result->SetBoolField(TEXT("saved"), bSaved);
			Result->SetObjectField(TEXT("compile"), CompileResult);
			Result->SetObjectField(TEXT("save"), SaveResult);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 5. set_blueprint_property ─────────────────────────────────────────────
		void HandleSetBlueprintVariableDefault(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString VariableName;
			if (!Params->TryGetStringField(TEXT("variable_name"), VariableName) || VariableName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'variable_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!Params->HasField(TEXT("value")))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'value' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!HasBlueprintMemberVariable(Blueprint, VariableName))
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Variable not found: %s"), *VariableName),
					TEXT("VARIABLE_NOT_FOUND"));
				return;
			}

			auto FindCDOProperty = [&]() -> TPair<UObject*, FProperty*>
			{
				UObject* CurrentCDO = Blueprint->GeneratedClass ? Blueprint->GeneratedClass->GetDefaultObject() : nullptr;
				FProperty* CurrentProperty = CurrentCDO ? CurrentCDO->GetClass()->FindPropertyByName(*VariableName) : nullptr;
				return TPair<UObject*, FProperty*>(CurrentCDO, CurrentProperty);
			};

			TPair<UObject*, FProperty*> Target = FindCDOProperty();
			UObject* CDO = Target.Key;
			FProperty* Property = Target.Value;
			TSharedPtr<FJsonObject> PreSetCompileResult;
			if (!Property)
			{
				PreSetCompileResult = BuildBlueprintCompileDiagnosticResult(Blueprint, Blueprint->GetName());
				bool bPreSetCompiledOk = false;
				PreSetCompileResult->TryGetBoolField(TEXT("compiled_ok"), bPreSetCompiledOk);
				if (!bPreSetCompiledOk)
				{
					TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
					Detail->SetStringField(TEXT("variable_name"), VariableName);
					Detail->SetObjectField(TEXT("compile"), PreSetCompileResult);
					BuildErrorResponse(OutResponse,
						FString::Printf(TEXT("Blueprint compile failed before setting variable default: %s"), *VariableName),
						TEXT("COMPILE_FAILED"),
						Detail);
					return;
				}

				Target = FindCDOProperty();
				CDO = Target.Key;
				Property = Target.Value;
				if (!CDO)
				{
					BuildErrorResponse(OutResponse, TEXT("Failed to get default object"), TEXT("NO_CDO"));
					return;
				}
				if (!Property)
				{
					TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
					Detail->SetStringField(TEXT("variable_name"), VariableName);
					Detail->SetStringField(TEXT("blueprint"), Blueprint->GetPathName());
					BuildErrorResponse(OutResponse,
						FString::Printf(TEXT("Variable is declared but unavailable on generated CDO after compile: %s"), *VariableName),
						TEXT("VARIABLE_PROPERTY_UNAVAILABLE"),
						Detail);
					return;
				}
			}

			TSharedPtr<FJsonValue> Value = Params->Values.FindRef(TEXT("value"));
			FString Err;
			CDO->Modify();
			if (!SetSupportedVariableDefault(CDO, Property, Value, Err))
			{
				TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
				Detail->SetStringField(TEXT("variable_name"), VariableName);
				Detail->SetStringField(TEXT("property_type"), Property->GetClass()->GetName());
				BuildErrorResponse(OutResponse, Err, TEXT("UNSUPPORTED_DEFAULT_TYPE"), Detail);
				return;
			}

			FPropertyChangedEvent Event(Property, EPropertyChangeType::ValueSet);
			CDO->PostEditChangeProperty(Event);

			bool bCompile = false;
			Params->TryGetBoolField(TEXT("compile"), bCompile);
			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			TSharedPtr<FJsonObject> PostSetCompileResult;
			bool bPostSetCompiledOk = false;
			if (bCompile)
			{
				PostSetCompileResult = BuildBlueprintCompileDiagnosticResult(Blueprint, Blueprint->GetName());
				PostSetCompileResult->TryGetBoolField(TEXT("compiled_ok"), bPostSetCompiledOk);
			}

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("variable_name"), VariableName);
			Result->SetField(TEXT("default_value"), Value);
			Result->SetBoolField(TEXT("dirty"), true);
			Result->SetBoolField(TEXT("requires_compile"), !bCompile || !bPostSetCompiledOk);
			if (PreSetCompileResult.IsValid())
			{
				Result->SetObjectField(TEXT("pre_set_compile"), PreSetCompileResult);
			}
			if (PostSetCompileResult.IsValid())
			{
				Result->SetBoolField(TEXT("compiled_ok"), bPostSetCompiledOk);
				Result->SetObjectField(TEXT("compile"), PostSetCompileResult);
			}
			if (bCompile && !bPostSetCompiledOk)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Blueprint compile failed after setting variable default: %s"), *VariableName),
					TEXT("COMPILE_FAILED"),
					Result);
				return;
			}
			BuildSuccessResponse(OutResponse, Result);
		}

		void HandleSetBlueprintProperty(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString PropertyName;
			if (!Params->TryGetStringField(TEXT("property_name"), PropertyName))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'property_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!Params->HasField(TEXT("property_value")))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'property_value' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			UObject* CDO = Blueprint->GeneratedClass ? Blueprint->GeneratedClass->GetDefaultObject() : nullptr;
			if (!CDO)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to get default object"), TEXT("NO_CDO"));
				return;
			}
			TSharedPtr<FJsonValue> Value = Params->Values.FindRef(TEXT("property_value"));
			FString Err;
			if (!SetUProperty(CDO, PropertyName, Value, Err))
			{
				BuildErrorResponse(OutResponse, Err, TEXT("PROPERTY_SET_FAILED"));
				return;
			}

			// D99 #6: fire PostEditChangeProperty so listeners (RC handles,
			// AssetRegistry tag cache, BP-instancing graph) bust caches before
			// any subsequent cross-transport read. SetUProperty writes raw
			// memory; without this broadcast, RC HTTP READ_ACCESS observes the
			// pre-edit value via cached property handles.
			if (FProperty* Property = CDO->GetClass()->FindPropertyByName(*PropertyName))
			{
				FPropertyChangedEvent Event(Property, EPropertyChangeType::ValueSet);
				CDO->PostEditChangeProperty(Event);
			}

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("property"), PropertyName);
			Result->SetBoolField(TEXT("success"), true);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 6. set_static_mesh_properties ─────────────────────────────────────────
		void HandleSetStaticMeshProperties(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString ComponentName;
			if (!Params->TryGetStringField(TEXT("component_name"), ComponentName))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'component_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			USCS_Node* Node = FindSCSNode(Blueprint, ComponentName);
			if (!Node)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Component not found: %s"), *ComponentName),
					TEXT("COMPONENT_NOT_FOUND"));
				return;
			}
			UStaticMeshComponent* MeshComp = Cast<UStaticMeshComponent>(Node->ComponentTemplate);
			if (!MeshComp)
			{
				BuildErrorResponse(OutResponse, TEXT("Component is not a static mesh component"), TEXT("WRONG_COMPONENT_TYPE"));
				return;
			}

			FString MeshPath, MaterialPath;
			if (Params->TryGetStringField(TEXT("static_mesh"), MeshPath) && !MeshPath.IsEmpty())
			{
				// §4.5: PIE-safe asset load (D99 #3 generalization).
				if (UStaticMesh* Mesh = UEMCP::LoadAssetPIESafe<UStaticMesh>(MeshPath))
				{
					MeshComp->SetStaticMesh(Mesh);
				}
			}
			if (Params->TryGetStringField(TEXT("material"), MaterialPath) && !MaterialPath.IsEmpty())
			{
				// §4.5: PIE-safe asset load (D99 #3 generalization).
				if (UMaterialInterface* Mat = UEMCP::LoadAssetPIESafe<UMaterialInterface>(MaterialPath))
				{
					MeshComp->SetMaterial(0, Mat);
				}
			}

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("component"), ComponentName);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 7. set_physics_properties ─────────────────────────────────────────────
		void HandleSetPhysicsProperties(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString ComponentName;
			if (!Params->TryGetStringField(TEXT("component_name"), ComponentName))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'component_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			USCS_Node* Node = FindSCSNode(Blueprint, ComponentName);
			if (!Node)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Component not found: %s"), *ComponentName),
					TEXT("COMPONENT_NOT_FOUND"));
				return;
			}
			UPrimitiveComponent* PrimComp = Cast<UPrimitiveComponent>(Node->ComponentTemplate);
			if (!PrimComp)
			{
				BuildErrorResponse(OutResponse, TEXT("Component is not a primitive component"), TEXT("WRONG_COMPONENT_TYPE"));
				return;
			}

			if (Params->HasField(TEXT("simulate_physics")))
			{
				PrimComp->SetSimulatePhysics(Params->GetBoolField(TEXT("simulate_physics")));
			}
			if (Params->HasField(TEXT("mass")))
			{
				PrimComp->SetMassOverrideInKg(NAME_None, Params->GetNumberField(TEXT("mass")));
			}
			if (Params->HasField(TEXT("linear_damping")))
			{
				PrimComp->SetLinearDamping(Params->GetNumberField(TEXT("linear_damping")));
			}
			if (Params->HasField(TEXT("angular_damping")))
			{
				PrimComp->SetAngularDamping(Params->GetNumberField(TEXT("angular_damping")));
			}

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("component"), ComponentName);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 8. set_pawn_properties (per-property results, partial-success aware) ──
		void HandleSetPawnProperties(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			FString BPName;
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse, &BPName);
			if (!Blueprint) return;

			UObject* CDO = Blueprint->GeneratedClass ? Blueprint->GeneratedClass->GetDefaultObject() : nullptr;
			if (!CDO)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to get default object"), TEXT("NO_CDO"));
				return;
			}

			TSharedPtr<FJsonObject> Results = MakeShared<FJsonObject>();
			bool bAnySet = false;

			auto TrySetMapped = [&](const TCHAR* JsonField, const TCHAR* PropName)
			{
				if (!Params->HasField(JsonField)) return;
				TSharedPtr<FJsonValue> V = Params->Values.FindRef(JsonField);
				FString Err;
				TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
				if (SetUProperty(CDO, PropName, V, Err))
				{
					bAnySet = true;
					// D99 #6: per-property PostEditChangeProperty broadcast.
					if (FProperty* Property = CDO->GetClass()->FindPropertyByName(PropName))
					{
						FPropertyChangedEvent Event(Property, EPropertyChangeType::ValueSet);
						CDO->PostEditChangeProperty(Event);
					}
					Entry->SetBoolField(TEXT("success"), true);
				}
				else
				{
					Entry->SetBoolField(TEXT("success"), false);
					Entry->SetStringField(TEXT("error"), Err);
				}
				Results->SetObjectField(PropName, Entry);
			};

			TrySetMapped(TEXT("auto_possess_player"),           TEXT("AutoPossessPlayer"));
			TrySetMapped(TEXT("use_controller_rotation_yaw"),   TEXT("bUseControllerRotationYaw"));
			TrySetMapped(TEXT("use_controller_rotation_pitch"), TEXT("bUseControllerRotationPitch"));
			TrySetMapped(TEXT("use_controller_rotation_roll"),  TEXT("bUseControllerRotationRoll"));
			TrySetMapped(TEXT("can_be_damaged"),                TEXT("bCanBeDamaged"));

			if (Results->Values.Num() == 0)
			{
				BuildErrorResponse(OutResponse, TEXT("No properties specified to set"), TEXT("NO_PROPERTIES"));
				return;
			}
			if (bAnySet)
			{
				FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			}

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("blueprint"), BPName);
			Result->SetBoolField(TEXT("success"), bAnySet);
			Result->SetObjectField(TEXT("results"), Results);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 9. add_blueprint_event_node ───────────────────────────────────────────
		void HandleAddBlueprintEventNode(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString EventName;
			if (!Params->TryGetStringField(TEXT("event_name"), EventName) || EventName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'event_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));

			UEdGraph* EventGraph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!EventGraph) return;

			// Dedup: return existing event GUID if one already exists for this name.
			// An auto-placed ghost is enabled first: reused as-is it compiles to nothing.
			if (UK2Node_Event* Existing = FindExistingEventNode(EventGraph, EventName))
			{
				if (Existing->IsAutomaticallyPlacedGhostNode() && !CanStartGraphTransaction(OutResponse)) return;
				FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "EnableEvent", "Enable Blueprint event"), Existing->IsAutomaticallyPlacedGhostNode());
				if (Existing->IsAutomaticallyPlacedGhostNode()) Blueprint->Modify();
				const bool bEnabledGhost = EnsureEventNodeEnabled(Existing);
				if (bEnabledGhost)
				{
					FBlueprintEditorUtils::MarkBlueprintAsStructurallyModified(Blueprint);
				}
				TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
				Result->SetStringField(TEXT("node_id"), Existing->NodeGuid.ToString());
				Result->SetStringField(TEXT("graph_name"), EventGraph->GetName());
				Result->SetStringField(TEXT("node_class"), Existing->GetClass()->GetName());
				Result->SetArrayField(TEXT("pins"), PinsToJson(Existing));
				if (bEnabledGhost)
				{
					Result->SetBoolField(TEXT("enabled_ghost"), true);
				}
				BuildSuccessResponse(OutResponse, Result);
				return;
			}

			// Create new event node — resolve the function on the BP's generated class.
			UFunction* EventFunc = Blueprint->GeneratedClass
				? Blueprint->GeneratedClass->FindFunctionByName(*EventName)
				: nullptr;

			if (!CanStartGraphTransaction(OutResponse)) return;
			FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "AddEvent", "Add Blueprint event"));
			Blueprint->Modify();
			EventGraph->Modify();
			UK2Node_Event* EventNode = NewObject<UK2Node_Event>(EventGraph, NAME_None, RF_Transactional);
			if (!EventNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create event node"), TEXT("CREATE_FAILED"));
				return;
			}
			if (EventFunc)
			{
				EventNode->EventReference.SetFromField<UFunction>(EventFunc, /*bIsConsideredSelfContext=*/true);
			}
			else
			{
				// The event is not on the generated class (uncompiled Blueprint, or a
				// name that does not exist). Attribute it to the Blueprint's own parent
				// rather than AActor: hardcoding AActor silently produces a wrong
				// reference for every non-Actor Blueprint — UserWidget, GameplayAbility,
				// AnimInstance, or any custom base.
				UClass* OwningClass = Blueprint->ParentClass ? Blueprint->ParentClass.Get() : AActor::StaticClass();
				EventNode->EventReference.SetExternalMember(*EventName, OwningClass);
			}
			EventNode->bOverrideFunction = true;
			EventNode->NodePosX = NodePos.X;
			EventNode->NodePosY = NodePos.Y;
			EventGraph->AddNode(EventNode);
			EventNode->CreateNewGuid();
			EventNode->PostPlacedNewNode();
			EventNode->AllocateDefaultPins();

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			BuildSuccessResponse(OutResponse, NodeResultToJson(EventNode, EventGraph));
		}

		// ── 9b. Parent-chain helpers (cast / parent-call / override) ─────────────

		/**
		 * Resolve a class identifier the way a caller is likely to write it.
		 *
		 * UEMCP::ResolveClass handles paths and a U-prefix guess, but UObject
		 * class names carry NO U/A prefix ("Character", not "ACharacter"), so a
		 * caller typing the C++ spelling would fail. Strip a leading A/U before
		 * falling back to the Engine script path.
		 */
		UClass* ResolveBlueprintTargetClassByName(const FString& Identifier)
		{
			if (Identifier.IsEmpty()) return nullptr;

			TArray<FString> Candidates;
			Candidates.Add(Identifier);
			if (Identifier.Len() > 1 && (Identifier[0] == TEXT('A') || Identifier[0] == TEXT('U'))
				&& FChar::IsUpper(Identifier[1]))
			{
				Candidates.Add(Identifier.Mid(1));
			}
			if (!Identifier.Contains(TEXT("/")))
			{
				Candidates.Add(FString::Printf(TEXT("/Script/Engine.%s"), *Identifier));
			}
			for (const FString& Candidate : Candidates)
			{
				if (UClass* Resolved = UEMCP::ResolveClass(Candidate))
				{
					return Resolved;
				}
			}
			return nullptr;
		}

		/**
		 * Find a function on the Blueprint's PARENT chain, skipping anything the
		 * Blueprint declares itself.
		 *
		 * Starting the walk at ParentClass is the whole point: resolving against
		 * GeneratedClass would happily return the Blueprint's own function and
		 * produce a parent-call node that calls itself.
		 */
		UFunction* FindParentFunction(UBlueprint* Blueprint, const FString& FunctionName)
		{
			if (!Blueprint) return nullptr;
			UClass* SearchClass = Blueprint->ParentClass;
			const FName MemberName(*FunctionName);
			while (SearchClass)
			{
				if (UFunction* Found = SearchClass->FindFunctionByName(MemberName))
				{
					return Found;
				}
				for (TFieldIterator<UFunction> It(SearchClass, EFieldIteratorFlags::ExcludeSuper); It; ++It)
				{
					if (It->GetName().Equals(FunctionName, ESearchCase::IgnoreCase))
					{
						return *It;
					}
				}
				SearchClass = SearchClass->GetSuperClass();
			}
			return nullptr;
		}

		// ── 9c. add_blueprint_cast_node ──────────────────────────────────────────
		void HandleAddBlueprintCastNode(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString TargetClassName;
			if (!Params->TryGetStringField(TEXT("target_class"), TargetClassName) || TargetClassName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'target_class' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			UClass* TargetClass = ResolveBlueprintTargetClassByName(TargetClassName);
			if (!TargetClass)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Cast target class not found: %s. Blueprint classes need the _C suffix (e.g. /Game/Blueprints/BP_Foo.BP_Foo_C)."), *TargetClassName),
					TEXT("CLASS_NOT_FOUND"));
				return;
			}

			UEdGraph* Graph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!Graph) return;

			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));
			bool bPure = false;
			Params->TryGetBoolField(TEXT("pure"), bPure);

			UK2Node_DynamicCast* CastNode = NewObject<UK2Node_DynamicCast>(Graph, NAME_None, RF_Transactional);
			if (!CastNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create cast node"), TEXT("CREATE_FAILED"));
				return;
			}
			CastNode->TargetType = TargetClass;
			CastNode->SetPurity(bPure);
			CastNode->NodePosX = NodePos.X;
			CastNode->NodePosY = NodePos.Y;
			Graph->AddNode(CastNode);
			CastNode->CreateNewGuid();
			CastNode->PostPlacedNewNode();
			CastNode->AllocateDefaultPins();

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);

			TSharedPtr<FJsonObject> Result = NodeResultToJson(CastNode, Graph);
			Result->SetStringField(TEXT("target_class"), TargetClass->GetPathName());
			Result->SetBoolField(TEXT("pure"), bPure);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 9d. add_blueprint_parent_function_call ───────────────────────────────
		void HandleAddBlueprintParentFunctionCall(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString FunctionName;
			if (!Params->TryGetStringField(TEXT("function_name"), FunctionName) || FunctionName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'function_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			UFunction* ParentFunction = FindParentFunction(Blueprint, FunctionName);
			if (!ParentFunction)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("No parent function '%s' on the parent chain of %s (parent: %s)"),
						*FunctionName, *Blueprint->GetName(),
						Blueprint->ParentClass ? *Blueprint->ParentClass->GetName() : TEXT("none")),
					TEXT("PARENT_FUNCTION_NOT_FOUND"));
				return;
			}

			UEdGraph* Graph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!Graph) return;

			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));

			UK2Node_CallParentFunction* CallNode = NewObject<UK2Node_CallParentFunction>(Graph, NAME_None, RF_Transactional);
			if (!CallNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create parent-call node"), TEXT("CREATE_FAILED"));
				return;
			}
			CallNode->SetFromFunction(ParentFunction);
			CallNode->NodePosX = NodePos.X;
			CallNode->NodePosY = NodePos.Y;
			Graph->AddNode(CallNode);
			CallNode->CreateNewGuid();
			CallNode->PostPlacedNewNode();
			CallNode->AllocateDefaultPins();

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);

			TSharedPtr<FJsonObject> Result = NodeResultToJson(CallNode, Graph);
			Result->SetStringField(TEXT("parent_class"),
				ParentFunction->GetOwnerClass() ? ParentFunction->GetOwnerClass()->GetPathName() : TEXT(""));
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 9e. override_blueprint_parent_member ─────────────────────────────────
		void HandleOverrideBlueprintParentMember(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString MemberName;
			if (!Params->TryGetStringField(TEXT("member_name"), MemberName) || MemberName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'member_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			UFunction* ParentFunction = FindParentFunction(Blueprint, MemberName);
			if (!ParentFunction)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("No inherited member '%s' on the parent chain of %s (parent: %s)"),
						*MemberName, *Blueprint->GetName(),
						Blueprint->ParentClass ? *Blueprint->ParentClass->GetName() : TEXT("none")),
					TEXT("PARENT_MEMBER_NOT_FOUND"));
				return;
			}

			UClass* OwnerClass = ParentFunction->GetOwnerClass();

			// Events (BlueprintImplementableEvent / BlueprintNativeEvent) override as
			// an event node; everything else overrides as a function graph. This is a
			// flag-based read of what the editor's Override list offers.
			if (ParentFunction->HasAnyFunctionFlags(FUNC_BlueprintEvent))
			{
				UEdGraph* EventGraph = FBlueprintEditorUtils::FindEventGraph(Blueprint);
				if (!EventGraph)
				{
					BuildErrorResponse(OutResponse, TEXT("Blueprint has no event graph"), TEXT("NO_GRAPH"));
					return;
				}
				if (UK2Node_Event* Existing = FindExistingEventNode(EventGraph, MemberName))
				{
					const bool bEnabledGhost = EnsureEventNodeEnabled(Existing);
					if (bEnabledGhost)
					{
						FBlueprintEditorUtils::MarkBlueprintAsStructurallyModified(Blueprint);
					}
					TSharedPtr<FJsonObject> Result = NodeResultToJson(Existing, EventGraph);
					Result->SetStringField(TEXT("member_kind"), TEXT("event"));
					Result->SetBoolField(TEXT("already_present"), true);
					if (bEnabledGhost)
					{
						Result->SetBoolField(TEXT("enabled_ghost"), true);
					}
					BuildSuccessResponse(OutResponse, Result);
					return;
				}

				const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));
				UK2Node_Event* EventNode = NewObject<UK2Node_Event>(EventGraph, NAME_None, RF_Transactional);
				if (!EventNode)
				{
					BuildErrorResponse(OutResponse, TEXT("Failed to create event node"), TEXT("CREATE_FAILED"));
					return;
				}
				// Bind to the function we actually found on the parent chain, so the
				// override points at its real declaring class.
				EventNode->EventReference.SetFromField<UFunction>(ParentFunction, /*bIsConsideredSelfContext=*/false);
				EventNode->bOverrideFunction = true;
				EventNode->NodePosX = NodePos.X;
				EventNode->NodePosY = NodePos.Y;
				EventGraph->AddNode(EventNode);
				EventNode->CreateNewGuid();
				EventNode->PostPlacedNewNode();
				EventNode->AllocateDefaultPins();

				FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);

				TSharedPtr<FJsonObject> Result = NodeResultToJson(EventNode, EventGraph);
				Result->SetStringField(TEXT("member_kind"), TEXT("event"));
				Result->SetStringField(TEXT("parent_class"), OwnerClass ? OwnerClass->GetPathName() : TEXT(""));
				Result->SetBoolField(TEXT("already_present"), false);
				BuildSuccessResponse(OutResponse, Result);
				return;
			}

			// Function override — refuse the ones the editor would not offer, rather
			// than creating a graph that can never compile.
			if (ParentFunction->HasAnyFunctionFlags(FUNC_Static | FUNC_Final | FUNC_Private))
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Member '%s' is static, final or private and cannot be overridden"), *MemberName),
					TEXT("NOT_OVERRIDABLE"));
				return;
			}

			if (UEdGraph* ExistingGraph = FindFunctionGraphByName(Blueprint, MemberName))
			{
				TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
				Result->SetStringField(TEXT("graph_name"), ExistingGraph->GetName());
				Result->SetStringField(TEXT("member_kind"), TEXT("function"));
				Result->SetBoolField(TEXT("already_present"), true);
				BuildSuccessResponse(OutResponse, Result);
				return;
			}

			UEdGraph* NewGraph = FBlueprintEditorUtils::CreateNewGraph(
				Blueprint, FName(*MemberName), UEdGraph::StaticClass(), UEdGraphSchema_K2::StaticClass());
			if (!NewGraph)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create override function graph"), TEXT("CREATE_FAILED"));
				return;
			}
			// Signature comes from the parent's UFunction, which is what makes the
			// graph an override rather than a new same-named function.
			// AddFunctionGraph already marks the Blueprint structurally modified, which
			// is the stronger notification — no MarkBlueprintAsModified needed here.
			FBlueprintEditorUtils::AddFunctionGraph<UFunction>(Blueprint, NewGraph, /*bIsUserCreated=*/false, ParentFunction);

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("graph_name"), NewGraph->GetName());
			Result->SetStringField(TEXT("member_kind"), TEXT("function"));
			Result->SetStringField(TEXT("parent_class"), OwnerClass ? OwnerClass->GetPathName() : TEXT(""));
			Result->SetBoolField(TEXT("already_present"), false);
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 10. add_blueprint_function_node ───────────────────────────────────────
		void HandleAddBlueprintFunctionNode(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString FunctionName;
			if (!Params->TryGetStringField(TEXT("function_name"), FunctionName) || FunctionName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'function_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));
			FString Target;
			Params->TryGetStringField(TEXT("target"), Target);

			UEdGraph* EventGraph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!EventGraph) return;

			UClass* SearchClass = Blueprint->GeneratedClass.Get();
			if (Params->HasField(TEXT("target")))
			{
				SearchClass = ResolveBlueprintTargetClassByName(Target);
				if (!SearchClass)
				{
					BuildErrorResponse(OutResponse, FString::Printf(TEXT("Unknown target class '%s'"), *Target),
						TEXT("TARGET_CLASS_NOT_FOUND"));
					return;
				}
			}
			UFunction* Function = nullptr;
			while (SearchClass && !Function)
			{
				Function = SearchClass->FindFunctionByName(*FunctionName);
				if (!Function)
				{
					for (TFieldIterator<UFunction> It(SearchClass); It; ++It)
					{
						if (It->GetName().Equals(FunctionName, ESearchCase::IgnoreCase))
						{
							Function = *It;
							break;
						}
					}
				}
				SearchClass = SearchClass->GetSuperClass();
			}

			if (!Function)
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Function not found: %s in target %s"),
						*FunctionName, Target.IsEmpty() ? TEXT("Blueprint") : *Target),
					TEXT("FUNCTION_NOT_FOUND"));
				return;
			}

			if (!CanStartGraphTransaction(OutResponse)) return;
			UK2Node_CallFunction* FuncNode = NewObject<UK2Node_CallFunction>(EventGraph, NAME_None, RF_Transactional);
			if (!FuncNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create function call node"), TEXT("CREATE_FAILED"));
				return;
			}
			FuncNode->FunctionReference.SetExternalMember(Function->GetFName(), Function->GetOwnerClass());
			FuncNode->NodePosX = NodePos.X;
			FuncNode->NodePosY = NodePos.Y;
			if (!PublishWriterNode(FuncNode, Blueprint, EventGraph, Params, OutResponse)) return;
			TSharedPtr<FJsonObject> Result = NodeResultToJson(FuncNode, EventGraph);
			Result->SetStringField(TEXT("resolved_function"), Function->GetPathName());
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 11. add_blueprint_variable ────────────────────────────────────────────
		void HandleAddBlueprintVariable(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString VarName, VarType;
			if (!Params->TryGetStringField(TEXT("variable_name"), VarName) || VarName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'variable_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!Params->TryGetStringField(TEXT("variable_type"), VarType) || VarType.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'variable_type' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			bool bExposed = false;
			if (Params->HasField(TEXT("is_exposed")))
			{
				bExposed = Params->GetBoolField(TEXT("is_exposed"));
			}

			FEdGraphPinType PinType;
			if (VarType == TEXT("Boolean"))
			{
				PinType.PinCategory = UEdGraphSchema_K2::PC_Boolean;
			}
			else if (VarType == TEXT("Integer") || VarType == TEXT("Int"))
			{
				PinType.PinCategory = UEdGraphSchema_K2::PC_Int;
			}
			else if (VarType == TEXT("Float"))
			{
				PinType.PinCategory = UEdGraphSchema_K2::PC_Real;
				PinType.PinSubCategory = UEdGraphSchema_K2::PC_Float;
			}
			else if (VarType == TEXT("String"))
			{
				PinType.PinCategory = UEdGraphSchema_K2::PC_String;
			}
			else if (VarType == TEXT("Vector"))
			{
				PinType.PinCategory = UEdGraphSchema_K2::PC_Struct;
				PinType.PinSubCategoryObject = TBaseStructure<FVector>::Get();
			}
			else
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Unsupported variable type: %s"), *VarType),
					TEXT("UNSUPPORTED_TYPE"));
				return;
			}

			if (!CanStartGraphTransaction(OutResponse)) return;
			FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "AddVariable", "Add Blueprint variable"));
			if (!FBlueprintEditorUtils::AddMemberVariable(Blueprint, FName(*VarName), PinType))
			{
				Transaction.Cancel();
				BuildErrorResponse(OutResponse, TEXT("Cannot add the requested member variable"), TEXT("VARIABLE_NOT_ADDED"));
				return;
			}

			if (bExposed)
			{
				for (FBPVariableDescription& Var : Blueprint->NewVariables)
				{
					if (Var.VarName == FName(*VarName))
					{
						Var.PropertyFlags |= CPF_Edit;
						break;
					}
				}
			}

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("variable_name"), VarName);
			Result->SetStringField(TEXT("variable_type"), VarType);
			BuildSuccessResponse(OutResponse, Result);
		}

		void HandleAddBlueprintFunctionGraph(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString FunctionName;
			if (!Params->TryGetStringField(TEXT("function_name"), FunctionName) || FunctionName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'function_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			if (UEdGraph* Existing = FindGraphByName(Blueprint, FunctionName))
			{
				if (!Blueprint->FunctionGraphs.Contains(Existing) || !Existing->GetSchema() ||
					Existing->GetSchema()->GetGraphType(Existing) != GT_Function)
				{
					BuildErrorResponse(OutResponse, FString::Printf(TEXT("'%s' already names a non-function graph"), *Existing->GetName()),
						TEXT("GRAPH_KIND_MISMATCH"));
					return;
				}
				TArray<UK2Node_FunctionEntry*> EntryNodes;
				Existing->GetNodesOfClass<UK2Node_FunctionEntry>(EntryNodes);
				if (EntryNodes.Num() != 1)
				{
					BuildErrorResponse(OutResponse, FString::Printf(TEXT("Function graph '%s' requires exactly one entry node"), *Existing->GetName()),
						TEXT("INVALID_FUNCTION_ENTRY"));
					return;
				}
				TSharedPtr<FJsonObject> Result = NodeResultToJson(EntryNodes[0], Existing);
				Result->SetStringField(TEXT("function_name"), FunctionName);
				Result->SetStringField(TEXT("graph_name"), Existing->GetName());
				Result->SetBoolField(TEXT("created"), false);
				BuildSuccessResponse(OutResponse, Result);
				return;
			}

			UEdGraph* FunctionGraph = FBlueprintEditorUtils::CreateNewGraph(
				Blueprint,
				FName(*FunctionName),
				UEdGraph::StaticClass(),
				UEdGraphSchema_K2::StaticClass());
			if (!FunctionGraph)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create function graph"), TEXT("CREATE_FAILED"));
				return;
			}
			FBlueprintEditorUtils::AddFunctionGraph<UClass>(Blueprint, FunctionGraph, false, nullptr);

			TArray<UK2Node_FunctionEntry*> EntryNodes;
			FunctionGraph->GetNodesOfClass<UK2Node_FunctionEntry>(EntryNodes);
			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);

			TSharedPtr<FJsonObject> Result = EntryNodes.Num() > 0
				? NodeResultToJson(EntryNodes[0], FunctionGraph)
				: MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("function_name"), FunctionName);
			Result->SetStringField(TEXT("graph_name"), FunctionGraph->GetName());
			Result->SetBoolField(TEXT("created"), true);
			BuildSuccessResponse(OutResponse, Result);
		}

		void HandleAddBlueprintVariableGetNode(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString VarName;
			if (!Params->TryGetStringField(TEXT("variable_name"), VarName) || VarName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'variable_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!HasBlueprintMemberVariable(Blueprint, VarName))
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Blueprint member variable not found: %s"), *VarName),
					TEXT("VARIABLE_NOT_FOUND"));
				return;
			}
			UEdGraph* Graph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!Graph) return;
			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));

			if (!CanStartGraphTransaction(OutResponse)) return;
			FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "AddGetter", "Add Blueprint variable getter"));
			Blueprint->Modify();
			Graph->Modify();
			UK2Node_VariableGet* GetNode = NewObject<UK2Node_VariableGet>(Graph, NAME_None, RF_Transactional);
			if (!GetNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create variable get node"), TEXT("CREATE_FAILED"));
				return;
			}
			GetNode->VariableReference.SetSelfMember(FName(*VarName));
			GetNode->NodePosX = NodePos.X;
			GetNode->NodePosY = NodePos.Y;
			Graph->AddNode(GetNode);
			GetNode->CreateNewGuid();
			GetNode->PostPlacedNewNode();
			GetNode->AllocateDefaultPins();
			GetNode->ReconstructNode();

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			BuildSuccessResponse(OutResponse, NodeResultToJson(GetNode, Graph));
		}

		void HandleAddBlueprintVariableSetNode(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString VarName;
			if (!Params->TryGetStringField(TEXT("variable_name"), VarName) || VarName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'variable_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!HasBlueprintMemberVariable(Blueprint, VarName))
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Blueprint member variable not found: %s"), *VarName),
					TEXT("VARIABLE_NOT_FOUND"));
				return;
			}
			UEdGraph* Graph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!Graph) return;
			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));

			if (!CanStartGraphTransaction(OutResponse)) return;
			UK2Node_VariableSet* SetNode = NewObject<UK2Node_VariableSet>(Graph, NAME_None, RF_Transactional);
			if (!SetNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create variable set node"), TEXT("CREATE_FAILED"));
				return;
			}
			SetNode->VariableReference.SetSelfMember(FName(*VarName));
			SetNode->NodePosX = NodePos.X;
			SetNode->NodePosY = NodePos.Y;
			if (!PublishWriterNode(SetNode, Blueprint, Graph, Params, OutResponse)) return;
			BuildSuccessResponse(OutResponse, NodeResultToJson(SetNode, Graph));
		}

		void HandleAddBlueprintVariableAssignment(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString TargetVarName;
			if (!Params->TryGetStringField(TEXT("target_variable"), TargetVarName) || TargetVarName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'target_variable' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (!HasBlueprintMemberVariable(Blueprint, TargetVarName))
			{
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Blueprint member variable not found: %s"), *TargetVarName),
					TEXT("VARIABLE_NOT_FOUND"));
				return;
			}

			const TSharedPtr<FJsonObject>* Assignment = nullptr;
			if (!Params->TryGetObjectField(TEXT("assignment"), Assignment) || !Assignment || !Assignment->IsValid())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'assignment' object"), TEXT("MISSING_PARAMS"));
				return;
			}
			FString AssignmentKind;
			if (!(*Assignment)->TryGetStringField(TEXT("kind"), AssignmentKind) || AssignmentKind.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing assignment.kind"), TEXT("MISSING_PARAMS"));
				return;
			}

			FString SourceVarName;
			if (AssignmentKind.Equals(TEXT("variable"), ESearchCase::IgnoreCase))
			{
				if (!(*Assignment)->TryGetStringField(TEXT("source_variable"), SourceVarName) || SourceVarName.IsEmpty())
				{
					BuildErrorResponse(OutResponse, TEXT("Variable assignment requires assignment.source_variable"), TEXT("MISSING_PARAMS"));
					return;
				}
				if (!HasBlueprintMemberVariable(Blueprint, SourceVarName))
				{
					BuildErrorResponse(OutResponse,
						FString::Printf(TEXT("Blueprint member variable not found: %s"), *SourceVarName),
						TEXT("VARIABLE_NOT_FOUND"));
					return;
				}
			}
			else if (!AssignmentKind.Equals(TEXT("literal"), ESearchCase::IgnoreCase))
			{
				TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
				TArray<TSharedPtr<FJsonValue>> Allowed;
				Allowed.Add(MakeShared<FJsonValueString>(TEXT("literal")));
				Allowed.Add(MakeShared<FJsonValueString>(TEXT("variable")));
				Detail->SetArrayField(TEXT("allowed_values"), Allowed);
				Detail->SetStringField(TEXT("provided"), AssignmentKind);
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Unsupported assignment kind '%s'"), *AssignmentKind),
					TEXT("UNSUPPORTED_ASSIGNMENT_KIND"),
					Detail);
				return;
			}

			UEdGraph* Graph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!Graph) return;
			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));

			const bool bWasDirty = Blueprint->GetOutermost()->IsDirty();
			const auto PriorStatus = Blueprint->Status;
			if (!CanStartGraphTransaction(OutResponse)) return;
			FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "VariableAssignment", "Assign Blueprint variable"));
			Blueprint->Modify();
			Graph->Modify();
			UK2Node_VariableSet* SetNode = NewObject<UK2Node_VariableSet>(Graph, NAME_None, RF_Transactional);
			if (!SetNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create variable set node"), TEXT("CREATE_FAILED"));
				return;
			}
			SetNode->VariableReference.SetSelfMember(FName(*TargetVarName));
			SetNode->NodePosX = NodePos.X;
			SetNode->NodePosY = NodePos.Y;
			Graph->AddNode(SetNode);
			SetNode->CreateNewGuid();
			SetNode->PostPlacedNewNode();
			SetNode->AllocateDefaultPins();
			SetNode->ReconstructNode();

			UK2Node_VariableGet* GetNode = nullptr;
			TArray<TSharedPtr<FJsonValue>> Links;
			struct FGhostState
			{
				UEdGraphNode* Node;
				FString Comment;
				bool bBubbleVisible;
			};
			TArray<FGhostState> Ghosts;
			auto Rollback = [&]()
			{
				RemoveCreatedAssignmentNodes(Blueprint, SetNode, GetNode);
				for (const FGhostState& Ghost : Ghosts)
				{
					Ghost.Node->SetEnabledState(ENodeEnabledState::Disabled, false);
					Ghost.Node->NodeComment = Ghost.Comment;
					Ghost.Node->bCommentBubbleVisible = Ghost.bBubbleVisible;
				}
				Blueprint->Status = PriorStatus;
				Transaction.Cancel();
				Blueprint->GetOutermost()->SetDirtyFlag(bWasDirty);
			};


			UEdGraphPin* TargetValuePin = FindPin(SetNode, TargetVarName, EGPD_Input);
			if (!TargetValuePin)
			{
				Rollback();
				BuildErrorResponse(OutResponse, TEXT("Failed to resolve target variable input pin"), TEXT("PIN_NOT_FOUND"));
				return;
			}

			if (AssignmentKind.Equals(TEXT("literal"), ESearchCase::IgnoreCase))
			{
				TSharedPtr<FJsonValue> LiteralValue = (*Assignment)->TryGetField(TEXT("value"));
				if (!TryApplyLiteralAssignmentDefault(TargetValuePin, LiteralValue, OutResponse))
				{
					Rollback();
					return;
				}
			}
			else
			{
				GetNode = NewObject<UK2Node_VariableGet>(Graph, NAME_None, RF_Transactional);
				if (!GetNode)
				{
					Rollback();
					BuildErrorResponse(OutResponse, TEXT("Failed to create variable get node"), TEXT("CREATE_FAILED"));
					return;
				}
				GetNode->VariableReference.SetSelfMember(FName(*SourceVarName));
				GetNode->NodePosX = NodePos.X - 240;
				GetNode->NodePosY = NodePos.Y;
				Graph->AddNode(GetNode);
				GetNode->CreateNewGuid();
				GetNode->PostPlacedNewNode();
				GetNode->AllocateDefaultPins();
				GetNode->ReconstructNode();

				UEdGraphPin* SourceValuePin = FindPin(GetNode, SourceVarName, EGPD_Output);
				if (!TryLinkPins(Graph, SourceValuePin, TargetValuePin, OutResponse, true))
				{
					Rollback();
					return;
				}
				Links.Add(MakeShared<FJsonValueObject>(LinkToJson(TEXT("value"), GetNode, SourceValuePin, SetNode, TargetValuePin)));
			}

			const TSharedPtr<FJsonObject>* ExecFrom = nullptr;
			if (Params->TryGetObjectField(TEXT("exec_from"), ExecFrom) && ExecFrom && ExecFrom->IsValid())
			{
				FString SourceNodeId, SourcePinName;
				if (!(*ExecFrom)->TryGetStringField(TEXT("node_id"), SourceNodeId)
					|| !(*ExecFrom)->TryGetStringField(TEXT("pin"), SourcePinName)
					|| SourceNodeId.IsEmpty()
					|| SourcePinName.IsEmpty())
				{
					Rollback();
					BuildErrorResponse(OutResponse, TEXT("exec_from requires node_id and pin"), TEXT("MISSING_PARAMS"));
					return;
				}

				UEdGraphNode* SourceExecNode = FindNodeByGuid(Graph, SourceNodeId);
				if (!SourceExecNode)
				{
					Rollback();
					BuildErrorResponse(OutResponse, TEXT("exec_from node not found"), TEXT("NODE_NOT_FOUND"));
					return;
				}

				UEdGraphPin* SourceExecPin = FindPin(SourceExecNode, SourcePinName, EGPD_Output);
				UEdGraphPin* TargetExecPin = FindPin(SetNode, TEXT("execute"), EGPD_Input);
				// MakeLinkTo recursively enables connected auto-placed ghost nodes.
				if (SourceExecNode->IsAutomaticallyPlacedGhostNode())
				{
					for (UEdGraphNode* Node : Graph->Nodes)
						if (Node && Node->IsAutomaticallyPlacedGhostNode())
							Ghosts.Add({Node, Node->NodeComment, bool(Node->bCommentBubbleVisible)});
				}
				if (!TryLinkPins(Graph, SourceExecPin, TargetExecPin, OutResponse, true))
				{
					Rollback();
					return;
				}
				Links.Add(MakeShared<FJsonValueObject>(LinkToJson(TEXT("exec"), SourceExecNode, SourceExecPin, SetNode, TargetExecPin)));
			}

			bool bCompile = false;
			Params->TryGetBoolField(TEXT("compile"), bCompile);
			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			TSharedPtr<FJsonObject> CompileResult;
			bool bCompiledOk = false;
			if (bCompile)
			{
				CompileResult = BuildBlueprintCompileDiagnosticResult(Blueprint, Blueprint->GetName(), /*bSkipSave=*/true);
				CompileResult->TryGetBoolField(TEXT("compiled_ok"), bCompiledOk);
			}

			TArray<TSharedPtr<FJsonValue>> Nodes;
			if (GetNode)
			{
				Nodes.Add(MakeShared<FJsonValueObject>(NodeResultToJsonWithRole(TEXT("get"), GetNode, Graph)));
			}
			Nodes.Add(MakeShared<FJsonValueObject>(NodeResultToJsonWithRole(TEXT("set"), SetNode, Graph)));

			TArray<TSharedPtr<FJsonValue>> Pins;
			if (GetNode)
			{
				UEdGraphPin* SourceValuePin = FindPin(GetNode, SourceVarName, EGPD_Output);
				Pins.Add(MakeShared<FJsonValueObject>(PinToJsonWithRole(TEXT("source_value"), SourceValuePin)));
			}
			Pins.Add(MakeShared<FJsonValueObject>(PinToJsonWithRole(TEXT("target_value"), TargetValuePin)));
			if (UEdGraphPin* TargetExecPin = FindPin(SetNode, TEXT("execute"), EGPD_Input))
			{
				Pins.Add(MakeShared<FJsonValueObject>(PinToJsonWithRole(TEXT("exec_in"), TargetExecPin)));
			}

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("graph_name"), Graph->GetName());
			Result->SetStringField(TEXT("target_variable"), TargetVarName);
			Result->SetStringField(TEXT("assignment_kind"), AssignmentKind.ToLower());
			if (!SourceVarName.IsEmpty())
			{
				Result->SetStringField(TEXT("source_variable"), SourceVarName);
			}
			Result->SetArrayField(TEXT("nodes"), Nodes);
			Result->SetArrayField(TEXT("pins"), Pins);
			Result->SetArrayField(TEXT("links"), Links);
			Result->SetBoolField(TEXT("requires_compile"), !bCompile || !bCompiledOk);
			Result->SetBoolField(TEXT("compiled"), bCompile && bCompiledOk);
			if (CompileResult.IsValid())
			{
				Result->SetBoolField(TEXT("compiled_ok"), bCompiledOk);
				Result->SetObjectField(TEXT("compile"), CompileResult);
			}
			if (bCompile && !bCompiledOk)
			{
				// Same contract as add_blueprint_timer: a call whose compile failed
				// leaves nothing behind and says so, instead of reporting success.
				Rollback();
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Blueprint compile failed after adding an assignment to %s"), *TargetVarName),
					TEXT("COMPILE_FAILED"),
					Result);
				return;
			}
			BuildSuccessResponse(OutResponse, Result);
		}

		void HandleAddBlueprintTimer(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			FString BPName;
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse, &BPName);
			if (!Blueprint) return;

			FString CallbackFunction;
			if (!Params->TryGetStringField(TEXT("callback_function"), CallbackFunction) || CallbackFunction.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'callback_function' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			double Interval = 0.0;
			if (!Params->TryGetNumberField(TEXT("interval"), Interval) || Interval <= 0.0)
			{
				BuildErrorResponse(OutResponse, TEXT("'interval' must be a positive number"), TEXT("INVALID_INTERVAL"));
				return;
			}

			bool bLooping = true;
			Params->TryGetBoolField(TEXT("looping"), bLooping);
			bool bCreateCallbackGraph = true;
			Params->TryGetBoolField(TEXT("create_callback_graph"), bCreateCallbackGraph);
			bool bInsertOnBeginPlay = true;
			Params->TryGetBoolField(TEXT("insert_on_begin_play"), bInsertOnBeginPlay);
			bool bCompile = false;
			Params->TryGetBoolField(TEXT("compile"), bCompile);

			UEdGraph* EventGraph = FBlueprintEditorUtils::FindEventGraph(Blueprint);
			if (!EventGraph)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to get event graph"), TEXT("NO_GRAPH"));
				return;
			}

			bool bFunctionGraphCreated = false;
			UEdGraph* CallbackGraph = ResolveOrCreateFunctionGraph(
				Blueprint,
				CallbackFunction,
				bCreateCallbackGraph,
				bFunctionGraphCreated,
				OutResponse);
			if (!CallbackGraph) return;

			UFunction* TimerFunction = ResolveK2SetTimerFunction();
			if (!TimerFunction)
			{
				RollbackTimerAuthoring(Blueprint, CallbackGraph, bFunctionGraphCreated, nullptr, false, nullptr, nullptr);
				BuildErrorResponse(OutResponse,
					TEXT("UKismetSystemLibrary::K2_SetTimer was not found"),
					TEXT("TIMER_FUNCTION_NOT_FOUND"));
				return;
			}

			UK2Node_CallFunction* TimerNode = NewObject<UK2Node_CallFunction>(EventGraph, NAME_None, RF_Transactional);
			if (!TimerNode)
			{
				RollbackTimerAuthoring(Blueprint, CallbackGraph, bFunctionGraphCreated, nullptr, false, nullptr, nullptr);
				BuildErrorResponse(OutResponse, TEXT("Failed to create SetTimer function call node"), TEXT("CREATE_FAILED"));
				return;
			}
			TimerNode->FunctionReference.SetExternalMember(TimerFunction->GetFName(), TimerFunction->GetOwnerClass());
			TimerNode->NodePosX = 320;
			TimerNode->NodePosY = 0;
			EventGraph->AddNode(TimerNode);
			TimerNode->CreateNewGuid();
			TimerNode->PostPlacedNewNode();
			TimerNode->AllocateDefaultPins();
			TimerNode->ReconstructNode();

			SetStringPinDefault(TimerNode, { TEXT("FunctionName"), TEXT("Function Name") }, CallbackFunction);
			SetNumberPinDefault(TimerNode, { TEXT("Time"), TEXT("Interval") }, Interval);
			SetBoolPinDefault(TimerNode, { TEXT("bLooping"), TEXT("Looping") }, bLooping);

			TArray<TSharedPtr<FJsonValue>> Links;
			TArray<TSharedPtr<FJsonValue>> Nodes;
			UK2Node_Event* BeginPlayNode = nullptr;
			UK2Node_Self* SelfNode = nullptr;
			bool bBeginPlayCreated = false;
			bool bEnabledGhost = false;

			UEdGraphPin* ObjectPin = FindInputPinByNames(TimerNode, { TEXT("Object") });
			if (ObjectPin)
			{
				SelfNode = NewObject<UK2Node_Self>(EventGraph, NAME_None, RF_Transactional);
				if (!SelfNode)
				{
					RollbackTimerAuthoring(Blueprint, CallbackGraph, bFunctionGraphCreated, nullptr, false, nullptr, TimerNode);
					BuildErrorResponse(OutResponse, TEXT("Failed to create Self node for timer object"), TEXT("CREATE_FAILED"));
					return;
				}
				SelfNode->NodePosX = 80;
				SelfNode->NodePosY = 120;
				EventGraph->AddNode(SelfNode);
				SelfNode->CreateNewGuid();
				SelfNode->PostPlacedNewNode();
				SelfNode->AllocateDefaultPins();

				UEdGraphPin* SelfPin = FindFirstNonExecPin(SelfNode, EGPD_Output);
				if (!TryLinkPins(EventGraph, SelfPin, ObjectPin, OutResponse))
				{
					RollbackTimerAuthoring(Blueprint, CallbackGraph, bFunctionGraphCreated, nullptr, false, SelfNode, TimerNode);
					return;
				}
				Links.Add(MakeShared<FJsonValueObject>(LinkToJson(TEXT("timer_object"), SelfNode, SelfPin, TimerNode, ObjectPin)));
			}

			if (bInsertOnBeginPlay)
			{
				BeginPlayNode = FindOrCreateReceiveBeginPlay(Blueprint, EventGraph, bBeginPlayCreated, OutResponse);
				if (!BeginPlayNode)
				{
					RollbackTimerAuthoring(Blueprint, CallbackGraph, bFunctionGraphCreated, BeginPlayNode, bBeginPlayCreated, SelfNode, TimerNode);
					return;
				}
				UEdGraphPin* SourceExecPin = FindPin(BeginPlayNode, TEXT("then"), EGPD_Output);
				UEdGraphPin* TargetExecPin = FindPin(TimerNode, TEXT("execute"), EGPD_Input);
				// MakeLinkTo enables a connected ghost after the schema accepts the link.
				const bool bWasGhost = BeginPlayNode->IsAutomaticallyPlacedGhostNode();
				if (!TryLinkPins(EventGraph, SourceExecPin, TargetExecPin, OutResponse))
				{
					RollbackTimerAuthoring(Blueprint, CallbackGraph, bFunctionGraphCreated, BeginPlayNode, bBeginPlayCreated, SelfNode, TimerNode);
					return;
				}
				bEnabledGhost = bWasGhost && BeginPlayNode->IsNodeEnabled();
				Links.Add(MakeShared<FJsonValueObject>(LinkToJson(TEXT("exec"), BeginPlayNode, SourceExecPin, TimerNode, TargetExecPin)));
				Nodes.Add(MakeShared<FJsonValueObject>(NodeResultToJsonWithRole(TEXT("begin_play"), BeginPlayNode, EventGraph)));
			}

			if (SelfNode)
			{
				Nodes.Add(MakeShared<FJsonValueObject>(NodeResultToJsonWithRole(TEXT("self"), SelfNode, EventGraph)));
			}
			Nodes.Add(MakeShared<FJsonValueObject>(NodeResultToJsonWithRole(TEXT("timer"), TimerNode, EventGraph)));

			TArray<UK2Node_FunctionEntry*> EntryNodes;
			CallbackGraph->GetNodesOfClass<UK2Node_FunctionEntry>(EntryNodes);
			if (EntryNodes.Num() > 0)
			{
				Nodes.Add(MakeShared<FJsonValueObject>(NodeResultToJsonWithRole(TEXT("callback_entry"), EntryNodes[0], CallbackGraph)));
			}

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			if (bEnabledGhost)
			{
				// Enabling an event changes the class layout (the compiler adds a stub), so a
				// structural mark is the honest one; the compile below picks it up.
				FBlueprintEditorUtils::MarkBlueprintAsStructurallyModified(Blueprint);
			}

			TSharedPtr<FJsonObject> CompileResult;
			bool bCompiledOk = false;
			if (bCompile)
			{
				CompileResult = BuildBlueprintCompileDiagnosticResult(Blueprint, Blueprint->GetName());
				CompileResult->TryGetBoolField(TEXT("compiled_ok"), bCompiledOk);
			}

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("blueprint_name"), BPName);
			Result->SetStringField(TEXT("callback_function"), CallbackFunction);
			Result->SetStringField(TEXT("event_graph_name"), EventGraph->GetName());
			Result->SetStringField(TEXT("callback_graph_name"), CallbackGraph->GetName());
			if (BeginPlayNode)
			{
				Result->SetStringField(TEXT("begin_play_node_id"), BeginPlayNode->NodeGuid.ToString());
			}
			if (bEnabledGhost)
			{
				Result->SetBoolField(TEXT("enabled_ghost"), true);
			}
			Result->SetStringField(TEXT("timer_node_id"), TimerNode->NodeGuid.ToString());
			if (SelfNode)
			{
				Result->SetStringField(TEXT("self_node_id"), SelfNode->NodeGuid.ToString());
			}
			Result->SetBoolField(TEXT("function_graph_created"), bFunctionGraphCreated);
			Result->SetBoolField(TEXT("requires_compile"), !bCompile || !bCompiledOk);
			Result->SetBoolField(TEXT("compiled"), bCompile && bCompiledOk);
			Result->SetArrayField(TEXT("nodes"), Nodes);
			Result->SetArrayField(TEXT("links"), Links);
			if (CompileResult.IsValid())
			{
				Result->SetBoolField(TEXT("compiled_ok"), bCompiledOk);
				Result->SetObjectField(TEXT("compile"), CompileResult);
			}
			if (bCompile && !bCompiledOk)
			{
				RollbackTimerAuthoring(Blueprint, CallbackGraph, bFunctionGraphCreated, BeginPlayNode, bBeginPlayCreated, SelfNode, TimerNode);
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Blueprint compile failed after adding timer: %s"), *BPName),
					TEXT("COMPILE_FAILED"),
					Result);
				return;
			}

			BuildSuccessResponse(OutResponse, Result);
		}

		void HandleAddBlueprintControlNode(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString NodeKind;
			if (!Params->TryGetStringField(TEXT("node_kind"), NodeKind) || NodeKind.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'node_kind' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			UEdGraph* Graph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!Graph) return;
			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));

			UEdGraphNode* Node = nullptr;
			if (NodeKind.Equals(TEXT("Branch"), ESearchCase::IgnoreCase))
			{
				Node = NewObject<UK2Node_IfThenElse>(Graph, NAME_None, RF_Transactional);
			}
			else if (NodeKind.Equals(TEXT("Sequence"), ESearchCase::IgnoreCase))
			{
				Node = NewObject<UK2Node_ExecutionSequence>(Graph, NAME_None, RF_Transactional);
			}
			else if (NodeKind.Equals(TEXT("Return"), ESearchCase::IgnoreCase))
			{
				TArray<UK2Node_FunctionEntry*> EntryNodes;
				Graph->GetNodesOfClass<UK2Node_FunctionEntry>(EntryNodes);
				if (EntryNodes.Num() == 0)
				{
					BuildErrorResponse(OutResponse, TEXT("Return nodes require a function graph with an entry node"), TEXT("FUNCTION_GRAPH_INVALID"));
					return;
				}
				UK2Node_FunctionResult* ResultNode = NewObject<UK2Node_FunctionResult>(Graph, NAME_None, RF_Transactional);
				ResultNode->FunctionReference = EntryNodes[0]->FunctionReference;
				Node = ResultNode;
			}
			else
			{
				TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
				TArray<TSharedPtr<FJsonValue>> Allowed;
				Allowed.Add(MakeShared<FJsonValueString>(TEXT("Branch")));
				Allowed.Add(MakeShared<FJsonValueString>(TEXT("Sequence")));
				Allowed.Add(MakeShared<FJsonValueString>(TEXT("Return")));
				Detail->SetArrayField(TEXT("allowed_values"), Allowed);
				Detail->SetStringField(TEXT("provided"), NodeKind);
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Unsupported node_kind '%s'"), *NodeKind),
					TEXT("UNSUPPORTED_NODE_KIND"),
					Detail);
				return;
			}

			if (!Node)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create control node"), TEXT("CREATE_FAILED"));
				return;
			}
			Node->NodePosX = NodePos.X;
			Node->NodePosY = NodePos.Y;
			Graph->AddNode(Node);
			Node->CreateNewGuid();
			Node->PostPlacedNewNode();
			Node->AllocateDefaultPins();

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			BuildSuccessResponse(OutResponse, NodeResultToJson(Node, Graph));
		}

		void HandleAddBlueprintMathNode(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			if (!Params.IsValid())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing params"), TEXT("MISSING_PARAMS"));
				return;
			}
			FString Operation;
			if (!Params->TryGetStringField(TEXT("operation"), Operation) || Operation.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'operation' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			FString ValueType;
			Params->TryGetStringField(TEXT("value_type"), ValueType);

			FString FunctionName;
			if (!ResolveMathFunctionName(Operation, ValueType, FunctionName))
			{
				TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
				Detail->SetStringField(TEXT("operation"), Operation);
				Detail->SetStringField(TEXT("value_type"), ValueType);
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Unsupported math operation '%s' for value_type '%s'"), *Operation, *ValueType),
					TEXT("UNSUPPORTED_MATH_NODE"),
					Detail);
				return;
			}

			TSharedPtr<FJsonObject> FunctionParams = MakeShared<FJsonObject>();
			for (const auto& Pair : Params->Values)
			{
				FunctionParams->SetField(Pair.Key, Pair.Value);
			}
			FunctionParams->SetStringField(TEXT("function_name"), FunctionName);
			FunctionParams->SetStringField(TEXT("target"), TEXT("KismetMathLibrary"));
			HandleAddBlueprintFunctionNode(FunctionParams, OutResponse);
			if (OutResponse.IsValid())
			{
				const TSharedPtr<FJsonObject>* Result = nullptr;
				if (OutResponse->TryGetObjectField(TEXT("result"), Result) && Result && Result->IsValid())
				{
					(*Result)->SetStringField(TEXT("operation"), Operation);
					(*Result)->SetStringField(TEXT("value_type"), ValueType.IsEmpty() ? TEXT("Float") : ValueType);
					(*Result)->SetStringField(TEXT("function_name"), FunctionName);
				}
			}
		}

		// ── 12. add_blueprint_self_reference ──────────────────────────────────────
		void HandleAddBlueprintSelfReference(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;
			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));

			UEdGraph* EventGraph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!EventGraph) return;

			UK2Node_Self* SelfNode = NewObject<UK2Node_Self>(EventGraph, NAME_None, RF_Transactional);
			if (!SelfNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create self node"), TEXT("CREATE_FAILED"));
				return;
			}
			SelfNode->NodePosX = NodePos.X;
			SelfNode->NodePosY = NodePos.Y;
			EventGraph->AddNode(SelfNode);
			SelfNode->CreateNewGuid();
			SelfNode->PostPlacedNewNode();
			SelfNode->AllocateDefaultPins();

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			BuildSuccessResponse(OutResponse, NodeResultToJson(SelfNode, EventGraph));
		}

		// ── 13. add_blueprint_get_self_component_reference ────────────────────────
		void HandleAddBlueprintGetSelfComponentReference(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString ComponentName;
			if (!Params->TryGetStringField(TEXT("component_name"), ComponentName) || ComponentName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'component_name' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}
			const FVector2D NodePos = ReadVector2DOrZero(Params, TEXT("node_position"));

			UEdGraph* EventGraph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!EventGraph) return;

			UK2Node_VariableGet* GetNode = NewObject<UK2Node_VariableGet>(EventGraph, NAME_None, RF_Transactional);
			if (!GetNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to create get component node"), TEXT("CREATE_FAILED"));
				return;
			}
			GetNode->VariableReference.SetSelfMember(FName(*ComponentName));
			GetNode->NodePosX = NodePos.X;
			GetNode->NodePosY = NodePos.Y;
			EventGraph->AddNode(GetNode);
			GetNode->CreateNewGuid();
			GetNode->PostPlacedNewNode();
			GetNode->AllocateDefaultPins();
			GetNode->ReconstructNode();

			FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
			BuildSuccessResponse(OutResponse, NodeResultToJson(GetNode, EventGraph));
		}

		// ── 14. connect_blueprint_nodes ───────────────────────────────────────────
		void ModifyPinOwnerForUndo(UEdGraphNode* Node)
		{
			// Existing assets may contain nodes created without RF_Transactional.
			// Pin::Modify delegates to its owner, which must be eligible for Undo.
			Node->SetFlags(RF_Transactional);
			Node->Modify();
		}

		bool ConnectionChangeRebuildsOtherPins(UEdGraphPin* Input)
		{
			if (Input->Direction != EGPD_Input) return false;
			auto* Node = Input->GetOwningNode();
			if (const auto* Format = Cast<UK2Node_FormatText>(Node))
				return Input == Format->GetFormatPin() && !Input->DefaultTextValue.IsEmpty() && Format->GetArgumentCount() > 0;
			if (Input->PinName != TEXT("Class")) return false;
			if (const auto* Construct = Cast<UK2Node_ConstructObjectFromClass>(Node))
				return Node->Pins.ContainsByPredicate([Construct](UEdGraphPin* Pin)
				{
					return Pin && !Pin->LinkedTo.IsEmpty() &&
						(Construct->IsSpawnVarPin(Pin) || Pin->PinName == UEdGraphSchema_K2::PN_ReturnValue);
				});
			return Node->IsA<UK2Node_GetClassDefaults>() && Node->Pins.ContainsByPredicate([](const UEdGraphPin* Pin)
			{
				return Pin && Pin->Direction == EGPD_Output && !Pin->LinkedTo.IsEmpty();
			});
		}

		void HandleConnectBlueprintNodes(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString SourceId, TargetId, SourcePinName, TargetPinName;
			if (!Params->TryGetStringField(TEXT("source_node_id"), SourceId)
				|| !Params->TryGetStringField(TEXT("target_node_id"), TargetId)
				|| !Params->TryGetStringField(TEXT("source_pin"), SourcePinName)
				|| !Params->TryGetStringField(TEXT("target_pin"), TargetPinName))
			{
				BuildErrorResponse(OutResponse, TEXT("Missing required parameter (source_node_id, target_node_id, source_pin, target_pin)"), TEXT("MISSING_PARAMS"));
				return;
			}

			UEdGraph* EventGraph = ResolveTargetGraph(Blueprint, Params, OutResponse, EGraphTarget::Wire);
			if (!EventGraph) return;

			UEdGraphNode* SourceNode = FindNodeByGuid(EventGraph, SourceId);
			UEdGraphNode* TargetNode = FindNodeByGuid(EventGraph, TargetId);

			if (!SourceNode || !TargetNode)
			{
				BuildErrorResponse(OutResponse, TEXT("Source or target node not found"), TEXT("NODE_NOT_FOUND"));
				return;
			}

			UEdGraphPin* SourcePin = FindPin(SourceNode, SourcePinName, EGPD_Output);
			UEdGraphPin* TargetPin = FindPin(TargetNode, TargetPinName, EGPD_Input);
			if (!SourcePin || !TargetPin)
			{
				BuildErrorResponse(OutResponse, TEXT("Failed to connect nodes"), TEXT("CONNECT_FAILED"));
				return;
			}

			const UEdGraphSchema_K2* K2Schema = Cast<const UEdGraphSchema_K2>(EventGraph->GetSchema());
			if (!K2Schema)
			{
				BuildErrorResponse(OutResponse, TEXT("Expected a K2 graph schema"), TEXT("UNSUPPORTED_SCHEMA"));
				return;
			}
			const bool bReplace = Params->HasField(TEXT("replace_source_pin_id"));
			auto MatchesPin = [&](const TCHAR* Field, const UEdGraphPin* Pin)
			{
				FString Value;
				FGuid Id;
				return Params->TryGetStringField(Field, Value) && FGuid::Parse(Value, Id) && Pin && Pin->PinId == Id;
			};
			if (((bReplace || Params->HasField(TEXT("source_pin_id"))) && !MatchesPin(TEXT("source_pin_id"), SourcePin))
				|| ((bReplace || Params->HasField(TEXT("target_pin_id"))) && !MatchesPin(TEXT("target_pin_id"), TargetPin)))
			{
				BuildErrorResponse(OutResponse, TEXT("Read the current source and target pin IDs"), TEXT("STALE_PIN"));
				return;
			}
			FString Expected;
			if ((bReplace || Params->HasField(TEXT("expected_revision"))) &&
				(!Params->TryGetStringField(TEXT("expected_revision"), Expected) || Expected != GraphTopologyRevision(EventGraph)))
			{
				BuildErrorResponse(OutResponse, TEXT("Read the current graph topology revision"), TEXT("STALE_GRAPH"));
				return;
			}
			if (SourcePin->bOrphanedPin || TargetPin->bOrphanedPin ||
				(K2Schema->IsA<UAnimationGraphSchema>() && (SourcePin->bHidden || TargetPin->bHidden)))
			{
				BuildErrorResponse(OutResponse, TEXT("Pin is unavailable for wiring"), TEXT("UNAVAILABLE_PIN"));
				return;
			}
			const bool bAlreadyLinked = SourcePin->LinkedTo.Contains(TargetPin);
			FString CacheError;
			if (!ValidateCachedPoseGraph(EventGraph, CacheError, SourcePin, TargetPin))
			{
				BuildErrorResponse(OutResponse, CacheError, TEXT("INVALID_CACHE_GRAPH"));
				return;
			}
			if (TargetPin->LinkedTo.Contains(SourcePin) != bAlreadyLinked ||
				(bAlreadyLinked && UAnimationGraphSchema::IsPosePin(TargetPin->PinType) &&
				(SourcePin->LinkedTo.Num() != 1 || TargetPin->LinkedTo.Num() != 1)))
			{
				BuildErrorResponse(OutResponse, TEXT("Inconsistent existing links. Inspect and disconnect the unwanted edge."), TEXT("INVALID_TOPOLOGY"));
				return;
			}
			UEdGraphPin* Old = nullptr;
			if (!bAlreadyLinked || bReplace)
			{
				const FPinConnectionResponse Response = K2Schema->CanCreateConnection(SourcePin, TargetPin);
				if (Response.Response == CONNECT_RESPONSE_DISALLOW)
				{
					BuildPinCompatibilityError(OutResponse, Response.Message.IsEmpty()
						? TEXT("Pins are not compatible") : Response.Message.ToString(), SourcePin, TargetPin);
					return;
				}
				const bool bBreakSource = Response.Response == CONNECT_RESPONSE_BREAK_OTHERS_A || Response.Response == CONNECT_RESPONSE_BREAK_OTHERS_AB;
				const bool bBreakTarget = Response.Response == CONNECT_RESPONSE_BREAK_OTHERS_B || Response.Response == CONNECT_RESPONSE_BREAK_OTHERS_AB;
				if (Response.Response != CONNECT_RESPONSE_MAKE && !bBreakTarget && !bBreakSource)
				{
					BuildErrorResponse(OutResponse, TEXT("Connection requires a conversion or promotion"), TEXT("IMPLICIT_CONVERSION"));
					return;
				}
				if (HasConnectionBinding(TargetPin) || HasConnectionBinding(SourcePin))
				{
					BuildErrorResponse(OutResponse, TEXT("Pin has an animation property binding"), TEXT("BOUND_PIN"));
					return;
				}
				if (ConnectionChangeRebuildsOtherPins(TargetPin))
				{
					BuildErrorResponse(OutResponse, TEXT("Connecting this input would reconfigure other graph pins"), TEXT("UNSUPPORTED_REPLACEMENT"));
					return;
				}
				const bool bAnimKnot = K2Schema->IsA<UAnimationGraphSchema>() &&
					(SourceNode->IsA<UK2Node_Knot>() || TargetNode->IsA<UK2Node_Knot>()) &&
					(UAnimationGraphSchema::IsPosePin(SourcePin->PinType) || UAnimationGraphSchema::IsPosePin(TargetPin->PinType));
				if (((bBreakSource || bAnimKnot) && !SourcePin->LinkedTo.IsEmpty()) || (bBreakTarget && TargetPin->LinkedTo.Num() > 1))
				{
					BuildErrorResponse(OutResponse, TEXT("Connection would displace additional edges"), TEXT("UNSUPPORTED_REPLACEMENT"));
					return;
				}
				if (bBreakTarget && TargetPin->LinkedTo.Num() == 1) Old = TargetPin->LinkedTo[0];
				if (Old && Old->LinkedTo.Num() > 1 && HasConnectionBinding(Old))
				{
					BuildErrorResponse(OutResponse, TEXT("Removing the edge would clear an existing binding"), TEXT("BOUND_PIN"));
					return;
				}
				if (Old && !bReplace)
				{
					BuildErrorResponse(OutResponse, TEXT("Explicit approval required for occupied input"), TEXT("REPLACEMENT_REQUIRED"));
					return;
				}
				if (bReplace && (bAlreadyLinked || !MatchesPin(TEXT("replace_source_pin_id"), Old) || !Old->LinkedTo.Contains(TargetPin)))
				{
					BuildErrorResponse(OutResponse, TEXT("The named edge is no longer current"), TEXT("STALE_EDGE"));
					return;
				}
			}
			const TSharedPtr<FJsonObject> PreviousTarget = PinToJson(TargetPin);
			FString OldId;
			if (!bAlreadyLinked)
			{
				if (!CanStartGraphTransaction(OutResponse)) return;
				FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "ConnectGraphPins", "Connect Blueprint pins"));
				Blueprint->Modify();
				EventGraph->Modify();
				ModifyPinOwnerForUndo(SourceNode);
				ModifyPinOwnerForUndo(TargetNode);
				if (Old)
				{
					OldId = Old->PinId.ToString();
					ModifyPinOwnerForUndo(Old->GetOwningNode());
				}
				const FEdGraphPinReference SourceRef(SourcePin), TargetRef(TargetPin), OldRef(Old);
				if (!K2Schema->TryCreateConnection(SourcePin, TargetPin))
				{
					BuildErrorResponse(OutResponse, TEXT("Schema refused connection"), TEXT("CONNECT_FAILED"));
					return;
				}
				EventGraph->NotifyGraphChanged();
				SourcePin = SourceRef.Get();
				TargetPin = TargetRef.Get();
				const UEdGraphPin* Removed = OldRef.Get();
				if (!SourcePin || !TargetPin || !SourcePin->LinkedTo.Contains(TargetPin) || !TargetPin->LinkedTo.Contains(SourcePin) ||
					(!OldId.IsEmpty() && (TargetPin->LinkedTo.Num() != 1 || (Removed && Removed->LinkedTo.Contains(TargetPin)))))
				{
					// Cancel discards the undo record without restoring UObject state.
					// An editor listener may already have rebuilt pins or removed links.
					auto Detail = MakeShared<FJsonObject>();
					Detail->SetBoolField(TEXT("rolled_back"), false);
					Detail->SetStringField(TEXT("graph_guid"), EventGraph->GraphGuid.ToString());
					Detail->SetStringField(TEXT("topology_revision"), GraphTopologyRevision(EventGraph));
					BuildErrorResponse(OutResponse, Transaction.IsOutstanding()
						? TEXT("The schema edited the graph but the requested connection could not be verified. Inspect the current topology or undo Connect Blueprint pins.")
						: TEXT("The schema edited the graph but the requested connection could not be verified. Inspect the current topology before another edit."),
						TEXT("GRAPH_CHANGED"), Detail);
					return;
				}
			}
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetBoolField(TEXT("changed"), !bAlreadyLinked);
			Result->SetBoolField(TEXT("compiled"), false);
			Result->SetStringField(TEXT("removed_source_pin_id"), OldId);
			Result->SetObjectField(TEXT("previous_target_pin"), PreviousTarget);
			Result->SetStringField(TEXT("topology_revision"), GraphTopologyRevision(EventGraph));
			Result->SetStringField(TEXT("source_node_id"), SourceId);
			Result->SetStringField(TEXT("target_node_id"), TargetId);
			Result->SetStringField(TEXT("graph_name"), EventGraph->GetName());
			Result->SetObjectField(TEXT("source_pin"), PinToJson(SourcePin));
			Result->SetObjectField(TEXT("target_pin"), PinToJson(TargetPin));
			TSharedPtr<FJsonObject> PinTypes = MakeShared<FJsonObject>();
			PinTypes->SetObjectField(TEXT("source"), PinTypeToJson(SourcePin->PinType));
			PinTypes->SetObjectField(TEXT("target"), PinTypeToJson(TargetPin->PinType));
			Result->SetObjectField(TEXT("pin_types"), PinTypes);
			BuildSuccessResponse(OutResponse, Result);
		}

		void HandleShowBlueprintPinLinks(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString NodeId, NodeName, GraphName, PinName;
			const bool bByName = Params->HasField(TEXT("node_name"));
			if (bByName == Params->HasField(TEXT("node_id")))
			{
				BuildErrorResponse(OutResponse, TEXT("Supply exactly one of node_id or node_name"), TEXT("INVALID_NODE_SELECTOR"));
				return;
			}
			if (bByName)
			{
				if (!Params->TryGetStringField(TEXT("node_name"), NodeName) || NodeName.IsEmpty() ||
					!Params->TryGetStringField(TEXT("graph_name"), GraphName) || GraphName.IsEmpty())
				{
					BuildErrorResponse(OutResponse, TEXT("node_name requires an exact object name and graph_name"), TEXT("MISSING_PARAMS"));
					return;
				}
			}
			else if (!Params->TryGetStringField(TEXT("node_id"), NodeId) || NodeId.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Expected a non-empty node_id"), TEXT("MISSING_PARAMS"));
				return;
			}

			const bool bInspectAllPins = !Params->HasField(TEXT("pin"));
			if (!bInspectAllPins && (!Params->TryGetStringField(TEXT("pin"), PinName) || PinName.IsEmpty()))
			{
				BuildErrorResponse(OutResponse, TEXT("Expected a non-empty pin name"), TEXT("MISSING_PARAMS"));
				return;
			}
			if (bInspectAllPins && (Params->HasField(TEXT("direction")) || Params->HasField(TEXT("target_node_id")) ||
				Params->HasField(TEXT("target_pin")) || Params->HasField(TEXT("target_direction"))))
			{
				BuildErrorResponse(OutResponse, TEXT("A pin name is required with link filters"), TEXT("MISSING_PARAMS"));
				return;
			}

			FString DirectionRaw;
			EEdGraphPinDirection Direction = EGPD_Input;
			const bool bHasDirection = Params->TryGetStringField(TEXT("direction"), DirectionRaw) && !DirectionRaw.IsEmpty();
			if (bHasDirection && !TryParsePinDirection(DirectionRaw, Direction))
			{
				BuildErrorResponse(OutResponse, TEXT("'direction' must be 'input' or 'output'"), TEXT("INVALID_DIRECTION"));
				return;
			}

			UEdGraph* Graph = ResolveTargetGraph(Blueprint, Params, OutResponse, EGraphTarget::Read);
			if (!Graph) return;

			UEdGraphNode* Node = nullptr;
			if (bByName)
			{
				for (UEdGraphNode* Candidate : Graph->Nodes)
				{
					if (Candidate && Candidate->GetName().Equals(NodeName, ESearchCase::CaseSensitive))
					{
						Node = Candidate;
						break;
					}
				}
			}
			else
			{
				Node = FindNodeByGuid(Graph, NodeId);
			}
			if (!Node)
			{
				BuildErrorResponse(OutResponse, TEXT("Node not found"), TEXT("NODE_NOT_FOUND"));
				return;
			}

			if (bInspectAllPins)
			{
				TSharedPtr<FJsonObject> Result = NodeResultToJson(Node, Graph);
				Result->SetStringField(TEXT("node_name"), Node->GetName());
				Result->SetStringField(TEXT("topology_revision"), GraphTopologyRevision(Graph));
				BuildSuccessResponse(OutResponse, Result);
				return;
			}

			bool bAmbiguous = false;
			UEdGraphPin* Pin = FindNamedPinOptionalDirection(Node, PinName, bHasDirection, Direction, bAmbiguous);
			if (bAmbiguous)
			{
				BuildErrorResponse(OutResponse, TEXT("Pin name matches both input and output pins; pass direction"), TEXT("PIN_AMBIGUOUS"));
				return;
			}
			if (!Pin)
			{
				BuildErrorResponse(OutResponse, TEXT("Pin not found"), TEXT("PIN_NOT_FOUND"));
				return;
			}

			FString TargetNodeId, TargetPinName, TargetDirectionRaw;
			const bool bHasTargetNode = Params->TryGetStringField(TEXT("target_node_id"), TargetNodeId) && !TargetNodeId.IsEmpty();
			const bool bHasTargetPin = Params->TryGetStringField(TEXT("target_pin"), TargetPinName) && !TargetPinName.IsEmpty();
			const bool bHasTargetDirection = Params->TryGetStringField(TEXT("target_direction"), TargetDirectionRaw) && !TargetDirectionRaw.IsEmpty();
			if (bHasTargetNode != bHasTargetPin || (bHasTargetDirection && (!bHasTargetNode || !bHasTargetPin)))
			{
				BuildErrorResponse(OutResponse, TEXT("Specific link query requires target_node_id and target_pin"), TEXT("MISSING_PARAMS"));
				return;
			}

			UEdGraphPin* TargetPin = nullptr;
			TSharedPtr<FJsonObject> TargetPinJson;
			if (bHasTargetNode)
			{
				UEdGraphNode* TargetNode = FindNodeByGuid(Graph, TargetNodeId);
				if (!TargetNode)
				{
					BuildErrorResponse(OutResponse, TEXT("Target node not found"), TEXT("NODE_NOT_FOUND"));
					return;
				}

				EEdGraphPinDirection TargetDirection = Pin->Direction == EGPD_Output ? EGPD_Input : EGPD_Output;
				if (bHasTargetDirection && !TryParsePinDirection(TargetDirectionRaw, TargetDirection))
				{
					BuildErrorResponse(OutResponse, TEXT("'target_direction' must be 'input' or 'output'"), TEXT("INVALID_DIRECTION"));
					return;
				}

				TargetPin = FindNamedPinNoFallback(TargetNode, TargetPinName, TargetDirection);
				if (!TargetPin)
				{
					BuildErrorResponse(OutResponse, TEXT("Target pin not found"), TEXT("PIN_NOT_FOUND"));
					return;
				}
				TargetPinJson = PinToJson(TargetPin);
			}

			TArray<TSharedPtr<FJsonValue>> Links = CollectPinLinksJson(Pin, TargetPin);

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("graph_name"), Graph->GetName());
			Result->SetStringField(TEXT("node_id"), Node->NodeGuid.ToString());
			Result->SetStringField(TEXT("pin"), PinName);
			Result->SetStringField(TEXT("direction"), PinDirectionToString(Pin->Direction));
			Result->SetStringField(TEXT("topology_revision"), GraphTopologyRevision(Graph));
			Result->SetNumberField(TEXT("link_count"), Links.Num());
			Result->SetArrayField(TEXT("links"), Links);
			Result->SetObjectField(TEXT("pin_info"), PinToJson(Pin));
			if (TargetPinJson.IsValid())
			{
				Result->SetStringField(TEXT("target_node_id"), TargetNodeId);
				Result->SetStringField(TEXT("target_pin"), TargetPinName);
				Result->SetObjectField(TEXT("target_pin_info"), TargetPinJson);
			}
			BuildSuccessResponse(OutResponse, Result);
		}

		// Ease hides curve options when its selector reverts to a literal, and hides
		// ShortestPath when its last rotator connection reverts to wildcard.
		bool EaseDisconnectDropsWire(UEdGraphPin* Endpoint, UEdGraphPin* Selected, UEdGraphPin* Peer)
		{
			auto* Node = Cast<UK2Node_EaseFunction>(Endpoint->GetOwningNode());
			if (!Node) return false;
			auto RemainsWired = [&](const UEdGraphPin* Pin)
			{
				return Pin && Pin->LinkedTo.ContainsByPredicate([&](const UEdGraphPin* Other)
				{
					return !((Pin == Selected && (!Peer || Peer == Other)) || (Other == Selected && (!Peer || Peer == Pin)));
				});
			};
			if (Endpoint->PinName == TEXT("Function") && !RemainsWired(Endpoint))
			{
				const int64 Mode = StaticEnum<EEasingFunc::Type>()->GetValueByName(*Endpoint->DefaultValue);
				if (Mode == INDEX_NONE) return false;
				const bool bUsesExponent = Mode == EEasingFunc::EaseIn || Mode == EEasingFunc::EaseOut || Mode == EEasingFunc::EaseInOut;
				return (!bUsesExponent && RemainsWired(Node->FindPin(TEXT("BlendExp")))) ||
					(Mode != EEasingFunc::Step && RemainsWired(Node->FindPin(TEXT("Steps"))));
			}
			auto* A = Node->FindPin(TEXT("A"));
			auto* B = Node->FindPin(TEXT("B"));
			auto* Result = Node->FindPin(TEXT("Result"));
			return A && B && (Endpoint == A || Endpoint == B || Endpoint == Result) &&
				A->GetDefaultAsString().IsEmpty() && B->GetDefaultAsString().IsEmpty() &&
				!RemainsWired(A) && !RemainsWired(B) && !RemainsWired(Result) && RemainsWired(Node->FindPin(TEXT("ShortestPath")));
		}

		void HandleDisconnectBlueprintPin(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString NodeId, PinName;
			if (!Params->TryGetStringField(TEXT("node_id"), NodeId) || NodeId.IsEmpty()
				|| !Params->TryGetStringField(TEXT("pin"), PinName) || PinName.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing required parameter (node_id, pin)"), TEXT("MISSING_PARAMS"));
				return;
			}

			FString DirectionRaw;
			EEdGraphPinDirection Direction = EGPD_Input;
			const bool bHasDirection = Params->TryGetStringField(TEXT("direction"), DirectionRaw) && !DirectionRaw.IsEmpty();
			if (bHasDirection && !TryParsePinDirection(DirectionRaw, Direction))
			{
				BuildErrorResponse(OutResponse, TEXT("'direction' must be 'input' or 'output'"), TEXT("INVALID_DIRECTION"));
				return;
			}

			bool bDryRun = false;
			Params->TryGetBoolField(TEXT("dry_run"), bDryRun);
			UEdGraph* Graph = ResolveTargetGraph(Blueprint, Params, OutResponse, bDryRun ? EGraphTarget::WirePreview : EGraphTarget::Wire);
			if (!Graph) return;

			UEdGraphNode* Node = FindNodeByGuid(Graph, NodeId);
			if (!Node)
			{
				BuildErrorResponse(OutResponse, TEXT("Node not found"), TEXT("NODE_NOT_FOUND"));
				return;
			}

			bool bAmbiguous = false;
			UEdGraphPin* Pin = FindNamedPinOptionalDirection(Node, PinName, bHasDirection, Direction, bAmbiguous);
			if (bAmbiguous)
			{
				BuildErrorResponse(OutResponse, TEXT("Pin name matches both input and output pins; pass direction"), TEXT("PIN_AMBIGUOUS"));
				return;
			}
			if (!Pin)
			{
				BuildErrorResponse(OutResponse, TEXT("Pin not found"), TEXT("PIN_NOT_FOUND"));
				return;
			}

			FString TargetNodeId, TargetPinName, TargetDirectionRaw;
			const bool bHasTargetNode = Params->TryGetStringField(TEXT("target_node_id"), TargetNodeId) && !TargetNodeId.IsEmpty();
			const bool bHasTargetPin = Params->TryGetStringField(TEXT("target_pin"), TargetPinName) && !TargetPinName.IsEmpty();
			const bool bHasTargetDirection = Params->TryGetStringField(TEXT("target_direction"), TargetDirectionRaw) && !TargetDirectionRaw.IsEmpty();
			if (bHasTargetNode != bHasTargetPin || (bHasTargetDirection && (!bHasTargetNode || !bHasTargetPin)))
			{
				BuildErrorResponse(OutResponse, TEXT("Specific link disconnect requires target_node_id and target_pin"), TEXT("MISSING_PARAMS"));
				return;
			}

			UEdGraphPin* TargetPin = nullptr;
			TSharedPtr<FJsonObject> TargetPinJson;
			if (bHasTargetNode)
			{
				UEdGraphNode* TargetNode = FindNodeByGuid(Graph, TargetNodeId);
				if (!TargetNode)
				{
					BuildErrorResponse(OutResponse, TEXT("Target node not found"), TEXT("NODE_NOT_FOUND"));
					return;
				}

				EEdGraphPinDirection TargetDirection = Pin->Direction == EGPD_Output ? EGPD_Input : EGPD_Output;
				if (bHasTargetDirection && !TryParsePinDirection(TargetDirectionRaw, TargetDirection))
				{
					BuildErrorResponse(OutResponse, TEXT("'target_direction' must be 'input' or 'output'"), TEXT("INVALID_DIRECTION"));
					return;
				}

				TargetPin = FindNamedPinNoFallback(TargetNode, TargetPinName, TargetDirection);
				if (!TargetPin)
				{
					BuildErrorResponse(OutResponse, TEXT("Target pin not found"), TEXT("PIN_NOT_FOUND"));
					return;
				}
			}

			FString Expected;
			if (Params->HasField(TEXT("expected_revision")) &&
				(!Params->TryGetStringField(TEXT("expected_revision"), Expected) || Expected != GraphTopologyRevision(Graph)))
			{
				BuildErrorResponse(OutResponse, TEXT("Read the current graph topology revision"), TEXT("STALE_GRAPH"));
				return;
			}
			auto MatchesOptionalPin = [&](const TCHAR* Key, const UEdGraphPin* Candidate)
			{
				if (!Params->HasField(Key)) return true;
				FString Value;
				FGuid Id;
				return Candidate && Params->TryGetStringField(Key, Value) && FGuid::Parse(Value, Id) && Candidate->PinId == Id;
			};
			if (!MatchesOptionalPin(TEXT("pin_id"), Pin) || !MatchesOptionalPin(TEXT("target_pin_id"), TargetPin))
			{
				BuildErrorResponse(OutResponse, TEXT("Read the current pin IDs before disconnecting"), TEXT("STALE_PIN"));
				return;
			}
			TArray<TSharedPtr<FJsonValue>> BrokenLinks = CollectPinLinksJson(Pin, TargetPin);
			const int32 LinksMatched = BrokenLinks.Num();
			if (bHasTargetNode && LinksMatched == 0)
			{
				BuildErrorResponse(OutResponse, TEXT("Requested pin link was not found"), TEXT("LINK_NOT_FOUND"));
				return;
			}

			const auto* Schema = Cast<UEdGraphSchema_K2>(Graph->GetSchema());
			auto DropsOtherWires = [&](UEdGraphPin* Endpoint)
			{
				return ConnectionChangeRebuildsOtherPins(Endpoint) || EaseDisconnectDropsWire(Endpoint, Pin, TargetPin);
			};
			if (Schema && LinksMatched > 0 && (DropsOtherWires(Pin) ||
				Pin->LinkedTo.ContainsByPredicate([&](UEdGraphPin* Peer)
				{
					return Peer && (!TargetPin || TargetPin == Peer) && DropsOtherWires(Peer);
				})))
			{
				BuildErrorResponse(OutResponse, TEXT("Disconnecting this input would reconfigure other graph pins"), TEXT("UNSUPPORTED_REPLACEMENT"));
				return;
			}
			const FEdGraphPinReference PinRef(Pin), PeerRef(TargetPin);
			const FGuid PinGuid = Pin->PinId, PeerGuid = TargetPin ? TargetPin->PinId : FGuid();
			const FString OriginalDirection = PinDirectionToString(Pin->Direction);
			if (!bDryRun && LinksMatched > 0 && !CanStartGraphTransaction(OutResponse)) return;
			FScopedTransaction Transaction(NSLOCTEXT("UEMCP", "DisconnectPins", "Disconnect Blueprint pins"), !bDryRun && LinksMatched > 0);
			int32 LinksBroken = 0;
			if (!bDryRun && LinksMatched > 0)
			{
				Blueprint->Modify();
				Graph->Modify();
				ModifyPinOwnerForUndo(Node);
				for (UEdGraphPin* Peer : Pin->LinkedTo)
					if (Peer && (!TargetPin || Peer == TargetPin)) ModifyPinOwnerForUndo(Peer->GetOwningNode());
				if (TargetPin)
				{
					if (Schema) Schema->BreakSinglePinLink(Pin, TargetPin);
					else Pin->BreakLinkTo(TargetPin);
					const auto* Current = PinRef.Get();
					LinksBroken = !Current || !PeerRef.Get() || !Current->LinkedTo.Contains(PeerRef.Get()) ? 1 : 0;
				}
				else
				{
					if (Schema) Schema->BreakPinLinks(*Pin, true);
					else Pin->BreakAllPinLinks(true);
					LinksBroken = LinksMatched;
				}
			}

			bool bCompile = false;
			Params->TryGetBoolField(TEXT("compile"), bCompile);
			TSharedPtr<FJsonObject> CompileResult;
			bool bCompiledOk = false;
			if (!bDryRun && LinksBroken > 0)
			{
				FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
				if (bCompile)
				{
					CompileResult = BuildBlueprintCompileDiagnosticResult(Blueprint, Blueprint->GetName());
					CompileResult->TryGetBoolField(TEXT("compiled_ok"), bCompiledOk);
				}
			}

			// Both the schema notification and the optional compile can reconstruct pins.
			auto CurrentPinInfo = [](const FEdGraphPinReference& Ref, const FGuid& Id)
			{
				const UEdGraphPin* Current = Ref.Get();
				auto Info = PinToJson(Current);
				if (!Current)
				{
					Info->SetStringField(TEXT("pin_id"), Id.ToString());
					Info->SetBoolField(TEXT("removed"), true);
				}
				return Info;
			};
			if (bHasTargetNode) TargetPinJson = CurrentPinInfo(PeerRef, PeerGuid);
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("graph_name"), Graph->GetName());
			Result->SetStringField(TEXT("node_id"), NodeId);
			Result->SetStringField(TEXT("pin"), PinName);
			Result->SetStringField(TEXT("direction"), OriginalDirection);
			Result->SetBoolField(TEXT("dry_run"), bDryRun);
			Result->SetNumberField(TEXT("links_matched"), LinksMatched);
			Result->SetNumberField(TEXT("links_broken"), LinksBroken);
			Result->SetArrayField(TEXT("broken_links"), BrokenLinks);
			Result->SetBoolField(TEXT("would_modify"), LinksMatched > 0);
			Result->SetBoolField(TEXT("would_require_compile"), LinksMatched > 0);
			Result->SetObjectField(TEXT("pin_info"), CurrentPinInfo(PinRef, PinGuid));
			Result->SetBoolField(TEXT("requires_compile"), !bDryRun && LinksBroken > 0 && (!bCompile || !bCompiledOk));
			Result->SetBoolField(TEXT("compiled"), !bDryRun && LinksBroken > 0 && bCompile);
			if (TargetPinJson.IsValid())
			{
				Result->SetStringField(TEXT("target_node_id"), TargetNodeId);
				Result->SetStringField(TEXT("target_pin"), TargetPinName);
				Result->SetObjectField(TEXT("target_pin_info"), TargetPinJson);
			}
			if (CompileResult.IsValid())
			{
				Result->SetBoolField(TEXT("compiled_ok"), bCompiledOk);
				Result->SetObjectField(TEXT("compile"), CompileResult);
			}
			if (LinksBroken > 0 && bCompile && !bCompiledOk)
			{
				BuildErrorResponse(OutResponse, TEXT("Blueprint compile failed after disconnecting pin"), TEXT("COMPILE_FAILED"), Result);
				return;
			}
			BuildSuccessResponse(OutResponse, Result);
		}

		void HandleDeleteBlueprintNodes(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			const TArray<TSharedPtr<FJsonValue>>* NodeIds = nullptr;
			if (!Params->TryGetArrayField(TEXT("node_ids"), NodeIds) || !NodeIds || NodeIds->Num() == 0)
			{
				BuildErrorResponse(OutResponse, TEXT("Missing non-empty 'node_ids' array"), TEXT("MISSING_PARAMS"));
				return;
			}

			bool bForce = false;
			Params->TryGetBoolField(TEXT("force"), bForce);
			bool bDryRun = false;
			Params->TryGetBoolField(TEXT("dry_run"), bDryRun);

			UEdGraph* Graph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!Graph) return;

			TArray<TSharedPtr<FJsonValue>> Deleted;
			TArray<TSharedPtr<FJsonValue>> WouldDelete;
			TArray<TSharedPtr<FJsonValue>> Skipped;
			TArray<TSharedPtr<FJsonValue>> NotFound;
			TArray<UEdGraphNode*> NodesToDelete;
			TArray<TSharedPtr<FJsonValue>> BrokenLinks;
			TSet<FString> SeenLinks;

			for (const TSharedPtr<FJsonValue>& Value : *NodeIds)
			{
				FString NodeId;
				if (!Value.IsValid() || !Value->TryGetString(NodeId) || NodeId.IsEmpty())
				{
					BuildErrorResponse(OutResponse, TEXT("'node_ids' must contain only non-empty strings"), TEXT("INVALID_NODE_IDS"));
					return;
				}

				UEdGraphNode* Node = FindNodeByGuid(Graph, NodeId);
				if (!Node)
				{
					NotFound.Add(MakeShared<FJsonValueObject>(NodeCleanupResultToJson(NodeId, FString(), TEXT("NODE_NOT_FOUND"))));
					continue;
				}

				const FString NodeClass = Node->GetClass()->GetName();
				if (!bForce && IsStructuralBlueprintNode(Node))
				{
					Skipped.Add(MakeShared<FJsonValueObject>(NodeCleanupResultToJson(NodeId, NodeClass, TEXT("STRUCTURAL_NODE"))));
					continue;
				}

				TSharedPtr<FJsonObject> NodeResult = NodeCleanupResultToJson(NodeId, NodeClass);
				TSharedPtr<FJsonValueObject> NodeValue = MakeShared<FJsonValueObject>(NodeResult);
				WouldDelete.Add(NodeValue);
				NodesToDelete.Add(Node);
				for (const UEdGraphPin* Pin : Node->Pins)
				{
					AddUniquePinLinksJson(Pin, BrokenLinks, SeenLinks);
				}
			}

			if (!bDryRun)
			{
				for (UEdGraphNode* Node : NodesToDelete)
				{
					if (!Node) continue;
					Deleted.Add(MakeShared<FJsonValueObject>(
						NodeCleanupResultToJson(Node->NodeGuid.ToString(), Node->GetClass()->GetName())));
					FBlueprintEditorUtils::RemoveNode(Blueprint, Node, true);
				}
			}

			bool bCompile = false;
			Params->TryGetBoolField(TEXT("compile"), bCompile);
			TSharedPtr<FJsonObject> CompileResult;
			bool bCompiledOk = false;
			if (!bDryRun && Deleted.Num() > 0)
			{
				FBlueprintEditorUtils::MarkBlueprintAsModified(Blueprint);
				if (bCompile)
				{
					CompileResult = BuildBlueprintCompileDiagnosticResult(Blueprint, Blueprint->GetName());
					CompileResult->TryGetBoolField(TEXT("compiled_ok"), bCompiledOk);
				}
			}

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetStringField(TEXT("graph_name"), Graph->GetName());
			Result->SetBoolField(TEXT("dry_run"), bDryRun);
			Result->SetArrayField(TEXT("would_delete"), WouldDelete);
			Result->SetArrayField(TEXT("deleted"), Deleted);
			Result->SetArrayField(TEXT("skipped"), Skipped);
			Result->SetArrayField(TEXT("not_found"), NotFound);
			Result->SetNumberField(TEXT("would_delete_count"), WouldDelete.Num());
			Result->SetNumberField(TEXT("deleted_count"), Deleted.Num());
			Result->SetNumberField(TEXT("skipped_count"), Skipped.Num());
			Result->SetNumberField(TEXT("not_found_count"), NotFound.Num());
			Result->SetNumberField(TEXT("links_matched"), BrokenLinks.Num());
			Result->SetNumberField(TEXT("links_broken"), bDryRun ? 0 : BrokenLinks.Num());
			Result->SetArrayField(TEXT("broken_links"), BrokenLinks);
			Result->SetBoolField(TEXT("would_modify"), WouldDelete.Num() > 0);
			Result->SetBoolField(TEXT("would_require_compile"), WouldDelete.Num() > 0);
			Result->SetBoolField(TEXT("requires_compile"), !bDryRun && Deleted.Num() > 0 && (!bCompile || !bCompiledOk));
			Result->SetBoolField(TEXT("compiled"), !bDryRun && Deleted.Num() > 0 && bCompile);
			if (CompileResult.IsValid())
			{
				Result->SetBoolField(TEXT("compiled_ok"), bCompiledOk);
				Result->SetObjectField(TEXT("compile"), CompileResult);
			}
			if (Deleted.Num() > 0 && bCompile && !bCompiledOk)
			{
				BuildErrorResponse(OutResponse, TEXT("Blueprint compile failed after deleting nodes"), TEXT("COMPILE_FAILED"), Result);
				return;
			}
			BuildSuccessResponse(OutResponse, Result);
		}

		// ── 15. find_blueprint_nodes ──────────────────────────────────────────────
		void HandleFindBlueprintNodes(const TSharedPtr<FJsonObject>& Params, TSharedPtr<FJsonObject>& OutResponse)
		{
			UBlueprint* Blueprint = ResolveBlueprint(Params, OutResponse);
			if (!Blueprint) return;

			FString NodeType;
			if (!Params->TryGetStringField(TEXT("node_type"), NodeType) || NodeType.IsEmpty())
			{
				BuildErrorResponse(OutResponse, TEXT("Missing 'node_type' parameter"), TEXT("MISSING_PARAMS"));
				return;
			}

			UEdGraph* EventGraph = ResolveTargetGraph(Blueprint, Params, OutResponse);
			if (!EventGraph) return;

			TArray<TSharedPtr<FJsonValue>> Guids;
			if (NodeType == TEXT("Event"))
			{
				FString EventName;
				if (!Params->TryGetStringField(TEXT("event_name"), EventName) || EventName.IsEmpty())
				{
					BuildErrorResponse(OutResponse, TEXT("Missing 'event_name' parameter for Event node search"), TEXT("MISSING_PARAMS"));
					return;
				}
				const FName Member(*EventName);
				for (UEdGraphNode* Node : EventGraph->Nodes)
				{
					if (UK2Node_Event* Ev = Cast<UK2Node_Event>(Node))
					{
						if (Ev->EventReference.GetMemberName() == Member)
						{
							Guids.Add(MakeShared<FJsonValueString>(Ev->NodeGuid.ToString()));
						}
					}
				}
			}
			else
			{
				// W-G (D144): pre-fold this silently returned [] for any non-Event
				// node_type — Gauntlet Finding 4.1 silent-success-on-edge-case.
				// W-B's Zod enum (`z.enum(['Event'])`) gates this at the JS layer;
				// the explicit C++ error path is defense-in-depth for direct-TCP
				// callers + leaves the handler dispatch valid for future expansion.
				TSharedPtr<FJsonObject> Detail = MakeShared<FJsonObject>();
				TArray<TSharedPtr<FJsonValue>> Allowed;
				Allowed.Add(MakeShared<FJsonValueString>(TEXT("Event")));
				Detail->SetArrayField (TEXT("allowed_values"), Allowed);
				Detail->SetStringField(TEXT("provided"),       NodeType);
				BuildErrorResponse(OutResponse,
					FString::Printf(TEXT("Unsupported node_type '%s' (only 'Event' is implemented)"), *NodeType),
					TEXT("UNSUPPORTED_NODE_TYPE"),
					Detail);
				return;
			}

			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetArrayField(TEXT("node_guids"), Guids);
			Result->SetStringField(TEXT("graph_name"), EventGraph->GetName());
			BuildSuccessResponse(OutResponse, Result);
		}

	} // anonymous namespace

	void RegisterBlueprintHandlers(FMCPCommandRegistry& Registry)
	{
		// Stable wire-type strings avoid rename churn for callers.
		Registry.Register(TEXT("create_blueprint"),                              &HandleCreateBlueprint);
		Registry.Register(TEXT("add_component_to_blueprint"),                    &HandleAddComponentToBlueprint);
		Registry.Register(TEXT("set_component_property"),                        &HandleSetComponentProperty);
		Registry.Register(TEXT("compile_blueprint"),                             &HandleCompileBlueprint);
		Registry.Register(TEXT("compile_and_save_blueprint"),                    &HandleCompileAndSaveBlueprint);
		Registry.Register(TEXT("set_blueprint_property"),                        &HandleSetBlueprintProperty);
		Registry.Register(TEXT("set_blueprint_variable_default"),                &HandleSetBlueprintVariableDefault);
		Registry.Register(TEXT("set_static_mesh_properties"),                    &HandleSetStaticMeshProperties);
		Registry.Register(TEXT("set_physics_properties"),                        &HandleSetPhysicsProperties);
		Registry.Register(TEXT("set_pawn_properties"),                           &HandleSetPawnProperties);
		Registry.Register(TEXT("add_blueprint_event_node"),                      &HandleAddBlueprintEventNode);
		Registry.Register(TEXT("add_blueprint_function_node"),                   &HandleAddBlueprintFunctionNode);
		Registry.Register(TEXT("add_blueprint_variable"),                        &HandleAddBlueprintVariable);
		Registry.Register(TEXT("add_blueprint_function_graph"),                  &HandleAddBlueprintFunctionGraph);
		Registry.Register(TEXT("add_blueprint_variable_get_node"),               &HandleAddBlueprintVariableGetNode);
		Registry.Register(TEXT("add_blueprint_variable_set_node"),               &HandleAddBlueprintVariableSetNode);
		Registry.Register(TEXT("add_blueprint_variable_assignment"),             &HandleAddBlueprintVariableAssignment);
		Registry.Register(TEXT("add_blueprint_timer"),                           &HandleAddBlueprintTimer);
		Registry.Register(TEXT("add_blueprint_control_node"),                    &HandleAddBlueprintControlNode);
		Registry.Register(TEXT("add_blueprint_cast_node"),                       &HandleAddBlueprintCastNode);
		Registry.Register(TEXT("add_blueprint_parent_function_call"),            &HandleAddBlueprintParentFunctionCall);
		Registry.Register(TEXT("override_blueprint_parent_member"),              &HandleOverrideBlueprintParentMember);
		Registry.Register(TEXT("add_blueprint_math_node"),                       &HandleAddBlueprintMathNode);
		Registry.Register(TEXT("add_blueprint_self_reference"),                  &HandleAddBlueprintSelfReference);
		Registry.Register(TEXT("add_blueprint_get_self_component_reference"),    &HandleAddBlueprintGetSelfComponentReference);
		Registry.Register(TEXT("connect_blueprint_nodes"),                       &HandleConnectBlueprintNodes);
		Registry.Register(TEXT("show_blueprint_pin_links"),                      &HandleShowBlueprintPinLinks);
		Registry.Register(TEXT("disconnect_blueprint_pin"),                      &HandleDisconnectBlueprintPin);
		Registry.Register(TEXT("delete_blueprint_nodes"),                        &HandleDeleteBlueprintNodes);
		Registry.Register(TEXT("find_blueprint_nodes"),                          &HandleFindBlueprintNodes);
	}
}
