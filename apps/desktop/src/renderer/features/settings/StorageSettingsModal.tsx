import { getDefaultConfig } from "@novel-extractor/config";
import { FormEvent, useEffect, useMemo, useState } from "react";
import type {
  DesktopSettingsDto,
  ProviderViewDto,
  RetryModelRefDto,
  SaveDesktopSettingsDto
} from "../../../shared/ipcTypes";

export type SettingsSaveState = "idle" | "saving" | "error";
export type SettingsLoadState = "idle" | "loading" | "error";
type SettingsCategory = "storage" | "extraction";

const STAGED_BATCHING_DEFAULTS = getDefaultConfig().stagedCardFlowDefaults.batching;

export interface StorageSettingsModalProps {
  open: boolean;
  providers?: ProviderViewDto[];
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
  providers = [],
  settings,
  loadState = "idle",
  saveState = "idle",
  errorMessage,
  onClose,
  onChooseProjectDirectory,
  onSaveSettings
}: StorageSettingsModalProps) {
  const [projectDirectory, setProjectDirectory] = useState("");
  const [retryModels, setRetryModels] = useState<RetryModelRefDto[]>([]);
  const [retryModelsConfigured, setRetryModelsConfigured] = useState(false);
  const [candidateScreeningBatchSizeInput, setCandidateScreeningBatchSizeInput] = useState(
    String(STAGED_BATCHING_DEFAULTS.candidateScreening.defaultSize)
  );
  const [mergeBatchSizeInput, setMergeBatchSizeInput] = useState(
    String(STAGED_BATCHING_DEFAULTS.merge.defaultSize)
  );
  const [stagedBatchingDirty, setStagedBatchingDirty] = useState(false);
  const [selectedRetryModelKey, setSelectedRetryModelKey] = useState("");
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>("storage");
  const [savedMessage, setSavedMessage] = useState<string | undefined>();
  const [isChoosingDirectory, setChoosingDirectory] = useState(false);
  const isSaving = saveState === "saving";
  const isLoading = loadState === "loading";
  const isBusy = isLoading || isSaving || isChoosingDirectory;
  const fieldValue = projectDirectory;
  const availableModels = useMemo(
    () =>
      providers.flatMap((provider) =>
        provider.enabled && provider.hasApiKey
          ? provider.models
              .filter((model) => model.enabled)
              .map((model) => ({
                key: toRetryModelKey({ providerConfigId: provider.id, modelId: model.id }),
                modelId: model.id,
                modelLabel: model.displayName,
                providerConfigId: provider.id,
                providerLabel: provider.displayName
              }))
          : []
      ),
    [providers]
  );
  const availableModelsByKey = useMemo(
    () => new Map(availableModels.map((model) => [model.key, model])),
    [availableModels]
  );
  const selectedRetryModelKeys = useMemo(
    () => new Set(retryModels.map(toRetryModelKey)),
    [retryModels]
  );
  const addableModels = availableModels.filter(
    (model) => !selectedRetryModelKeys.has(model.key)
  );

  useEffect(() => {
    if (!open || !settings) {
      return;
    }

    setProjectDirectory(settings.projectStorageDirectory ?? settings.effectiveProjectStorageDirectory);
    setRetryModels(settings.retryModels ?? []);
    setRetryModelsConfigured(settings.retryModelsConfigured ?? false);
    setCandidateScreeningBatchSizeInput(
      String(settings.stagedBatching.candidateScreeningBatchSize)
    );
    setMergeBatchSizeInput(String(settings.stagedBatching.mergeBatchSize));
    setStagedBatchingDirty(false);
    setSelectedRetryModelKey("");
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
    const candidateScreeningBatchSize = Number(candidateScreeningBatchSizeInput);
    const mergeBatchSize = Number(mergeBatchSizeInput);
    if (
      stagedBatchingDirty &&
      (!Number.isInteger(candidateScreeningBatchSize) || !Number.isInteger(mergeBatchSize))
    ) {
      return;
    }
    try {
      const savedSettings = await onSaveSettings({
        projectStorageDirectory,
        ...(retryModelsConfigured ? { retryModels } : {}),
        ...(stagedBatchingDirty
          ? {
              stagedBatching: {
                candidateScreeningBatchSize,
                mergeBatchSize
              }
            }
          : {})
      });

      if (savedSettings) {
        setProjectDirectory(
          savedSettings.projectStorageDirectory ?? savedSettings.effectiveProjectStorageDirectory
        );
        setRetryModels(savedSettings.retryModels ?? []);
        setRetryModelsConfigured(savedSettings.retryModelsConfigured ?? false);
        setCandidateScreeningBatchSizeInput(
          String(savedSettings.stagedBatching.candidateScreeningBatchSize)
        );
        setMergeBatchSizeInput(String(savedSettings.stagedBatching.mergeBatchSize));
      }
      setStagedBatchingDirty(false);
      setSavedMessage("已保存");
    } catch {
      setSavedMessage(undefined);
    }
  }

  function addRetryModel(): void {
    const selectedModel = availableModelsByKey.get(selectedRetryModelKey);
    if (!selectedModel || selectedRetryModelKeys.has(selectedModel.key)) {
      return;
    }

    setRetryModels((current) => [
      ...current,
      {
        providerConfigId: selectedModel.providerConfigId,
        modelId: selectedModel.modelId
      }
    ]);
    setSelectedRetryModelKey("");
    setRetryModelsConfigured(true);
    setSavedMessage(undefined);
  }

  function moveRetryModel(index: number, direction: -1 | 1): void {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= retryModels.length) {
      return;
    }

    setRetryModels((current) => {
      const next = [...current];
      const currentModel = next[index];
      const targetModel = next[targetIndex];
      if (!currentModel || !targetModel) {
        return current;
      }
      next[index] = targetModel;
      next[targetIndex] = currentModel;
      return next;
    });
    setRetryModelsConfigured(true);
    setSavedMessage(undefined);
  }

  function removeRetryModel(index: number): void {
    setRetryModels((current) => current.filter((_, currentIndex) => currentIndex !== index));
    setRetryModelsConfigured(true);
    setSavedMessage(undefined);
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
              <div className="settings-modal__form-body">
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
                  <div className="settings-modal__extraction-settings">
                  <div className="settings-modal__toggle">
                    <span>
                      <strong>自动切换模型</strong>
                      <small>提取流程需要切换模型时，会按下面的重试候选顺序选择。</small>
                    </span>
                  </div>

                  <section aria-labelledby="batching-settings-title" className="settings-modal__batching">
                    <span className="settings-modal__section-heading">
                      <strong id="batching-settings-title">批处理大小</strong>
                      <small>
                        设置每次批处理最多包含的候选数。数值较大可减少调用次数，但会增加单次上下文压力；
                        系统仍会按上下文预算和安全规则缩小批次。设为 1 时逐个处理（关闭批量），并对之后启动或恢复的处理生效。
                      </small>
                    </span>
                    <div className="settings-modal__batching-grid">
                      <label className="provider-form__field" htmlFor="candidate-screening-batch-size">
                        <span>候选匹配批量上限</span>
                        <input
                          aria-describedby="candidate-screening-batch-size-hint"
                          aria-label="候选匹配批量上限"
                          disabled={isBusy}
                          id="candidate-screening-batch-size"
                          max={STAGED_BATCHING_DEFAULTS.candidateScreening.maxSize}
                          min={STAGED_BATCHING_DEFAULTS.candidateScreening.minSize}
                          onChange={(event) => {
                            setCandidateScreeningBatchSizeInput(event.currentTarget.value);
                            setStagedBatchingDirty(true);
                          }}
                          required
                          step={1}
                          type="number"
                          value={candidateScreeningBatchSizeInput}
                        />
                        <small id="candidate-screening-batch-size-hint">
                          范围 {STAGED_BATCHING_DEFAULTS.candidateScreening.minSize}–
                          {STAGED_BATCHING_DEFAULTS.candidateScreening.maxSize}，默认 {STAGED_BATCHING_DEFAULTS.candidateScreening.defaultSize}
                          ；1 = 逐个处理（关闭批量）
                        </small>
                      </label>
                      <label className="provider-form__field" htmlFor="merge-batch-size">
                        <span>整卡合并批量上限</span>
                        <input
                          aria-describedby="merge-batch-size-hint"
                          aria-label="整卡合并批量上限"
                          disabled={isBusy}
                          id="merge-batch-size"
                          max={STAGED_BATCHING_DEFAULTS.merge.maxSize}
                          min={STAGED_BATCHING_DEFAULTS.merge.minSize}
                          onChange={(event) => {
                            setMergeBatchSizeInput(event.currentTarget.value);
                            setStagedBatchingDirty(true);
                          }}
                          required
                          step={1}
                          type="number"
                          value={mergeBatchSizeInput}
                        />
                        <small id="merge-batch-size-hint">
                          范围 {STAGED_BATCHING_DEFAULTS.merge.minSize}–
                          {STAGED_BATCHING_DEFAULTS.merge.maxSize}，默认 {STAGED_BATCHING_DEFAULTS.merge.defaultSize}
                          ；1 = 逐个处理（关闭批量）
                        </small>
                      </label>
                    </div>
                  </section>

                  <section aria-labelledby="retry-models-title" className="settings-modal__retry-models">
                    <div className="settings-modal__retry-heading">
                      <span>
                        <strong id="retry-models-title">重试模型</strong>
                        <small>
                          {retryModelsConfigured
                            ? "当前模型失败后只按列表顺序尝试，未列出的模型不会参与重试。"
                            : "当前使用系统自动顺序；首次调整并保存后，将只使用列表中的候选。"}
                        </small>
                      </span>
                    </div>

                    <div className="settings-modal__retry-add">
                      <label className="provider-form__field" htmlFor="retry-model-select">
                        <span>添加模型</span>
                        <select
                          disabled={isBusy || addableModels.length === 0}
                          id="retry-model-select"
                          onChange={(event) => setSelectedRetryModelKey(event.target.value)}
                          value={selectedRetryModelKey}
                        >
                          <option value="">
                            {addableModels.length === 0 ? "没有可添加的模型" : "选择已配置模型"}
                          </option>
                          {addableModels.map((model) => (
                            <option key={model.key} value={model.key}>
                              {model.providerLabel} / {model.modelLabel}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        className="button button--secondary button--compact"
                        disabled={isBusy || !selectedRetryModelKey}
                        onClick={addRetryModel}
                        type="button"
                      >
                        添加
                      </button>
                    </div>

                    {retryModels.length === 0 ? (
                      <p className="settings-modal__retry-empty">
                        {retryModelsConfigured
                          ? "未配置候选，跨模型重试已禁用。"
                          : "尚未指定重试顺序，将使用系统默认优先级。"}
                      </p>
                    ) : (
                      <ol className="settings-modal__retry-list">
                        {retryModels.map((retryModel, index) => {
                          const key = toRetryModelKey(retryModel);
                          const availableModel = availableModelsByKey.get(key);
                          const modelLabel = availableModel
                            ? `${availableModel.providerLabel} / ${availableModel.modelLabel}`
                            : `${retryModel.providerConfigId} / ${retryModel.modelId}`;

                          return (
                            <li className="settings-modal__retry-row" key={key}>
                              <span className="settings-modal__retry-priority" aria-label={`优先级 ${index + 1}`}>
                                {index + 1}
                              </span>
                              <span className="settings-modal__retry-label">
                                <strong>{modelLabel}</strong>
                                {!availableModel ? <small>当前不可用</small> : null}
                              </span>
                              <span className="settings-modal__retry-actions">
                                <button
                                  aria-label={`上移 ${modelLabel}`}
                                  className="button button--secondary button--compact"
                                  disabled={isBusy || index === 0}
                                  onClick={() => moveRetryModel(index, -1)}
                                  type="button"
                                >
                                  上移
                                </button>
                                <button
                                  aria-label={`下移 ${modelLabel}`}
                                  className="button button--secondary button--compact"
                                  disabled={isBusy || index === retryModels.length - 1}
                                  onClick={() => moveRetryModel(index, 1)}
                                  type="button"
                                >
                                  下移
                                </button>
                                <button
                                  aria-label={`移除 ${modelLabel}`}
                                  className="button button--secondary button--compact"
                                  disabled={isBusy}
                                  onClick={() => removeRetryModel(index)}
                                  type="button"
                                >
                                  移除
                                </button>
                              </span>
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </section>
                  </div>
                )}
              </div>

              <div className="settings-modal__footer">
                <div className="settings-modal__feedback" aria-live="polite">
                  {errorMessage ? (
                    <p className="form-error" role="alert">
                      {errorMessage}
                    </p>
                  ) : null}
                  {savedMessage ? <p className="template-upload__success">{savedMessage}</p> : null}
                </div>
                <div className="template-upload__actions">
                  <button
                    className="button button--primary button--compact template-upload__submit-button"
                    disabled={isBusy}
                    type="submit"
                  >
                    {isSaving ? "保存中" : "保存设置"}
                  </button>
                </div>
              </div>
            </form>
          </section>
        </div>
      </section>
    </div>
  );
}

function toRetryModelKey(model: RetryModelRefDto): string {
  return JSON.stringify([model.providerConfigId, model.modelId]);
}
