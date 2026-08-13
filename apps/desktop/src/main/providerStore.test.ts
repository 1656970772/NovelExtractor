import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getProviderPresets } from "@novel-extractor/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderConfig } from "@novel-extractor/domain";
import {
  createCatalogAwareProviderStore,
  createFileProviderStore,
  createMemoryProviderStore,
  reconcileProviderModelCatalog
} from "./providerStore";

describe("file provider store", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-providers-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it("persists provider configs across store instances", async () => {
    const filePath = path.join(tempRoot, "providers.json");
    const providerConfig: ProviderConfig = {
      id: "provider-1",
      presetId: "deepseek",
      displayName: "DeepSeek",
      kind: "openai-compatible",
      baseUrl: "https://api.deepseek.com",
      models: [
        {
          id: "deepseek-chat",
          displayName: "deepseek-chat",
          enabled: true,
          isDefault: true
        }
      ],
      enabled: true,
      apiKeyRef: {
        id: "api-key-1",
        providerConfigId: "provider-1"
      }
    };

    const store = createFileProviderStore({ filePath });
    await store.saveProviderConfig(providerConfig);

    const reopenedStore = createFileProviderStore({ filePath });
    await expect(reopenedStore.listProviderConfigs()).resolves.toEqual([providerConfig]);
  });

  it("replaces stale fixed-catalog models while preserving valid enablement choices", () => {
    const reconciled = reconcileProviderModelCatalog(
      {
        id: "provider-minimax",
        presetId: "minimax",
        displayName: "MiniMax",
        kind: "openai-compatible",
        models: [
          {
            id: "MiniMax-M4-unknown",
            displayName: "MiniMax-M4 Unknown",
            enabled: true,
            isDefault: true
          },
          {
            id: "MiniMax-M2.5",
            displayName: "MiniMax-M2.5",
            enabled: false,
            isDefault: false
          }
        ],
        enabled: true
      },
      getProviderPresets()
    );

    expect(reconciled.models.map((model) => model.id)).toEqual([
      "MiniMax-M3",
      "MiniMax-M2.7",
      "MiniMax-M2.7-highspeed",
      "MiniMax-M2.5",
      "MiniMax-M2.5-highspeed",
      "MiniMax-M2.1",
      "MiniMax-M2.1-highspeed",
      "MiniMax-M2"
    ]);
    expect(reconciled.models.find((model) => model.id === "MiniMax-M3")).toMatchObject({
      enabled: true,
      isDefault: true,
      contextWindow: 1000000
    });
    expect(reconciled.models.find((model) => model.id === "MiniMax-M2.5")).toMatchObject({
      enabled: false,
      isDefault: false
    });
  });

  it("leaves user-managed custom model catalogs unchanged", () => {
    const customProvider: ProviderConfig = {
      id: "provider-custom",
      presetId: "custom-openai-compatible",
      displayName: "Custom",
      kind: "openai-compatible",
      baseUrl: "https://custom.example/v1",
      models: [
        {
          id: "custom-model",
          displayName: "Custom Model",
          enabled: true,
          isDefault: true
        }
      ],
      enabled: true
    };

    expect(reconcileProviderModelCatalog(customProvider, getProviderPresets())).toEqual(
      customProvider
    );
  });

  it("applies catalog reconciliation to production-store reads and writes", async () => {
    const rawStore = createMemoryProviderStore();
    const store = createCatalogAwareProviderStore({
      store: rawStore,
      presets: getProviderPresets()
    });

    await store.saveProviderConfig({
      id: "provider-deepseek",
      presetId: "deepseek",
      displayName: "DeepSeek",
      kind: "openai-compatible",
      models: [
        {
          id: "deepseek-chat",
          displayName: "DeepSeek Chat",
          enabled: true,
          isDefault: true
        }
      ],
      enabled: true
    });

    await expect(store.listProviderConfigs()).resolves.toMatchObject([
      {
        models: [
          { id: "deepseek-v4-flash", isDefault: true },
          { id: "deepseek-v4-pro", isDefault: false }
        ]
      }
    ]);
  });
});
