import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileDesktopSettingsStore } from "./desktopSettings";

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
      retryModels: [],
      retryModelsConfigured: false,
      stagedBatching: { candidateScreeningBatchSize: 4, mergeBatchSize: 3 }
    });
    await expect(fs.readFile(filePath, "utf8")).resolves.not.toContain("stagedBatching");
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
});
