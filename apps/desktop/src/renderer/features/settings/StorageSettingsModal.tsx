import { FormEvent, useEffect, useState } from "react";
import { getDefaultConfig } from "@novel-extractor/config";
import type { DesktopSettingsDto, SaveDesktopSettingsDto } from "../../../shared/ipcTypes";

export type SettingsSaveState = "idle" | "saving" | "error";
export type SettingsLoadState = "idle" | "loading" | "error";
type SettingsCategory = "storage" | "extraction";

const AUTO_SWITCH_MODEL_ON_SENSITIVE_INPUT_DEFAULT =
  getDefaultConfig().llmFailurePolicyDefaults.autoSwitchModelOnSensitiveInputByDefault;

export interface StorageSettingsModalProps {
  open: boolean;
  settings?: DesktopSettingsDto;
  loadState?: SettingsLoadState;
  saveState?: SettingsSaveState;
  errorMessage?: string;
  onClose: () => void;
  onChooseProjectDirectory?: () => Promise<string | undefined>;
  onSaveSettings: (input: SaveDesktopSettingsDto) => Promise<DesktopSettingsDto | void>;
}

export function StorageSettingsModal({
  open,
  settings,
  loadState = "idle",
  saveState = "idle",
  errorMessage,
  onClose,
  onChooseProjectDirectory,
  onSaveSettings
}: StorageSettingsModalProps) {
  const [projectDirectory, setProjectDirectory] = useState("");
  const [autoSwitchModelOnSensitiveInput, setAutoSwitchModelOnSensitiveInput] = useState(
    AUTO_SWITCH_MODEL_ON_SENSITIVE_INPUT_DEFAULT
  );
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>("storage");
  const [savedMessage, setSavedMessage] = useState<string | undefined>();
  const [isChoosingDirectory, setChoosingDirectory] = useState(false);
  const isSaving = saveState === "saving";
  const isLoading = loadState === "loading";
  const isBusy = isLoading || isSaving || isChoosingDirectory;
  const fieldValue = projectDirectory;

  useEffect(() => {
    if (!open || !settings) {
      return;
    }

    setProjectDirectory(settings.projectStorageDirectory ?? settings.effectiveProjectStorageDirectory);
    setAutoSwitchModelOnSensitiveInput(settings.autoSwitchModelOnSensitiveInput);
    setActiveCategory("storage");
    setSavedMessage(undefined);
  }, [open, settings]);

  if (!open) {
    return null;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSavedMessage(undefined);
    const trimmedDirectory = projectDirectory.trim();
    const projectStorageDirectory =
      trimmedDirectory &&
      (settings?.projectStorageDirectory !== undefined ||
        trimmedDirectory !== settings?.effectiveProjectStorageDirectory)
        ? trimmedDirectory
        : undefined;
    try {
      const savedSettings = await onSaveSettings({
        autoSwitchModelOnSensitiveInput,
        projectStorageDirectory
      });

      if (savedSettings) {
        setProjectDirectory(
          savedSettings.projectStorageDirectory ?? savedSettings.effectiveProjectStorageDirectory
        );
        setAutoSwitchModelOnSensitiveInput(savedSettings.autoSwitchModelOnSensitiveInput);
      }
      setSavedMessage("已保存");
    } catch {
      setSavedMessage(undefined);
    }
  }

  async function handleChooseDirectory(): Promise<void> {
    if (!onChooseProjectDirectory) {
      return;
    }

    setSavedMessage(undefined);
    setChoosingDirectory(true);

    try {
      const chosenDirectory = await onChooseProjectDirectory();
      if (chosenDirectory) {
        setProjectDirectory(chosenDirectory);
      }
    } finally {
      setChoosingDirectory(false);
    }
  }

  return (
    <div className="provider-modal__backdrop">
      <section
        aria-labelledby="settings-title"
        aria-modal="true"
        className="provider-modal template-modal settings-modal"
        role="dialog"
      >
        <header className="template-modal__header">
          <div className="template-modal__header-main">
            <div>
              <p className="section-kicker">Settings</p>
              <h2 id="settings-title">设置</h2>
            </div>
          </div>
          <button
            aria-label="关闭设置"
            className="button button--secondary button--compact template-modal__close-button"
            onClick={onClose}
            type="button"
          >
            关闭
          </button>
        </header>

        <div className="template-modal__workspace settings-modal__workspace">
          <aside className="template-modal__library settings-modal__categories" aria-label="设置分类">
            <button
              aria-pressed={activeCategory === "storage"}
              className="user-menu__item settings-modal__category-button"
              onClick={() => setActiveCategory("storage")}
              type="button"
            >
              存储
            </button>
            <button
              aria-pressed={activeCategory === "extraction"}
              className="user-menu__item settings-modal__category-button"
              onClick={() => setActiveCategory("extraction")}
              type="button"
            >
              提取
            </button>
          </aside>

          <section
            className="template-modal__editor settings-modal__panel"
            aria-labelledby={`${activeCategory}-settings-title`}
          >
            <div className="template-modal__editor-header">
              <div className="template-modal__editor-title">
                <strong id={`${activeCategory}-settings-title`}>
                  {activeCategory === "storage" ? "存储" : "提取"}
                </strong>
              </div>
            </div>
            <form className="template-modal__editor-form settings-modal__form" onSubmit={(event) => {
              void handleSubmit(event);
            }}>
              {activeCategory === "storage" ? (
                <div className="settings-modal__path-picker">
                  <label className="file-upload-field" htmlFor="project-storage-directory">
                    项目目录
                    <input
                      id="project-storage-directory"
                      name="projectStorageDirectory"
                      type="text"
                      value={fieldValue}
                      disabled={isBusy}
                      onChange={(event) => setProjectDirectory(event.target.value)}
                    />
                  </label>
                  <button
                    className="button button--secondary button--compact"
                    disabled={isBusy || !onChooseProjectDirectory}
                    onClick={() => {
                      void handleChooseDirectory();
                    }}
                    type="button"
                  >
                    {isChoosingDirectory ? "选择中" : "浏览"}
                  </button>
                </div>
              ) : (
                <label className="settings-modal__toggle">
                  <input
                    aria-label="章节敏感时自动切换其他模型"
                    checked={autoSwitchModelOnSensitiveInput}
                    disabled={isBusy}
                    onChange={(event) =>
                      setAutoSwitchModelOnSensitiveInput(event.currentTarget.checked)
                    }
                    type="checkbox"
                  />
                  <span>
                    <strong>章节敏感时自动切换其他模型</strong>
                    <small>当前模型拒绝敏感章节时，依次尝试其他已启用且已配置密钥的模型。</small>
                  </span>
                </label>
              )}

              {errorMessage ? (
                <p className="form-error" role="alert">
                  {errorMessage}
                </p>
              ) : null}
              {savedMessage ? <p className="template-upload__success">{savedMessage}</p> : null}

              <div className="template-upload__actions">
                <button
                  className="button button--primary button--compact template-upload__submit-button"
                  disabled={isBusy}
                  type="submit"
                >
                  {isSaving ? "保存中" : "保存设置"}
                </button>
              </div>
            </form>
          </section>
        </div>
      </section>
    </div>
  );
}
