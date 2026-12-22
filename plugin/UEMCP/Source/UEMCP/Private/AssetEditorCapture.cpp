// Copyright Noah Butcher. All Rights Reserved.
#include "AssetEditorCapture.h"

#include "Editor.h"
#include "Framework/Application/SlateApplication.h"
#include "HAL/FileManager.h"
#include "IDetailsView.h"
#include "ImageUtils.h"
#include "Layout/Children.h"
#include "Misc/App.h"
#include "Misc/Base64.h"
#include "Misc/DateTime.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "Subsystems/AssetEditorSubsystem.h"
#include "Toolkits/IToolkit.h"
#include "UObject/Object.h"
#include "UObject/SoftObjectPath.h"
#include "Widgets/SWidget.h"
#include "Widgets/SWindow.h"

namespace UEMCP
{
	FAssetEditorTarget ResolveAssetEditorTarget(const FString& AssetPath)
	{
		FAssetEditorTarget Target;
		if (AssetPath.IsEmpty())
		{
			Target.ErrorCode = TEXT("MISSING_PARAMS");
			Target.ErrorMessage = TEXT("asset_path is required");
			return Target;
		}

		// Same two-step resolution the other visual-capture handler uses: the
		// soft path handles the doubled object-path form, LoadObject the
		// package-only form.
		const FSoftObjectPath Soft(AssetPath);
		Target.Asset = Soft.TryLoad();
		if (!Target.Asset)
		{
			Target.Asset = LoadObject<UObject>(nullptr, *AssetPath);
		}
		if (!Target.Asset)
		{
			Target.ErrorCode = TEXT("ASSET_NOT_FOUND");
			Target.ErrorMessage = FString::Printf(TEXT("Could not load asset at '%s'"), *AssetPath);
			return Target;
		}

		UAssetEditorSubsystem* Subsystem = GEditor ? GEditor->GetEditorSubsystem<UAssetEditorSubsystem>() : nullptr;
		if (!Subsystem)
		{
			Target.ErrorCode = TEXT("EDITOR_NOT_OPEN");
			Target.ErrorMessage = TEXT("The asset editor subsystem is unavailable");
			return Target;
		}

		// bFocusIfOpen = false: a capture must not steal focus or reorder tabs.
		Target.Editor = Subsystem->FindEditorForAsset(Target.Asset, /*bFocusIfOpen*/ false);
		if (!Target.Editor)
		{
			Target.ErrorCode = TEXT("EDITOR_NOT_OPEN");
			Target.ErrorMessage = FString::Printf(TEXT("No asset editor is open for '%s'"), *AssetPath);
			return Target;
		}

		Target.TabManager = Target.Editor->GetAssociatedTabManager();
		return Target;
	}

	TSharedPtr<SWidget> FindDescendantByType(const TSharedPtr<SWidget>& Root, FName TypeName)
	{
		if (!Root.IsValid())
		{
			return nullptr;
		}
		TArray<TSharedRef<SWidget>> Queue;
		Queue.Add(Root.ToSharedRef());
		const int32 MaxVisited = 8192;
		for (int32 Index = 0; Index < Queue.Num() && Index < MaxVisited; ++Index)
		{
			const TSharedRef<SWidget> Widget = Queue[Index];
			if (Widget->GetType() == TypeName)
			{
				return Widget;
			}
			FChildren* Children = Widget->GetChildren();
			const int32 Count = Children ? Children->Num() : 0;
			for (int32 Child = 0; Child < Count; ++Child)
			{
				Queue.Add(Children->GetChildAt(Child));
			}
		}
		return nullptr;
	}

	FString DescribeHiddenTab(const TSharedRef<SDockTab>& Tab)
	{
		// An editor's panel sits inside the editor's own tab, which can itself be
		// behind another asset's editor, so every enclosing tab has to be in front.
		TSharedPtr<SDockTab> Current = Tab;
		for (int32 Depth = 0; Current.IsValid() && Depth < 8; ++Depth)
		{
			if (!Current->IsForeground())
			{
				return FString::Printf(TEXT("Tab '%s' is behind another tab"), *Current->GetTabLabel().ToString());
			}
			const TSharedPtr<SWindow> Window = Current->GetParentWindow();
			if (Window.IsValid() && Window->IsWindowMinimized())
			{
				return FString::Printf(TEXT("The window holding tab '%s' is minimized"), *Current->GetTabLabel().ToString());
			}
			const TSharedPtr<FTabManager> Manager = Current->GetTabManagerPtr();
			const TSharedPtr<SDockTab> Owner = Manager.IsValid()
				? FGlobalTabmanager::Get()->GetMajorTabForTabManager(Manager.ToSharedRef())
				: nullptr;
			if (Owner == Current)
			{
				break;
			}
			Current = Owner;
		}
		return FString();
	}

	bool RequireVisibleTab(const TSharedRef<SDockTab>& Tab, FString& OutErrorCode, FString& OutErrorMessage)
	{
		const FString Reason = DescribeHiddenTab(Tab);
		if (Reason.IsEmpty())
		{
			return true;
		}
		OutErrorCode = TEXT("TAB_NOT_VISIBLE");
		OutErrorMessage = FString::Printf(
			TEXT("%s, so Unreal has not laid it out and a capture or row count would be wrong. Bring it to the front in the editor, then retry"),
			*Reason);
		return false;
	}

	void CollectAssetEditorTabs(const TSharedPtr<FTabManager>& TabManager, TArray<FAssetEditorTabInfo>& OutTabs)
	{
		OutTabs.Reset();
		if (!TabManager.IsValid())
		{
			return;
		}
		const TSharedPtr<SDockTab> ActiveTab = FGlobalTabmanager::Get()->GetActiveTab();
		for (const TWeakPtr<FTabSpawnerEntry>& WeakSpawner : TabManager->CollectSpawners())
		{
			const TSharedPtr<FTabSpawnerEntry> Spawner = WeakSpawner.Pin();
			if (!Spawner.IsValid())
			{
				continue;
			}
			// A registered spawner with no live tab is not addressable.
			const TSharedPtr<SDockTab> Tab = TabManager->FindExistingLiveTab(FTabId(Spawner->GetTabType()));
			if (!Tab.IsValid())
			{
				continue;
			}
			FAssetEditorTabInfo Info;
			Info.TabId = Spawner->GetTabType().ToString();
			Info.DisplayName = Tab->GetTabLabel().ToString();
			Info.bIsActive = ActiveTab.IsValid() && ActiveTab == Tab;
			Info.bIsVisible = DescribeHiddenTab(Tab.ToSharedRef()).IsEmpty();
			// Every rendered viewport composites through an SViewport, whatever
			// SEditorViewport subclass wraps it, so one core type name answers
			// this for all of them.
			Info.bHasViewport = FindDescendantByType(Tab->GetContent(), TEXT("SViewport")).IsValid();
			OutTabs.Add(Info);
		}
	}

	TSharedPtr<SDockTab> ResolveCaptureTab(const FAssetEditorTarget& Target, const FString& TabId)
	{
		if (!Target.TabManager.IsValid())
		{
			return nullptr;
		}
		if (!TabId.IsEmpty())
		{
			return Target.TabManager->FindExistingLiveTab(FTabId(FName(*TabId)));
		}
		TArray<FAssetEditorTabInfo> Tabs;
		CollectAssetEditorTabs(Target.TabManager, Tabs);
		for (const FAssetEditorTabInfo& Info : Tabs)
		{
			if (Info.bIsActive)
			{
				return Target.TabManager->FindExistingLiveTab(FTabId(FName(*Info.TabId)));
			}
		}
		if (Tabs.IsEmpty())
		{
			return nullptr;
		}
		const FAssetEditorTabInfo* Shown = Tabs.FindByPredicate([](const FAssetEditorTabInfo& Info) { return Info.bIsVisible; });
		return Target.TabManager->FindExistingLiveTab(FTabId(FName(*(Shown ? *Shown : Tabs[0]).TabId)));
	}

	bool CanCaptureSlate()
	{
		return FApp::CanEverRender() && FSlateApplication::IsInitialized();
	}

	FString DefaultCapturePath(const FString& Stem)
	{
		const FDateTime Now = FDateTime::Now();
		const FString FileName = FPaths::MakeValidFileName(FString::Printf(
			TEXT("%s_%s-%03d.png"),
			*Stem,
			*Now.ToString(TEXT("%Y%m%d-%H%M%S")),
			Now.GetMillisecond()));
		return FPaths::ConvertRelativePathToFull(
			FPaths::Combine(FPaths::ProjectSavedDir(), TEXT("UEMCP"), TEXT("Captures"), FileName));
	}

	bool ConfineOutputPathToProject(const FString& Candidate, FString& OutAbsolutePath, FString& OutError)
	{
		FString Full = FPaths::ConvertRelativePathToFull(Candidate);
		FPaths::NormalizeFilename(Full);
		FPaths::CollapseRelativeDirectories(Full);

		FString ProjectRoot = FPaths::ConvertRelativePathToFull(FPaths::ProjectDir());
		FPaths::NormalizeDirectoryName(ProjectRoot);
		if (!ProjectRoot.EndsWith(TEXT("/")))
		{
			ProjectRoot += TEXT("/");
		}
		if (!Full.StartsWith(ProjectRoot, ESearchCase::IgnoreCase))
		{
			OutError = FString::Printf(TEXT("Capture output path '%s' resolves outside the project directory '%s'"), *Full, *ProjectRoot);
			return false;
		}
		OutAbsolutePath = Full;
		return true;
	}

	bool ResolveCaptureOutputPath(const FString& Requested, const FString& DefaultStem, FString& OutAbsolutePath, FString& OutError)
	{
		FString Candidate;
		if (Requested.IsEmpty())
		{
			Candidate = DefaultCapturePath(DefaultStem);
		}
		else if (FPaths::IsRelative(Requested))
		{
			Candidate = FPaths::Combine(FPaths::ProjectSavedDir(), TEXT("UEMCP"), TEXT("Captures"), Requested);
		}
		else
		{
			Candidate = Requested;
		}
		if (!Candidate.EndsWith(TEXT(".png")))
		{
			Candidate += TEXT(".png");
		}
		return ConfineOutputPathToProject(Candidate, OutAbsolutePath, OutError);
	}

	bool CaptureWidgetToPng(
		const TSharedRef<SWidget>& Widget,
		TArray64<uint8>& OutPng,
		FIntPoint& OutSize,
		FString& OutErrorCode,
		FString& OutErrorMessage)
	{
		if (!CanCaptureSlate())
		{
			OutErrorCode = TEXT("CAPTURE_UNSUPPORTED");
			OutErrorMessage = TEXT("No Slate renderer is available (headless or -nullrhi)");
			return false;
		}
		TArray<FColor> Pixels;
		FIntVector Size(0, 0, 0);
		if (!FSlateApplication::Get().TakeScreenshot(Widget, Pixels, Size) || Size.X <= 0 || Size.Y <= 0)
		{
			OutErrorCode = TEXT("CAPTURE_FAILED");
			OutErrorMessage = TEXT("FSlateApplication::TakeScreenshot produced no pixels for this widget");
			return false;
		}
		if (Pixels.Num() < Size.X * Size.Y)
		{
			OutErrorCode = TEXT("CAPTURE_FAILED");
			OutErrorMessage = FString::Printf(
				TEXT("TakeScreenshot returned %d pixels for a %dx%d widget"), Pixels.Num(), Size.X, Size.Y);
			return false;
		}
		OutSize = FIntPoint(Size.X, Size.Y);
		const FImageView View(Pixels.GetData(), OutSize.X, OutSize.Y);
		FImageUtils::CompressImage(OutPng, TEXT("png"), View, 0);
		if (OutPng.Num() == 0)
		{
			OutErrorCode = TEXT("CAPTURE_FAILED");
			OutErrorMessage = TEXT("PNG compression produced an empty buffer");
			return false;
		}
		return true;
	}

	bool FinishCapture(
		const TArray64<uint8>& Png,
		const FIntPoint& Size,
		const FString& OutputPath,
		bool bInline,
		const TSharedPtr<FJsonObject>& Result,
		FString& OutErrorMessage)
	{
		const FString OutputDir = FPaths::GetPath(OutputPath);
		if (!OutputDir.IsEmpty())
		{
			IFileManager::Get().MakeDirectory(*OutputDir, true);
		}
		if (!FFileHelper::SaveArrayToFile(Png, *OutputPath))
		{
			OutErrorMessage = FString::Printf(TEXT("Failed to write PNG to '%s'"), *OutputPath);
			return false;
		}

		Result->SetNumberField(TEXT("width"), Size.X);
		Result->SetNumberField(TEXT("height"), Size.Y);
		Result->SetNumberField(TEXT("byte_length"), Png.Num());
		Result->SetStringField(TEXT("mime"), TEXT("image/png"));
		Result->SetStringField(TEXT("png_path"), OutputPath);
		if (bInline)
		{
			AppendInlinePng(Result.ToSharedRef(), Png, InlineBase64MaxBytes);
		}
		return true;
	}

	void AppendInlinePng(const TSharedRef<FJsonObject>& Result, const TArray64<uint8>& Png, int64 MaxBase64Bytes)
	{
		const int64 Base64Length = ((static_cast<int64>(Png.Num()) + 2) / 3) * 4;
		if (Base64Length > MaxBase64Bytes)
		{
			Result->SetStringField(TEXT("inline_omitted"), TEXT("too_large"));
			return;
		}
		Result->SetStringField(TEXT("png_base64"), FBase64::Encode(Png.GetData(), static_cast<uint32>(Png.Num())));
	}

	IDetailsView* FindDetailsViewInTab(const TSharedPtr<SDockTab>& Tab)
	{
		if (!Tab.IsValid())
		{
			return nullptr;
		}
		const TSharedPtr<SWidget> Found = FindDescendantByType(Tab->GetContent(), TEXT("SDetailsView"));
		return Found.IsValid() ? static_cast<IDetailsView*>(Found.Get()) : nullptr;
	}

	bool ResolveDetailsView(
		const FString& AssetPath,
		const FString& TabId,
		IDetailsView*& OutView,
		FString& OutErrorCode,
		FString& OutErrorMessage)
	{
		OutView = nullptr;
		const FAssetEditorTarget Target = ResolveAssetEditorTarget(AssetPath);
		if (!Target.ErrorCode.IsEmpty())
		{
			OutErrorCode = Target.ErrorCode;
			OutErrorMessage = Target.ErrorMessage;
			return false;
		}
		const TSharedPtr<SDockTab> Tab = Target.TabManager.IsValid()
			? Target.TabManager->FindExistingLiveTab(FTabId(FName(*TabId)))
			: nullptr;
		if (!Tab.IsValid())
		{
			OutErrorCode = TEXT("TAB_NOT_FOUND");
			OutErrorMessage = FString::Printf(
				TEXT("No live tab '%s' in the editor for '%s'"), *TabId, *AssetPath);
			return false;
		}
		OutView = FindDetailsViewInTab(Tab);
		if (!OutView)
		{
			OutErrorCode = TEXT("NOT_A_DETAILS_PANEL");
			OutErrorMessage = FString::Printf(TEXT("Tab '%s' contains no SDetailsView"), *TabId);
			return false;
		}
		if (!RequireVisibleTab(Tab.ToSharedRef(), OutErrorCode, OutErrorMessage))
		{
			OutView = nullptr;
			return false;
		}
		return true;
	}
}
