import { describe, expect, it } from "vitest";
import type { ProviderViewDto } from "../shared/ipcTypes";
import { createModelFallbackPlan } from "./modelFallbackPlan";

function provider(input: Partial<ProviderViewDto> & Pick<ProviderViewDto, "id" | "displayName">): ProviderViewDto {
  const { id, displayName, ...overrides } = input;

  return {
    id,
    presetId: "custom-openai-compatible",
    displayName,
    kind: "openai-compatible",
    baseUrl: "https://example.com",
    hasApiKey: true,
    enabled: true,
    models: [
      {
        id: `${input.id}-default`,
        displayName: `${input.displayName} 默认模型`,
        enabled: true,
        isDefault: true
      }
    ],
    ...overrides
  };
}

describe("createModelFallbackPlan", () => {
  it("cycles providers in saved order starting from the initial provider", () => {
    const plan = createModelFallbackPlan(
      [
        provider({ id: "minimax", displayName: "MiniMax" }),
        provider({ id: "deepseek", displayName: "DeepSeek" }),
        provider({ id: "claude", displayName: "Claude" })
      ],
      "minimax"
    );

    expect(plan.current()?.providerConfigId).toBe("minimax");
    expect(plan.advance()?.providerConfigId).toBe("deepseek");
    expect(plan.advance()?.providerConfigId).toBe("claude");
    expect(plan.advance()?.providerConfigId).toBe("minimax");
  });

  it("resets the fallback cursor to the initially selected model", () => {
    const plan = createModelFallbackPlan(
      [
        provider({ id: "minimax", displayName: "MiniMax" }),
        provider({ id: "deepseek", displayName: "DeepSeek" })
      ],
      "minimax"
    );

    expect(plan.advance()?.providerConfigId).toBe("deepseek");

    plan.reset();

    expect(plan.current()?.providerConfigId).toBe("minimax");
    expect(plan.advance()?.providerConfigId).toBe("deepseek");
  });

  it("filters unavailable providers and keeps every enabled model with the default first", () => {
    const plan = createModelFallbackPlan(
      [
        provider({ id: "disabled", displayName: "Disabled", enabled: false }),
        provider({ id: "no-api-key", displayName: "No API Key", hasApiKey: false }),
        provider({
          id: "no-enabled-model",
          displayName: "No Enabled Model",
          models: [{ id: "off", displayName: "Off", enabled: false, isDefault: true }]
        }),
        provider({
          id: "valid",
          displayName: "Valid",
          models: [
            { id: "first", displayName: "First", enabled: true, isDefault: false },
            { id: "default", displayName: "Default", enabled: true, isDefault: true }
          ]
        })
      ],
      "disabled"
    );

    expect(plan.current()).toEqual({
      providerConfigId: "valid",
      providerDisplayName: "Valid",
      modelId: "default",
      modelDisplayName: "Default"
    });
    expect(plan.candidateCount()).toBe(2);
    expect(plan.advance()).toEqual({
      providerConfigId: "valid",
      providerDisplayName: "Valid",
      modelId: "first",
      modelDisplayName: "First"
    });
    expect(plan.advance()?.modelId).toBe("default");
  });

  it("starts from the explicitly selected model before cycling remaining candidates", () => {
    const plan = createModelFallbackPlan(
      [
        provider({
          id: "primary",
          displayName: "Primary",
          models: [
            { id: "default", displayName: "Default", enabled: true, isDefault: true },
            { id: "selected", displayName: "Selected", enabled: true, isDefault: false }
          ]
        }),
        provider({ id: "backup", displayName: "Backup" })
      ],
      "primary",
      "selected"
    );

    expect(plan.current()?.modelId).toBe("selected");
    expect(plan.advance()?.providerConfigId).toBe("backup");
    expect(plan.advance()?.modelId).toBe("default");
  });

  it("tries higher-priority models before legacy siblings and later providers", () => {
    const plan = createModelFallbackPlan(
      [
        {
          id: "minimax",
          displayName: "MiniMax",
          enabled: true,
          hasApiKey: true,
          models: [
            {
              id: "MiniMax-M2.1",
              displayName: "MiniMax-M2.1",
              enabled: true,
              isDefault: true,
              fallbackPriority: 400
            },
            {
              id: "MiniMax-M2.1-highspeed",
              displayName: "MiniMax-M2.1 Highspeed",
              enabled: true,
              isDefault: false,
              fallbackPriority: 390
            },
            {
              id: "MiniMax-M2.5",
              displayName: "MiniMax-M2.5",
              enabled: true,
              isDefault: false,
              fallbackPriority: 600
            },
            {
              id: "MiniMax-M2.7",
              displayName: "MiniMax-M2.7",
              enabled: true,
              isDefault: false,
              fallbackPriority: 700
            },
            {
              id: "MiniMax-M2.7-highspeed",
              displayName: "MiniMax-M2.7 Highspeed",
              enabled: true,
              isDefault: false,
              fallbackPriority: 450
            },
            {
              id: "MiniMax-M2.5-highspeed",
              displayName: "MiniMax-M2.5 Highspeed",
              enabled: true,
              isDefault: false,
              fallbackPriority: 440
            }
          ]
        },
        {
          id: "deepseek",
          displayName: "DeepSeek",
          enabled: true,
          hasApiKey: true,
          models: [
            {
              id: "deepseek-v4-flash",
              displayName: "DeepSeek V4 Flash",
              enabled: true,
              isDefault: true,
              fallbackPriority: 500
            }
          ]
        }
      ],
      "minimax",
      "MiniMax-M2.1"
    );

    expect(plan.current()?.modelId).toBe("MiniMax-M2.1");
    expect(plan.advance()?.modelId).toBe("MiniMax-M2.7");
    expect(plan.advance()?.modelId).toBe("MiniMax-M2.5");
    expect(plan.advance()?.modelId).toBe("deepseek-v4-flash");
    expect(plan.advance()?.modelId).toBe("MiniMax-M2.7-highspeed");
    expect(plan.advance()?.modelId).toBe("MiniMax-M2.5-highspeed");
    expect(plan.advance()?.modelId).toBe("MiniMax-M2.1-highspeed");
  });

  it("falls back from MiniMax-M3 to M2.7, M2.5, and then DeepSeek", () => {
    const plan = createModelFallbackPlan(
      [
        {
          id: "minimax",
          displayName: "MiniMax",
          enabled: true,
          hasApiKey: true,
          models: [
            {
              id: "MiniMax-M3",
              displayName: "MiniMax-M3",
              enabled: true,
              isDefault: true,
              fallbackPriority: 1000
            },
            {
              id: "MiniMax-M2.1",
              displayName: "MiniMax-M2.1",
              enabled: true,
              isDefault: false,
              fallbackPriority: 400
            },
            {
              id: "MiniMax-M2.7",
              displayName: "MiniMax-M2.7",
              enabled: true,
              isDefault: false,
              fallbackPriority: 700
            },
            {
              id: "MiniMax-M2.5",
              displayName: "MiniMax-M2.5",
              enabled: true,
              isDefault: false,
              fallbackPriority: 600
            }
          ]
        },
        {
          id: "deepseek",
          displayName: "DeepSeek",
          enabled: true,
          hasApiKey: true,
          models: [
            {
              id: "deepseek-v4-flash",
              displayName: "DeepSeek V4 Flash",
              enabled: true,
              isDefault: true,
              fallbackPriority: 500
            }
          ]
        }
      ],
      "minimax",
      "MiniMax-M3"
    );

    expect(plan.current()?.modelId).toBe("MiniMax-M3");
    expect(plan.advance()?.modelId).toBe("MiniMax-M2.7");
    expect(plan.advance()?.modelId).toBe("MiniMax-M2.5");
    expect(plan.advance()?.modelId).toBe("deepseek-v4-flash");
    expect(plan.advance()?.modelId).toBe("MiniMax-M2.1");
  });

  it("uses the configured retry-model order as the complete fallback list", () => {
    const plan = createModelFallbackPlan(
      [
        provider({
          id: "minimax",
          displayName: "MiniMax",
          models: [
            { id: "MiniMax-M3", displayName: "MiniMax-M3", enabled: true, isDefault: true },
            { id: "MiniMax-M2.7", displayName: "MiniMax-M2.7", enabled: true, isDefault: false },
            { id: "MiniMax-M2.5", displayName: "MiniMax-M2.5", enabled: true, isDefault: false }
          ]
        }),
        provider({
          id: "deepseek",
          displayName: "DeepSeek",
          models: [
            { id: "deepseek-v4-flash", displayName: "DeepSeek V4 Flash", enabled: true, isDefault: true }
          ]
        })
      ],
      "minimax",
      "MiniMax-M3",
      [
        { providerConfigId: "deepseek", modelId: "deepseek-v4-flash" },
        { providerConfigId: "minimax", modelId: "MiniMax-M2.7" },
        { providerConfigId: "deepseek", modelId: "missing-model" },
        { providerConfigId: "deepseek", modelId: "deepseek-v4-flash" }
      ]
    );

    expect(plan.current()?.modelId).toBe("MiniMax-M3");
    expect(plan.advance()?.modelId).toBe("deepseek-v4-flash");
    expect(plan.advance()?.modelId).toBe("MiniMax-M2.7");
    expect(plan.advance()?.modelId).toBe("MiniMax-M3");
  });

  it("treats an explicitly empty retry-model list as no fallback candidates", () => {
    const plan = createModelFallbackPlan(
      [
        provider({ id: "primary", displayName: "Primary" }),
        provider({ id: "legacy-backup", displayName: "Legacy backup" })
      ],
      "primary",
      undefined,
      []
    );

    expect(plan.candidateCount()).toBe(1);
    expect(plan.current()?.providerConfigId).toBe("primary");
    expect(plan.advance()?.providerConfigId).toBe("primary");
  });

  it("falls back to the first enabled model when no enabled default exists", () => {
    const plan = createModelFallbackPlan(
      [
        provider({
          id: "legacy",
          displayName: "Legacy",
          models: [
            { id: "first-enabled", displayName: "First Enabled", enabled: true, isDefault: false },
            { id: "disabled-default", displayName: "Disabled Default", enabled: false, isDefault: true }
          ]
        })
      ],
      "legacy"
    );

    expect(plan.current()?.modelId).toBe("first-enabled");
  });

  it("returns undefined for current and advance when there are no candidates", () => {
    const plan = createModelFallbackPlan(
      [provider({ id: "disabled", displayName: "Disabled", enabled: false })],
      "disabled"
    );

    expect(plan.current()).toBeUndefined();
    expect(plan.advance()).toBeUndefined();
  });
});
