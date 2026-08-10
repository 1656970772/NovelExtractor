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
    const store = createFileDesktopSettingsStore({
      filePath: path.join(tempRoot, "settings.json"),
      defaultProjectStorageDirectory
    });

    await expect(store.getSettings()).resolves.toEqual({
      autoSwitchModelOnSensitiveInput: true,
      defaultProjectStorageDirectory,
      effectiveProjectStorageDirectory: defaultProjectStorageDirectory,
      projectStorageDirectory: undefined
    });

    await expect(
      store.saveSettings({ projectStorageDirectory: customProjectStorageDirectory })
    ).resolves.toEqual({
      autoSwitchModelOnSensitiveInput: true,
      defaultProjectStorageDirectory,
      effectiveProjectStorageDirectory: customProjectStorageDirectory,
      projectStorageDirectory: customProjectStorageDirectory
    });
    await expect(fs.stat(customProjectStorageDirectory)).resolves.toMatchObject({
      isDirectory: expect.any(Function)
    });

    await expect(store.saveSettings({ projectStorageDirectory: "   " })).resolves.toEqual({
      autoSwitchModelOnSensitiveInput: true,
      defaultProjectStorageDirectory,
      effectiveProjectStorageDirectory: defaultProjectStorageDirectory,
      projectStorageDirectory: undefined
    });
  });

  it("persists disabling sensitive-chapter model fallback", async () => {
    const defaultProjectStorageDirectory = path.join(tempRoot, "default-projects");
    const settingsFilePath = path.join(tempRoot, "settings.json");
    const store = createFileDesktopSettingsStore({
      filePath: settingsFilePath,
      defaultProjectStorageDirectory
    });

    await expect(
      store.saveSettings({ autoSwitchModelOnSensitiveInput: false })
    ).resolves.toMatchObject({ autoSwitchModelOnSensitiveInput: false });

    const reloadedStore = createFileDesktopSettingsStore({
      filePath: settingsFilePath,
      defaultProjectStorageDirectory
    });
    await expect(reloadedStore.getSettings()).resolves.toMatchObject({
      autoSwitchModelOnSensitiveInput: false
    });
  });
});
