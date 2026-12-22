// Copyright Noah Butcher. All Rights Reserved.
#include "GraphTraversalHandlers.h"
#include "MCPCommandRegistry.h"
#include "MCPResponseBuilder.h"
#include "RigVMModelAccess.h"
#include "Algo/AllOf.h"
#include "Editor.h"
#include "Kismet2/CompilerResultsLog.h"
#include "Logging/TokenizedMessage.h"
#include "Misc/CoreMisc.h"
#include "RigVMCore/RigVMExternalVariable.h"
#include "RigVMModel/Nodes/RigVMTemplateNode.h"
#include "RigVMModel/Nodes/RigVMUnitNode.h"
#include "RigVMModel/Nodes/RigVMVariableNode.h"
#include "RigVMModel/RigVMClient.h"
#include "RigVMModel/RigVMController.h"
#include "RigVMModel/RigVMControllerActions.h"
#include "RigVMModel/RigVMFunctionLibrary.h"
#include "RigVMModel/RigVMGraph.h"
#include "RigVMModel/RigVMLink.h"
#include "RigVMModel/RigVMNode.h"
#include "RigVMModel/RigVMPin.h"
#if __has_include("RigVMEditorAsset.h")
#include "RigVMEditorAsset.h"
#else
#include "RigVMBlueprint.h"
#endif
#include "UObject/Package.h"

namespace UEMCP::RigVMAuthoring
{
using FJson = TSharedPtr<FJsonObject>;
constexpr int32 MaxOperations = 64;

struct FFailure
{
	FString Code, Message;
	bool Set(const TCHAR* InCode, const FString& InMessage) { Code = InCode; Message = InMessage; return false; }
};

// The controller explains a refusal only through the script exception handler, so listen there.
struct FEngineMessages
{
	TArray<FString> Errors;
	FScopedScriptExceptionHandler Handler;
	FEngineMessages() : Handler([this](ELogVerbosity::Type Verbosity, const TCHAR* Message, const TCHAR*)
	{
		if (Verbosity <= ELogVerbosity::Error) Errors.Add(Message);
	}) {}
	FString Text() const { return Errors.IsEmpty() ? FString(TEXT("Unreal gave no reason")) : FString::Join(Errors, TEXT(" | ")); }
};

bool EditorIsIdle(FJson& Out)
{
	if (GEditor && !GEditor->PlayWorld && !GEditor->IsPlaySessionInProgress() && !GIsTransacting) return true;
	BuildErrorResponse(Out, TEXT("Requires an idle editor outside PIE and Undo/Redo"), TEXT("EDITOR_BUSY"));
	return false;
}

/** One edit being applied: the graph, its controller and the nodes the caller will want back. */
struct FEdit
{
	URigVMGraph* Graph = nullptr;
	URigVMController* Controller = nullptr;
	FEngineMessages* Engine = nullptr;
	TSet<FString> Touched;

	URigVMPin* FindPin(const FJson& Op, const TCHAR* Field, FFailure& Failure) const
	{
		FString Path;
		URigVMPin* Pin = Op->TryGetStringField(Field, Path) ? Graph->FindPin(Path) : nullptr;
		if (!Pin) Failure.Set(TEXT("PIN_NOT_FOUND"), FString::Printf(TEXT("No pin %s in this graph. Use a path from get_rigvm_graph, like Node.Pin"), *Path));
		return Pin;
	}
	URigVMNode* FindNode(const FJson& Op, FFailure& Failure) const
	{
		FString Name;
		URigVMNode* Node = Op->TryGetStringField(TEXT("node"), Name) && !Name.IsEmpty() ? Graph->FindNodeByName(*Name) : nullptr;
		if (!Node) Failure.Set(TEXT("NODE_NOT_FOUND"), FString::Printf(TEXT("No node %s in this graph"), *Name));
		return Node;
	}
};

bool ReadPosition(const FJson& Op, FVector2D& Out, FFailure& Failure)
{
	const TArray<TSharedPtr<FJsonValue>>* Values = nullptr;
	if (!Op->HasField(TEXT("position"))) return true;
	if (!Op->TryGetArrayField(TEXT("position"), Values) || Values->Num() != 2 || !(*Values)[0]->TryGetNumber(Out.X) || !(*Values)[1]->TryGetNumber(Out.Y) ||
		!FMath::IsFinite(Out.X) || !FMath::IsFinite(Out.Y)) return Failure.Set(TEXT("INVALID_PARAMS"), TEXT("position must be [x, y]"));
	return true;
}

// FRigVMExternalVariable hid its fields behind accessors in a later engine release.
template <typename T> FName VariableName(const T& Variable)
{
	if constexpr (requires { Variable.GetName(); }) return Variable.GetName(); else return Variable.Name;
}
template <typename T> UObject* VariableTypeObject(const T& Variable)
{
	if constexpr (requires { Variable.GetCPPTypeObject(); }) return const_cast<UObject*>(static_cast<const UObject*>(Variable.GetCPPTypeObject())); else return Variable.TypeObject;
}

URigVMNode* AddVariable(FEdit& Edit, const FJson& Op, const FString& Variable, const FVector2D& Position, const FString& Name, FFailure& Failure)
{
	FString Access;
	if (!Op->TryGetStringField(TEXT("access"), Access) || (Access != TEXT("get") && Access != TEXT("set")))
	{
		Failure.Set(TEXT("INVALID_PARAMS"), TEXT("A variable node needs access: get or set"));
		return nullptr;
	}
	FString Type, Known;
	UObject* TypeObject = nullptr;
	auto Consider = [&](FName Candidate, const FString& CandidateType, UObject* CandidateObject)
	{
		Known += (Known.IsEmpty() ? TEXT("") : TEXT(", ")) + Candidate.ToString();
		// Local variables come first and shadow the asset's own.
		if (Type.IsEmpty() && Candidate == FName(*Variable)) { Type = CandidateType; TypeObject = CandidateObject; }
	};
	for (const FRigVMGraphVariableDescription& Local : Edit.Graph->GetLocalVariables(true)) Consider(Local.Name, Local.CPPType, Local.CPPTypeObject);
	if (Edit.Controller->GetExternalVariablesDelegate.IsBound())
		for (const FRigVMExternalVariable& External : Edit.Controller->GetExternalVariablesDelegate.Execute(Edit.Graph))
			Consider(VariableName(External), External.GetExtendedCPPType().ToString(), VariableTypeObject(External));
	if (Type.IsEmpty())
	{
		Failure.Set(TEXT("VARIABLE_NOT_FOUND"), FString::Printf(TEXT("The rig has no variable %s. It has: %s"), *Variable, Known.IsEmpty() ? TEXT("none") : *Known));
		return nullptr;
	}
	return Edit.Controller->AddVariableNode(*Variable, Type, TypeObject, Access == TEXT("get"), FString(), Position, Name, true, false);
}

bool AddNode(FEdit& Edit, const FJson& Op, FFailure& Failure)
{
	FString Name, Struct, Template, Variable, Method = TEXT("Execute");
	const int32 Sources = Op->TryGetStringField(TEXT("struct"), Struct) + Op->TryGetStringField(TEXT("template"), Template) + Op->TryGetStringField(TEXT("variable"), Variable);
	if (Sources != 1) return Failure.Set(TEXT("INVALID_PARAMS"), TEXT("Give exactly one of struct, template or variable"));
	if (!Op->TryGetStringField(TEXT("name"), Name) || Name.IsEmpty() || Name.Len() > 128) return Failure.Set(TEXT("INVALID_PARAMS"), TEXT("A new node needs a name"));
	if (Edit.Graph->FindNodeByName(*Name)) return Failure.Set(TEXT("DUPLICATE_NAME"), FString::Printf(TEXT("A node named %s already exists"), *Name));
	Op->TryGetStringField(TEXT("method"), Method);
	FVector2D Position = FVector2D::ZeroVector;
	if (!ReadPosition(Op, Position, Failure)) return false;

	URigVMNode* Node = nullptr;
	if (!Struct.IsEmpty())
	{
		UScriptStruct* Unit = FindObject<UScriptStruct>(nullptr, *Struct);
		if (!Unit) return Failure.Set(TEXT("NODE_TYPE_NOT_FOUND"), FString::Printf(TEXT("No struct %s. Search with find_rigvm_node_types"), *Struct));
		Node = Edit.Controller->AddUnitNode(Unit, *Method, Position, Name, true, false);
	}
	else if (!Template.IsEmpty()) Node = Edit.Controller->AddTemplateNode(*Template, Position, Name, true, false);
	else
	{
		Node = AddVariable(Edit, Op, Variable, Position, Name, Failure);
		if (!Failure.Code.IsEmpty()) return false;
	}
	if (!Node) return Failure.Set(TEXT("OPERATION_REFUSED"), Edit.Engine->Text());
	// Later operations in the same call address the node by the requested name.
	if (Node->GetName() != Name) return Failure.Set(TEXT("INVALID_NAME"), FString::Printf(TEXT("Unreal would name this node %s. Use that name"), *Node->GetName()));
	Edit.Touched.Add(Name);
	return true;
}

// A link on a parent or child pin also decides this pin's value.
bool IsDriven(const URigVMPin* Pin)
{
	if (!Pin->GetSourceLinks(true).IsEmpty()) return true;
	for (const URigVMPin* Parent = Pin->GetParentPin(); Parent; Parent = Parent->GetParentPin()) if (!Parent->GetSourceLinks(false).IsEmpty()) return true;
	return false;
}

bool SetDefault(FEdit& Edit, const FJson& Op, FFailure& Failure)
{
	URigVMPin* Pin = Edit.FindPin(Op, TEXT("pin"), Failure);
	if (!Pin) return false;
	const FString Path = Pin->GetPinPath();
	FString Value;
	if (!Op->TryGetStringField(TEXT("value"), Value)) return Failure.Set(TEXT("INVALID_PARAMS"), TEXT("value must be a string in Unreal text form, such as 1.5, True or (X=1.0,Y=0.0,Z=0.0)"));
	if (Pin->GetDirection() == ERigVMPinDirection::Output || Pin->GetDirection() == ERigVMPinDirection::Hidden || Pin->IsExecuteContext())
		return Failure.Set(TEXT("PIN_NOT_EDITABLE"), FString::Printf(TEXT("%s has no editable default"), *Path));
	if (IsDriven(Pin)) return Failure.Set(TEXT("INPUT_CONNECTED"), FString::Printf(TEXT("%s gets its value from a link, so a default would have no effect. Disconnect it first"), *Path));
	if (!Pin->IsValidDefaultValue(Value)) return Failure.Set(TEXT("INVALID_VALUE"), FString::Printf(TEXT("%s is not a valid %s for %s"), *Value, *Pin->GetCPPType(), *Path));
	if (!Edit.Controller->SetPinDefaultValue(Path, Value, true, true, false, false)) return Failure.Set(TEXT("OPERATION_REFUSED"), Edit.Engine->Text());
	Edit.Touched.Add(Pin->GetNode()->GetName());
	return true;
}

bool Link(FEdit& Edit, const FJson& Op, bool bConnect, FFailure& Failure)
{
	URigVMPin* Source = Edit.FindPin(Op, TEXT("source"), Failure);
	URigVMPin* Target = Source ? Edit.FindPin(Op, TEXT("target"), Failure) : nullptr;
	if (!Target) return false;
	const FString SourcePath = Source->GetPinPath(), TargetPath = Target->GetPinPath();
	auto Exists = [&]
	{
		return Edit.Graph->GetLinks().ContainsByPredicate([&](const URigVMLink* Candidate)
		{
			return Candidate && Candidate->GetSourcePin() && Candidate->GetTargetPin() && Candidate->GetSourcePin()->GetPinPath() == SourcePath && Candidate->GetTargetPin()->GetPinPath() == TargetPath;
		});
	};
	bool bDone = false;
	if (bConnect)
	{
		bool bReplace = false;
		Op->TryGetBoolField(TEXT("replace"), bReplace);
		if (IsDriven(Target) && !bReplace) return Failure.Set(TEXT("INPUT_CONNECTED"), FString::Printf(TEXT("%s already has a link. Pass replace: true to replace it"), *TargetPath));
		bDone = Edit.Controller->AddLink(SourcePath, TargetPath, true, false);
	}
	else
	{
		if (!Exists()) return Failure.Set(TEXT("LINK_NOT_FOUND"), FString::Printf(TEXT("No link from %s to %s"), *SourcePath, *TargetPath));
		bDone = Edit.Controller->BreakLink(SourcePath, TargetPath, true, false);
	}
	if (!bDone || Exists() != bConnect) return Failure.Set(TEXT("OPERATION_REFUSED"), Edit.Engine->Text());
	Edit.Touched.Add(SourcePath.Left(SourcePath.Find(TEXT("."))));
	Edit.Touched.Add(TargetPath.Left(TargetPath.Find(TEXT("."))));
	return true;
}

bool Apply(FEdit& Edit, const FJson& Op, FFailure& Failure)
{
	FString Kind;
	if (!Op || !Op->TryGetStringField(TEXT("op"), Kind)) return Failure.Set(TEXT("INVALID_PARAMS"), TEXT("Each operation needs op"));
	if (Kind == TEXT("add_node")) return AddNode(Edit, Op, Failure);
	if (Kind == TEXT("set_default")) return SetDefault(Edit, Op, Failure);
	if (Kind == TEXT("connect") || Kind == TEXT("disconnect")) return Link(Edit, Op, Kind == TEXT("connect"), Failure);
	if (Kind != TEXT("remove_node") && Kind != TEXT("move_node")) return Failure.Set(TEXT("INVALID_PARAMS"), FString::Printf(TEXT("Unknown op %s"), *Kind));

	URigVMNode* Node = Edit.FindNode(Op, Failure);
	if (!Node) return false;
	const FString Name = Node->GetName();
	if (Kind == TEXT("remove_node"))
	{
		if (!Edit.Controller->RemoveNodeByName(*Name, true, false) || Edit.Graph->FindNodeByName(*Name)) return Failure.Set(TEXT("OPERATION_REFUSED"), Edit.Engine->Text());
		Edit.Touched.Remove(Name);
		return true;
	}
	FVector2D Position = Node->GetPosition();
	if (!Op->HasField(TEXT("position"))) return Failure.Set(TEXT("INVALID_PARAMS"), TEXT("move_node needs position"));
	if (!ReadPosition(Op, Position, Failure)) return false;
	if (!Edit.Controller->SetNodePositionByName(*Name, Position, true, false, false) && Node->GetPosition() != Position) return Failure.Set(TEXT("OPERATION_REFUSED"), Edit.Engine->Text());
	Edit.Touched.Add(Name);
	return true;
}

template <typename T> bool IsStackDisabled(const T* Stack)
{
	if constexpr (requires { Stack->IsDisabled(); }) return Stack->IsDisabled(); else return false;
}

URigVMGraph* ChooseGraph(const FRigVMTarget& Target, const FJson& Params, FJson& Out)
{
	URigVMGraph* Graph = nullptr;
	FString Path;
	if (Params->TryGetStringField(TEXT("graph_path"), Path))
	{
		for (URigVMGraph* Candidate : Target.Client->GetAllModels(true, true)) if (Candidate && Candidate->GetNodePath() == Path) Graph = Candidate;
	}
	else Graph = Target.Client->GetDefaultModel();
	if (!Graph) BuildErrorResponse(Out, TEXT("No graph at that graph_path. Use a path from get_rigvm_graph"), TEXT("GRAPH_NOT_FOUND"));
	else if (Graph->IsA<URigVMFunctionLibrary>())
	{
		BuildErrorResponse(Out, TEXT("That path is the function library, which holds functions rather than nodes. Choose a graph inside it"), TEXT("GRAPH_NOT_EDITABLE"));
		return nullptr;
	}
	return Graph;
}

void AddTouchedNodes(const FJson& Model, const FString& GraphPath, const TSet<FString>& Touched, FJsonObject& Result)
{
	TArray<TSharedPtr<FJsonValue>> Nodes;
	for (const TSharedPtr<FJsonValue>& Graph : Model->GetArrayField(TEXT("graphs")))
	{
		if (Graph->AsObject()->GetStringField(TEXT("path")) != GraphPath) continue;
		for (const TSharedPtr<FJsonValue>& Node : Graph->AsObject()->GetArrayField(TEXT("nodes")))
			if (Touched.Contains(Node->AsObject()->GetStringField(TEXT("name")))) Nodes.Add(Node);
	}
	Result.SetArrayField(TEXT("nodes"), Nodes);
}

void EditGraph(const FJson& Params, FJson& Out)
{
	FRigVMTarget Target;
	if (!ResolveRigVMTarget(Params, Target, Out) || !EditorIsIdle(Out)) return;
	const TArray<TSharedPtr<FJsonValue>>* Operations = nullptr;
	FString Expected;
	if (!Params->TryGetStringField(TEXT("expected_revision"), Expected) || !Params->TryGetArrayField(TEXT("operations"), Operations) || Operations->IsEmpty() || Operations->Num() > MaxOperations)
	{
		BuildErrorResponse(Out, TEXT("Supply expected_revision and 1 to 64 operations"), TEXT("INVALID_PARAMS"));
		return;
	}
	const FJson Before = ReadRigVMModel(Target, MaxRigVMPins, Out);
	if (!Before) return;
	const FString Revision = Before->GetStringField(TEXT("revision"));
	if (Expected != Revision)
	{
		BuildErrorResponse(Out, TEXT("The rig changed since it was read. Read get_rigvm_graph again and pass its revision"), TEXT("STALE_GRAPH"));
		return;
	}
	URigVMGraph* Graph = ChooseGraph(Target, Params, Out);
	if (!Graph) return;
	const FString GraphPath = Graph->GetNodePath();
	URigVMController* Controller = Target.Client->GetOrCreateController(Graph);
	URigVMActionStack* Stack = Controller ? Controller->GetActionStack() : nullptr;
	// Without a working action stack nothing could be rolled back or undone.
	if (!Stack || IsStackDisabled(Stack))
	{
		BuildErrorResponse(Out, TEXT("Unreal has no undo history for this graph, so it can't be edited safely"), TEXT("GRAPH_NOT_EDITABLE"));
		return;
	}

	UPackage* Package = Target.Asset->GetOutermost();
	const bool bWasDirty = Package->IsDirty();
	FEngineMessages Engine;
	FEdit Edit{ Graph, Controller, &Engine, {} };
	FFailure Failure;
	int32 Index = 0;
	Controller->OpenUndoBracket(TEXT("Edit RigVM graph"));
	for (; Index < Operations->Num(); ++Index)
	{
		const TSharedPtr<FJsonObject>* Op = nullptr;
		Engine.Errors.Reset();
		if (!(*Operations)[Index]->TryGetObject(Op)) { Failure.Set(TEXT("INVALID_PARAMS"), TEXT("Each operation must be an object")); break; }
		if (!Apply(Edit, *Op, Failure)) break;
	}
	if (Failure.Code.IsEmpty())
	{
		Controller->CloseUndoBracket();
		const FJson After = ReadRigVMModel(Target, MaxRigVMPins, Out);
		if (!After)
		{
			// The edit grew the rig past what can be read back, so no later edit could be guarded.
			Controller->Undo();
			FJson Ignored;
			const FJson Restored = ReadRigVMModel(Target, MaxRigVMPins, Ignored);
			if (!Restored || Restored->GetStringField(TEXT("revision")) != Revision)
			{
				BuildErrorResponse(Out, TEXT("The edited rig would exceed the readable size limit and Unreal could not put the graph back exactly. Read get_rigvm_graph before continuing; the asset is unsaved"), TEXT("ROLLBACK_INCOMPLETE"));
				return;
			}
			Package->SetDirtyFlag(bWasDirty);
			BuildErrorResponse(Out, TEXT("The edited rig would exceed the readable size limit, so the edit was undone"), TEXT("RIGVM_INSPECTION_LIMIT"));
			return;
		}
		Package->MarkPackageDirty();
		TSharedRef<FJsonObject> Result = MakeShared<FJsonObject>();
		Result->SetStringField(TEXT("asset_path"), Target.Package);
		Result->SetStringField(TEXT("graph_path"), GraphPath);
		Result->SetNumberField(TEXT("applied"), Operations->Num());
		Result->SetStringField(TEXT("previous_revision"), Revision);
		Result->SetStringField(TEXT("revision"), After->GetStringField(TEXT("revision")));
		Result->SetBoolField(TEXT("saved"), false);
		AddTouchedNodes(After, GraphPath, Edit.Touched, *Result);
		BuildSuccessResponse(Out, Result);
		return;
	}

	Controller->CancelUndoBracket();
	FJson Ignored;
	const FJson Restored = ReadRigVMModel(Target, MaxRigVMPins, Ignored);
	if (!Restored || Restored->GetStringField(TEXT("revision")) != Revision)
	{
		BuildErrorResponse(Out, FString::Printf(TEXT("operations[%d] failed (%s) and Unreal could not put the graph back exactly. Read get_rigvm_graph before continuing; the asset is unsaved"), Index, *Failure.Message), TEXT("ROLLBACK_INCOMPLETE"));
		return;
	}
	Package->SetDirtyFlag(bWasDirty);
	BuildErrorResponse(Out, FString::Printf(TEXT("operations[%d]: %s. Nothing was changed"), Index, *Failure.Message), *Failure.Code);
}

template <typename THost> void Recompile(THost* Host, UObject* HostObject)
{
	if constexpr (requires { Host->RecompileVM(); }) Host->RecompileVM();
#if !__has_include("RigVMEditorAsset.h")
	else if (URigVMBlueprint* Blueprint = Cast<URigVMBlueprint>(HostObject)) Blueprint->RecompileVM();
#endif
}

const FCompilerResultsLog* CompileLog(UObject* HostObject)
{
#if __has_include("RigVMEditorAsset.h")
	const IRigVMEditorAssetInterface* Editor = Cast<IRigVMEditorAssetInterface>(HostObject);
#else
	const URigVMBlueprint* Editor = Cast<URigVMBlueprint>(HostObject);
#endif
	return Editor ? &Editor->GetCompileLog() : nullptr;
}

void Compile(const FJson& Params, FJson& Out)
{
	FRigVMTarget Target;
	if (!ResolveRigVMTarget(Params, Target, Out) || !EditorIsIdle(Out)) return;
	const FCompilerResultsLog* Log = CompileLog(Target.HostObject);
	if (!Log)
	{
		BuildErrorResponse(Out, TEXT("This asset's compile results can't be read"), TEXT("COMPILE_UNSUPPORTED"));
		return;
	}
	TArray<TSharedPtr<FJsonValue>> Errors, Warnings;
	TSet<FString> Seen;
	{
		FEngineMessages Engine;
		Recompile(Target.Host, Target.HostObject);
		for (const FString& Error : Engine.Errors) if (!Seen.Contains(Error)) { Seen.Add(Error); Errors.Add(MakeShared<FJsonValueString>(Error)); }
	}
	for (const TSharedRef<FTokenizedMessage>& Message : Log->Messages)
	{
		const FString Text = Message->ToText().ToString();
		const bool bError = Message->GetSeverity() == EMessageSeverity::Error;
		if ((!bError && Message->GetSeverity() != EMessageSeverity::Warning) || Seen.Contains(Text)) continue;
		Seen.Add(Text);
		(bError ? Errors : Warnings).Add(MakeShared<FJsonValueString>(Text));
	}
	TSharedRef<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetStringField(TEXT("asset_path"), Target.Package);
	Result->SetBoolField(TEXT("compiled"), Errors.IsEmpty());
	Result->SetArrayField(TEXT("errors"), Errors);
	Result->SetArrayField(TEXT("warnings"), Warnings);
	Result->SetBoolField(TEXT("dirty"), Target.Asset->GetOutermost()->IsDirty());
	Result->SetBoolField(TEXT("saved"), false);
	BuildSuccessResponse(Out, Result);
}

FJson DescribeUnit(const UScriptStruct& Unit)
{
	FJson Row = MakeShared<FJsonObject>();
	Row->SetStringField(TEXT("struct"), Unit.GetPathName());
	Row->SetStringField(TEXT("display_name"), Unit.GetDisplayNameText().ToString());
	Row->SetStringField(TEXT("category"), Unit.GetMetaData(TEXT("Category")));
	TArray<TSharedPtr<FJsonValue>> Pins;
	for (TFieldIterator<FProperty> It(&Unit); It; ++It)
	{
		const bool bIn = It->HasMetaData(TEXT("Input")) || It->HasMetaData(TEXT("Visible")), bOut = It->HasMetaData(TEXT("Output"));
		if (!bIn && !bOut) continue;
		FJson Pin = MakeShared<FJsonObject>();
		Pin->SetStringField(TEXT("name"), It->GetName());
		FString Extended;
		Pin->SetStringField(TEXT("type"), It->GetCPPType(&Extended) + Extended);
		Pin->SetStringField(TEXT("direction"), bIn && bOut ? TEXT("IO") : bIn ? TEXT("Input") : TEXT("Output"));
		Pins.Add(MakeShared<FJsonValueObject>(Pin));
	}
	Row->SetArrayField(TEXT("pins"), Pins);
	return Row;
}

void FindNodeTypes(const FJson& Params, FJson& Out)
{
	FString Query;
	int32 Limit = 20;
	if (!Params || !Params->TryGetStringField(TEXT("query"), Query) || Query.TrimStartAndEnd().IsEmpty() || Query.Len() > 128 ||
		(Params->HasField(TEXT("limit")) && (!Params->TryGetNumberField(TEXT("limit"), Limit) || Limit < 1 || Limit > 50)))
	{
		BuildErrorResponse(Out, TEXT("Supply query, and an optional limit from 1 to 50"), TEXT("INVALID_PARAMS"));
		return;
	}
	TArray<FString> Words;
	Query.ParseIntoArrayWS(Words);
	auto Matches = [&Words](const FString& Text) { return Algo::AllOf(Words, [&Text](const FString& Word) { return Text.Contains(Word); }); };
	TArray<TSharedPtr<FJsonValue>> Units, Templates;
	int32 Total = 0;
	TSet<UScriptStruct*> Seen;
	for (UScriptStruct* Unit : URigVMController::GetRegisteredUnitStructs())
	{
		if (!Unit || Seen.Contains(Unit) || Unit->HasMetaData(TEXT("Abstract")) || Unit->HasMetaData(TEXT("Deprecated"))) continue;
		Seen.Add(Unit);
		if (!Matches(Unit->GetName() + TEXT(" ") + Unit->GetDisplayNameText().ToString() + TEXT(" ") + Unit->GetMetaData(TEXT("Keywords")) + TEXT(" ") + Unit->GetMetaData(TEXT("Category")))) continue;
		if (++Total <= Limit) Units.Add(MakeShared<FJsonValueObject>(DescribeUnit(*Unit)));
	}
	for (const FString& Notation : URigVMController::GetRegisteredTemplates())
	{
		if (!Matches(Notation)) continue;
		if (++Total <= Limit) Templates.Add(MakeShared<FJsonValueString>(Notation));
	}
	TSharedRef<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetArrayField(TEXT("units"), Units);
	Result->SetArrayField(TEXT("templates"), Templates);
	Result->SetNumberField(TEXT("total_matches"), Total);
	Result->SetBoolField(TEXT("truncated"), Total > Limit);
	BuildSuccessResponse(Out, Result);
}
}

namespace UEMCP
{
	void RegisterRigVMAuthoringHandlers(FMCPCommandRegistry& Registry)
	{
		Registry.Register(TEXT("find_rigvm_node_types"), &RigVMAuthoring::FindNodeTypes);
		Registry.Register(TEXT("edit_rigvm_graph"), &RigVMAuthoring::EditGraph);
		Registry.Register(TEXT("compile_rigvm_asset"), &RigVMAuthoring::Compile);
	}
}
