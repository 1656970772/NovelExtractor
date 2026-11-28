import fs from "node:fs/promises";
import path from "node:path";
import { getDefaultConfig, type StagedBatchSizeDefaults } from "@novel-extractor/config";
import type {
  DesktopSettingsDto,
  RetryModelRefDto,
  SaveDesktopSettingsDto,
  StagedBatchingSettingsDto
} from "../shared/ipcTypes";
import type { DesktopIpcHandlers } from "./ipc";

export interface DesktopSettingsStore {
  getSettings(): Promise<DesktopSettingsDto>;
  saveSettings(input: SaveDesktopSettingsDto): Promise<DesktopSettingsDto>;
}

export interface FileDesktopSettingsStoreOptions {
  filePath: string;
  defaultProjectStorageDirectory: string;
}

interface DesktopSettingsState {
  projectStorageDirectory?: string;
  detailedRuntimeLogsEnabled?: boolean;
  maxConcurrentJobs?: number;
  /** Presence distinguishes legacy automatic fallback from an explicit list, including []. */
  retryModels?: RetryModelRefDto[];
  stagedBatching?: StagedBatchingSettingsDto;
}

type DesktopSettingsHandlers = Pick<
  DesktopIpcHandlers,
  "settings:get" | "settings:save" | "settings:chooseProjectDirectory"
>;

function normalizeDirectory(value: string | undefined): string | undefined {
  const trimmedValue = value?.trim();
  return trimmedValue ? path.resolve(trimmedValue) : undefined;
}

function normalizeRetryModels(value: unknown): RetryModelRefDto[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Partial<RetryModelRefDto>;
    const providerConfigId = candidate.providerConfigId?.trim();
    const modelId = candidate.modelId?.trim();
    if (!providerConfigId || !modelId) return [];
    const key = JSON.stringify([providerConfigId, modelId]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ providerConfigId, modelId }];
  });
}

function normalizePersistedBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function validateBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${fieldName} must be a boolean`);
  }
  return value;
}

const STAGED_BATCHING_DEFAULTS = getDefaultConfig().stagedCardFlowDefaults.batching;
const JOB_SCHEDULER_DEFAULTS = getDefaultConfig().jobSchedulerDefaults;

function normalizePersistedMaxConcurrentJobs(value: unknown): number | undefined {
  return Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= JOB_SCHEDULER_DEFAULTS.maxAllowedConcurrentJobs
    ? value as number
    : undefined;
}

function validateMaxConcurrentJobs(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > JOB_SCHEDULER_DEFAULTS.maxAllowedConcurrentJobs
  ) {
    throw new RangeError(
      `同时运行的小说任务数必须是 1 到 ${JOB_SCHEDULER_DEFAULTS.maxAllowedConcurrentJobs} 之间的整数`
    );
  }
  return value as number;
}

function effectiveStagedBatchingDefaults(): StagedBatchingSettingsDto {
  return {
    candidateScreeningBatchSize: STAGED_BATCHING_DEFAULTS.candidateScreening.defaultSize,
    mergeBatchSize: STAGED_BATCHING_DEFAULTS.merge.defaultSize
  };
}

function normalizePersistedBatchSize(value: unknown, policy: StagedBatchSizeDefaults): number {
  return Number.isSafeInteger(value) &&
    (value as number) >= policy.minSize &&
    (value as number) <= policy.maxSize
    ? value as number
    : policy.defaultSize;
}

function normalizePersistedStagedBatching(value: unknown): StagedBatchingSettingsDto | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Partial<StagedBatchingSettingsDto>;
  return {
    candidateScreeningBatchSize: normalizePersistedBatchSize(
      input.candidateScreeningBatchSize,
      STAGED_BATCHING_DEFAULTS.candidateScreening
    ),
    mergeBatchSize: normalizePersistedBatchSize(
      input.mergeBatchSize,
      STAGED_BATCHING_DEFAULTS.merge
    )
  };
}

function requireBatchSize(
  value: unknown,
  fieldName: keyof StagedBatchingSettingsDto,
  policy: StagedBatchSizeDefaults
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < policy.minSize ||
    (value as number) > policy.maxSize
  ) {
    throw new RangeError(
      `${fieldName} must be an integer between ${policy.minSize} and ${policy.maxSize}`
    );
  }
  return value as number;
}

function validateStagedBatching(input: unknown): StagedBatchingSettingsDto {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RangeError("stagedBatching must be an object with valid integer batch sizes");
  }
  const value = input as Partial<StagedBatchingSettingsDto>;
  return {
    candidateScreeningBatchSize: requireBatchSize(
      value.candidateScreeningBatchSize,
      "candidateScreeningBatchSize",
      STAGED_BATCHING_DEFAULTS.candidateScreening
    ),
    mergeBatchSize: requireBatchSize(
      value.mergeBatchSize,
      "mergeBatchSize",
      STAGED_BATCHING_DEFAULTS.merge
    )
  };
}

function normalizeState(value: unknown): DesktopSettingsState {
  if (!value || typeof value !== "object") {
    return {};
  }

  const state = value as DesktopSettingsState;
  const projectStorageDirectory = normalizeDirectory(state.projectStorageDirectory);
  const detailedRuntimeLogsEnabled = normalizePersistedBoolean(state.detailedRuntimeLogsEnabled);
  const maxConcurrentJobs = normalizePersistedMaxConcurrentJobs(state.maxConcurrentJobs);
  const retryModels = normalizeRetryModels(state.retryModels);
  const stagedBatching = normalizePersistedStagedBatching(state.stagedBatching);
  return {
    ...(projectStorageDirectory ? { projectStorageDirectory } : {}),
    ...(detailedRuntimeLogsEnabled === undefined ? {} : { detailedRuntimeLogsEnabled }),
    ...(maxConcurrentJobs === undefined ? {} : { maxConcurrentJobs }),
    ...(retryModels === undefined ? {} : { retryModels }),
    ...(stagedBatching === undefined ? {} : { stagedBatching })
  };
}

export function createFileDesktopSettingsStore(
  options: FileDesktopSettingsStoreOptions
): DesktopSettingsStore {
  let statePromise: Promise<DesktopSettingsState> | null = null;
  const defaultProjectStorageDirectory = path.resolve(options.defaultProjectStorageDirectory);

  async function loadState(): Promise<DesktopSettingsState> {
    if (statePromise) {
      return statePromise;
    }

    statePromise = (async () => {
      try {
        const raw = await fs.readFile(options.filePath, "utf8");
        return normalizeState(JSON.parse(raw));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
        return {};
      }
    })();

    return statePromise;
  }

  function toDto(state: DesktopSettingsState): DesktopSettingsDto {
    const projectStorageDirectory = normalizeDirectory(state.projectStorageDirectory);
    return {
      defaultProjectStorageDirectory,
      effectiveProjectStorageDirectory: projectStorageDirectory ?? defaultProjectStorageDirectory,
      projectStorageDirectory,
      detailedRuntimeLogsEnabled: state.detailedRuntimeLogsEnabled ?? false,
      maxConcurrentJobs: state.maxConcurrentJobs ?? JOB_SCHEDULER_DEFAULTS.maxConcurrentJobs,
      retryModels: state.retryModels ?? [],
      retryModelsConfigured: state.retryModels !== undefined,
      stagedBatching: state.stagedBatching ?? effectiveStagedBatchingDefaults()
    };
  }

  async function saveState(state: DesktopSettingsState): Promise<void> {
    await fs.mkdir(path.dirname(options.filePath), { recursive: true });
    await fs.writeFile(options.filePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    statePromise = Promise.resolve(state);
  }

  return {
    async getSettings() {
      return toDto(await loadState());
    },

    async saveSettings(input) {
      const currentState = await loadState();
      const projectStorageDirectory = normalizeDirectory(input.projectStorageDirectory);
      const detailedRuntimeLogsEnabled = input.detailedRuntimeLogsEnabled === undefined
        ? currentState.detailedRuntimeLogsEnabled
        : validateBoolean(input.detailedRuntimeLogsEnabled, "detailedRuntimeLogsEnabled");
      const maxConcurrentJobs = input.maxConcurrentJobs === undefined
        ? currentState.maxConcurrentJobs
        : validateMaxConcurrentJobs(input.maxConcurrentJobs);
      const retryModels = input.retryModels === undefined
        ? currentState.retryModels
        : normalizeRetryModels(input.retryModels) ?? [];
      const stagedBatching = input.stagedBatching === undefined
        ? currentState.stagedBatching
        : validateStagedBatching(input.stagedBatching);
      const nextState: DesktopSettingsState = {
        ...(projectStorageDirectory ? { projectStorageDirectory } : {}),
        ...(detailedRuntimeLogsEnabled === undefined ? {} : { detailedRuntimeLogsEnabled }),
        ...(maxConcurrentJobs === undefined ? {} : { maxConcurrentJobs }),
        ...(retryModels === undefined ? {} : { retryModels }),
        ...(stagedBatching === undefined ? {} : { stagedBatching })
      };
      const nextSettings = toDto(nextState);
      await fs.mkdir(nextSettings.effectiveProjectStorageDirectory, { recursive: true });
      await saveState(nextState);
      return nextSettings;
    }
  };
}

export function createDesktopSettingsIpcHandlers(options: {
  settingsStore: DesktopSettingsStore;
  onSettingsSaved?: (settings: DesktopSettingsDto) => void;
  chooseProjectDirectory?: () => Promise<string | undefined>;
}): DesktopSettingsHandlers {
  return {
    "settings:get": async () => options.settingsStore.getSettings(),
    "settings:save": async (input) => {
      const settings = await options.settingsStore.saveSettings(input);
      options.onSettingsSaved?.(settings);
      return settings;
    },
    "settings:chooseProjectDirectory": async () => options.chooseProjectDirectory?.()
  };
}
