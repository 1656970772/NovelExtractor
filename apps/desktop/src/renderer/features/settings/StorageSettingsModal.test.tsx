/* @vitest-environment jsdom */
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopSettingsDto, ProviderViewDto } from "../../../shared/ipcTypes";
import { StorageSettingsModal } from "./StorageSettingsModal";

afterEach(() => cleanup());

const settings: DesktopSettingsDto = {
  defaultProjectStorageDirectory: "C:\\NovelExtractor\\projects",
  effectiveProjectStorageDirectory: "C:\\NovelExtractor\\projects",
  retryModels: [
    { providerConfigId: "deepseek", modelId: "deepseek-v4-flash" },
    { providerConfigId: "minimax", modelId: "MiniMax-M2.7" }
  ],
  retryModelsConfigured: true,
  stagedBatching: {
    candidateScreeningBatchSize: 4,
    mergeBatchSize: 3
  }
};

const providers: ProviderViewDto[] = [
  {
    id: "deepseek",
    presetId: "deepseek",
    displayName: "DeepSeek",
    kind: "openai-compatible",
    models: [
      {
        id: "deepseek-v4-flash",
        displayName: "DeepSeek V4 Flash",
        enabled: true,
        isDefault: true
      },
      {
        id: "deepseek-v4-pro",
        displayName: "DeepSeek V4 Pro",
        enabled: true,
        isDefault: false
      }
    ],
    hasApiKey: true,
    enabled: true
  },
  {
    id: "minimax",
    presetId: "minimax",
    displayName: "MiniMax",
    kind: "openai-compatible",
    models: [
      {
        id: "MiniMax-M2.7",
        displayName: "MiniMax M2.7",
        enabled: true,
        isDefault: true
      }
    ],
    hasApiKey: true,
    enabled: true
  }
];

function renderModal(
  overrides: Partial<ComponentProps<typeof StorageSettingsModal>> = {}
) {
  const onSaveSettings = vi.fn().mockResolvedValue(undefined);
  const props: ComponentProps<typeof StorageSettingsModal> = {
    open: true,
    providers,
    settings,
    onClose: vi.fn(),
    onSaveSettings,
    ...overrides
  };

  render(<StorageSettingsModal {...props} />);
  return { onSaveSettings };
}

describe("StorageSettingsModal retry models", () => {
  it("keeps the save action outside the scrolling category content", async () => {
    const user = userEvent.setup();
    renderModal();

    const dialog = screen.getByRole("dialog", { name: "设置" });
    const formBody = dialog.querySelector(".settings-modal__form-body");
    const footer = dialog.querySelector(".settings-modal__footer");
    const saveButton = screen.getByRole("button", { name: "保存设置" });

    expect(formBody).toBeInstanceOf(HTMLElement);
    expect(footer).toBeInstanceOf(HTMLElement);
    expect(formBody).not.toContainElement(saveButton);
    expect(footer).toContainElement(saveButton);

    await user.click(screen.getByRole("button", { name: "提取" }));

    expect(screen.getByRole("button", { name: "保存设置" })).toBe(saveButton);
    expect(formBody).toHaveTextContent("自动切换模型");
  });

  it("adds, removes and reorders retry models before saving the ordered references", async () => {
    const user = userEvent.setup();
    const { onSaveSettings } = renderModal();

    await user.click(screen.getByRole("button", { name: "提取" }));

    const retryList = screen.getByRole("list");
    expect(within(retryList).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      expect.stringContaining("DeepSeek V4 Flash"),
      expect.stringContaining("MiniMax M2.7")
    ]);

    await user.click(screen.getByRole("button", { name: "下移 DeepSeek / DeepSeek V4 Flash" }));
    await user.click(screen.getByRole("button", { name: "移除 MiniMax / MiniMax M2.7" }));
    await user.selectOptions(screen.getByLabelText("添加模型"), JSON.stringify([
      "deepseek",
      "deepseek-v4-pro"
    ]));
    await user.click(screen.getByRole("button", { name: "添加" }));
    await user.click(screen.getByRole("button", { name: "保存设置" }));

    expect(onSaveSettings).toHaveBeenCalledWith({
      projectStorageDirectory: undefined,
      retryModels: [
        { providerConfigId: "deepseek", modelId: "deepseek-v4-flash" },
        { providerConfigId: "deepseek", modelId: "deepseek-v4-pro" }
      ]
    });
  });

  it("keeps an unavailable saved model visible and removable", async () => {
    const user = userEvent.setup();
    const unavailableSettings: DesktopSettingsDto = {
      ...settings,
      retryModels: [{ providerConfigId: "removed-provider", modelId: "old-model" }],
      retryModelsConfigured: true
    };
    const { onSaveSettings } = renderModal({ settings: unavailableSettings });

    await user.click(screen.getByRole("button", { name: "提取" }));

    expect(screen.getByText("当前不可用")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "移除 removed-provider / old-model" })
    );
    expect(screen.getByText("未配置候选，跨模型重试已禁用。")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "保存设置" }));
    expect(onSaveSettings).toHaveBeenCalledWith({
      projectStorageDirectory: undefined,
      retryModels: []
    });
  });

  it("does not materialize untouched legacy retry or batching settings", async () => {
    const user = userEvent.setup();
    const automaticSettings: DesktopSettingsDto = {
      ...settings,
      retryModels: [],
      retryModelsConfigured: false
    };
    const { onSaveSettings } = renderModal({ settings: automaticSettings });

    await user.click(screen.getByRole("button", { name: "保存设置" }));

    expect(onSaveSettings).toHaveBeenCalledWith({
      projectStorageDirectory: undefined
    });
  });

  it("shows configured batching defaults and saves valid batch sizes", async () => {
    const user = userEvent.setup();
    const { onSaveSettings } = renderModal();

    await user.click(screen.getByRole("button", { name: "提取" }));
    const screeningInput = screen.getByRole("spinbutton", { name: "候选匹配批量上限" });
    const mergeInput = screen.getByRole("spinbutton", { name: "整卡合并批量上限" });

    expect(screeningInput).toHaveAttribute("min", "1");
    expect(screeningInput).toHaveAttribute("max", "20");
    expect(screeningInput).toHaveValue(4);
    expect(mergeInput).toHaveAttribute("min", "1");
    expect(mergeInput).toHaveAttribute("max", "10");
    expect(mergeInput).toHaveValue(3);
    expect(screen.getByText("范围 1–20，默认 4；1 = 逐个处理（关闭批量）")).toBeInTheDocument();
    expect(screen.getByText("范围 1–10，默认 3；1 = 逐个处理（关闭批量）")).toBeInTheDocument();
    expect(screen.getByText(/系统仍会按上下文预算和安全规则缩小批次/)).toBeInTheDocument();
    expect(screen.getByText(/对之后启动或恢复的处理生效/)).toBeInTheDocument();

    await user.clear(screeningInput);
    await user.type(screeningInput, "21");
    expect(screeningInput).toBeInvalid();
    await user.click(screen.getByRole("button", { name: "保存设置" }));
    expect(onSaveSettings).not.toHaveBeenCalled();

    await user.clear(screeningInput);
    await user.type(screeningInput, "8");
    await user.clear(mergeInput);
    await user.type(mergeInput, "5");
    await user.click(screen.getByRole("button", { name: "保存设置" }));

    expect(onSaveSettings).toHaveBeenCalledWith({
      projectStorageDirectory: undefined,
      retryModels: settings.retryModels,
      stagedBatching: {
        candidateScreeningBatchSize: 8,
        mergeBatchSize: 5
      }
    });
  });
});
