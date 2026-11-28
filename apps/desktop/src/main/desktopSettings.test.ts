import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDesktopSettingsIpcHandlers,
  createFileDesktopSettingsStore
} from "./desktopSettings";

describe("desktop settings store", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-settings-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it("uses the default project storage directory until the user saves an override", async () => {
    const defaultProjectStorageDirectory = path.join(tempRoot, "default-projects");
    const customProjectStorageDirectory = path.join(tempRoot, "custom-projects");
    const filePath = path.join(tempRoot, "settings.json");
    const store = createFileDesktopSettingsStore({
      filePath,
      defaultProjectStorageDirectory
    });

    await expect(store.getSettings()).resolves.toEqual({
      defaultProjectStorageDirectory,
      effectiveProjectStorageDirectory: defaultProjectStorageDirectory,
      projectStorageDirectory: undefined,
      detailedRuntimeLogsEnabled: false,
      maxConcurrentJobs: 1,
      retryModels: [],
      retryModelsConfigured: false,
      stagedBatching: { candidateScreeningBatchSize: 4, mergeBatchSize: 3 }
    });

    await expect(
      store.saveSettings({ projectStorageDirectory: customProjectStorageDirectory })
    ).resolves.toEqual({
      defaultProjectStorageDirectory,
      effectiveProjectStorageDirectory: customProjectStorageDirectory,
      projectStorageDirectory: customProjectStorageDirectory,
      detailedRuntimeLogsEnabled: false,
      maxConcurrentJobs: 1,
      retryModels: [],
      retryModelsConfigured: false,
      stagedBatching: { candidateScreeningBatchSize: 4, mergeBatchSize: 3 }
    });
    await expect(fs.stat(customProjectStorageDirectory)).resolves.toMatchObject({
      isDirectory: expect.any(Function)
    });

    await expect(store.saveSettings({ projectStorageDirectory: "   " })).resolves.toEqual({
      defaultProjectStorageDirectory,
      effectiveProjectStorageDirectory: defaultProjectStorageDirectory,
      projectStorageDirectory: undefined,
      detailedRuntimeLogsEnabled: false,
      maxConcurrentJobs: 1,
      retryModels: [],
      retryModelsConfigured: false,
      stagedBatching: { candidateScreeningBatchSize: 4, mergeBatchSize: 3 }
    });
    await expect(fs.readFile(filePath, "utf8")).resolves.not.toContain("stagedBatching");
    await expect(fs.readFile(filePath, "utf8")).resolves.not.toContain("maxConcurrentJobs");
  });

  it("defaults detailed runtime logs off and persists an explicit switch value", async () => {
    const defaultProjectStorageDirectory = path.join(tempRoot, "default-projects");
    const filePath = path.join(tempRoot, "settings.json");
    const store = createFileDesktopSettingsStore({ filePath, defaultProjectStorageDirectory });

    await expect(store.getSettings()).resolves.toMatchObject({ detailedRuntimeLogsEnabled: false });
    await expect(store.saveSettings({ detailedRuntimeLogsEnabled: true })).resolves.toMatchObject({
      detailedRuntimeLogsEnabled: true
    });

    const reloaded = createFileDesktopSettingsStore({ filePath, defaultProjectStorageDirectory });
    await expect(reloaded.saveSettings({})).resolves.toMatchObject({
      detailedRuntimeLogsEnabled: true
    });
  });

  it("persists a valid novel job concurrency and preserves it when later saves omit the field", async () => {
    const defaultProjectStorageDirectory = path.join(tempRoot, "default-projects");
    const filePath = path.join(tempRoot, "settings.json");
    const store = createFileDesktopSettingsStore({ filePath, defaultProjectStorageDirectory });

    await expect(store.saveSettings({ maxConcurrentJobs: 4 })).resolves.toMatchObject({
      maxConcurrentJobs: 4
    });

    const reloaded = createFileDesktopSettingsStore({ filePath, defaultProjectStorageDirectory });
    await expect(reloaded.saveSettings({})).resolves.toMatchObject({
      maxConcurrentJobs: 4
    });
  });

  it.each([0, 11, 1.5, "2"])(
    "rejects invalid novel job concurrency %# with a localized error",
    async (maxConcurrentJobs) => {
      const store = createFileDesktopSettingsStore({
        filePath: path.join(tempRoot, "settings.json"),
        defaultProjectStorageDirectory: path.join(tempRoot, "default-projects")
      });

      await expect(
        store.saveSettings({ maxConcurrentJobs: maxConcurrentJobs as number })
      ).rejects.toThrow("同时运行的小说任务数必须是 1 到 10 之间的整数");
    }
  );

  it("falls back to the configured default when persisted novel job concurrency is corrupt", async () => {
    const filePath = path.join(tempRoot, "settings.json");
    await fs.writeFile(filePath, JSON.stringify({ maxConcurrentJobs: 999 }), "utf8");
    const store = createFileDesktopSettingsStore({
      filePath,
      defaultProjectStorageDirectory: path.join(tempRoot, "default-projects")
    });

    await expect(store.getSettings()).resolves.toMatchObject({ maxConcurrentJobs: 1 });
  });

  it("persists an explicit ordered retry list and preserves it when a later save omits the field", async () => {
    const defaultProjectStorageDirectory = path.join(tempRoot, "default-projects");
    const filePath = path.join(tempRoot, "settings.json");
    const store = createFileDesktopSettingsStore({ filePath, defaultProjectStorageDirectory });

    await expect(
      store.saveSettings({
        retryModels: [
          { providerConfigId: " deepseek ", modelId: " flash " },
          { providerConfigId: "minimax", modelId: "M2.7" },
          { providerConfigId: "deepseek", modelId: "flash" }
        ]
      })
    ).resolves.toMatchObject({
      retryModels: [
        { providerConfigId: "deepseek", modelId: "flash" },
        { providerConfigId: "minimax", modelId: "M2.7" }
      ],
      retryModelsConfigured: true
    });

    const reloaded = createFileDesktopSettingsStore({ filePath, defaultProjectStorageDirectory });
    await expect(reloaded.saveSettings({})).resolves.toMatchObject({
      retryModels: [
        { providerConfigId: "deepseek", modelId: "flash" },
        { providerConfigId: "minimax", modelId: "M2.7" }
      ],
      retryModelsConfigured: true
    });

    await expect(reloaded.saveSettings({ retryModels: [] })).resolves.toMatchObject({
      retryModels: [],
      retryModelsConfigured: true
    });
  });

  it("persists valid staged batching sizes and preserves them when later saves omit the field", async () => {
    const defaultProjectStorageDirectory = path.join(tempRoot, "default-projects");
    const filePath = path.join(tempRoot, "settings.json");
    const store = createFileDesktopSettingsStore({ filePath, defaultProjectStorageDirectory });

    await expect(
      store.saveSettings({
        stagedBatching: {
          candidateScreeningBatchSize: 7,
          mergeBatchSize: 5
        }
      })
    ).resolves.toMatchObject({
      stagedBatching: { candidateScreeningBatchSize: 7, mergeBatchSize: 5 }
    });

    const reloaded = createFileDesktopSettingsStore({ filePath, defaultProjectStorageDirectory });
    await expect(reloaded.saveSettings({})).resolves.toMatchObject({
      stagedBatching: { candidateScreeningBatchSize: 7, mergeBatchSize: 5 }
    });
  });

  it.each([
    [{ candidateScreeningBatchSize: 0, mergeBatchSize: 3 }, "candidateScreeningBatchSize"],
    [{ candidateScreeningBatchSize: 21, mergeBatchSize: 3 }, "candidateScreeningBatchSize"],
    [{ candidateScreeningBatchSize: 1.5, mergeBatchSize: 3 }, "candidateScreeningBatchSize"],
    [{ candidateScreeningBatchSize: 4, mergeBatchSize: 0 }, "mergeBatchSize"],
    [{ candidateScreeningBatchSize: 4, mergeBatchSize: 11 }, "mergeBatchSize"],
    [{ candidateScreeningBatchSize: 4, mergeBatchSize: 1.5 }, "mergeBatchSize"]
  ])("rejects out-of-range staged batching settings %#", async (stagedBatching, fieldName) => {
    const store = createFileDesktopSettingsStore({
      filePath: path.join(tempRoot, "settings.json"),
      defaultProjectStorageDirectory: path.join(tempRoot, "default-projects")
    });

    await expect(store.saveSettings({ stagedBatching })).rejects.toThrow(fieldName);
  });

  it("falls back to staged batching defaults when persisted values are corrupt", async () => {
    const filePath = path.join(tempRoot, "settings.json");
    await fs.writeFile(
      filePath,
      JSON.stringify({
        stagedBatching: {
          candidateScreeningBatchSize: 999,
          mergeBatchSize: "invalid"
        }
      }),
      "utf8"
    );
    const store = createFileDesktopSettingsStore({
      filePath,
      defaultProjectStorageDirectory: path.join(tempRoot, "default-projects")
    });

    await expect(store.getSettings()).resolves.toMatchObject({
      stagedBatching: { candidateScreeningBatchSize: 4, mergeBatchSize: 3 }
    });
  });

  it("publishes the saved novel job concurrency through the existing settings callback", async () => {
    const store = createFileDesktopSettingsStore({
      filePath: path.join(tempRoot, "settings.json"),
      defaultProjectStorageDirectory: path.join(tempRoot, "default-projects")
    });
    let savedMaxConcurrentJobs: number | undefined;
    const handlers = createDesktopSettingsIpcHandlers({
      settingsStore: store,
      onSettingsSaved: (savedSettings) => {
        savedMaxConcurrentJobs = savedSettings.maxConcurrentJobs;
      }
    });

    const savedSettings = await handlers["settings:save"]({ maxConcurrentJobs: 6 });

    expect(savedSettings.maxConcurrentJobs).toBe(6);
    expect(savedMaxConcurrentJobs).toBe(6);
  });
});
