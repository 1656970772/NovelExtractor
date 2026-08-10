import { describe, expect, it } from "vitest";
import { getDefaultConfig } from "./defaults";
import { ConfigInvariantError, assertValidConfigInvariants } from "./configInvariants";
import type { NovelExtractorConfig } from "./schema";

interface ToolRecoverableErrorHintsTestShape {
  replacement_text_not_found: string;
  replacement_text_not_unique: string;
  read_tool_target_not_found: string;
  read_tool_scope_denied: string;
  bash_tool_scope_denied: string;
  write_tool_scope_denied: string;
  bash_runtime_failure: string;
  tool_schema_invalid_arguments: string;
  read_tool_invalid_arguments: string;
  edit_target_not_found: string;
  tool_not_enabled: string;
  tool_invalid_arguments: string;
}

interface ToolLoopDefaultsTestShape {
  enabledToolNames: string[];
  maxRepeatedRecoverableToolErrors: number;
  recoverableToolErrorHints: ToolRecoverableErrorHintsTestShape;
  systemInstruction: string;
  windowInstructionLines: string[];
}

interface JobFailureRetryDefaultsTestShape {
  failureRetryIntervalMs: number;
}

interface LlmFailurePolicyDefaultsTestShape {
  autoSwitchModelOnSensitiveInputByDefault: boolean;
  nonRetryableContextLimitFragments: string[];
  sensitiveInputHttpStatuses: number[];
  sensitiveInputErrorCodes: string[];
  sensitiveInputMessageFragments: string[];
  switchableHttpStatuses: number[];
  switchableMessageFragments: string[];
  switchableNetworkErrorFragments: string[];
  maxAutoFallbackRoundsPerWindow: number;
}

const TOOL_ERROR_FORMAT_EXAMPLE =
  '正确格式示例：edit_file 参数 {"path":"[报告]NPC性格与代表事件.md","old_string":"旧","new_string":"新"}。';

function expectInvariantViolation(config: NovelExtractorConfig, messagePattern: RegExp): void {
  expect(() => assertValidConfigInvariants(config)).toThrow(ConfigInvariantError);
  expect(() => assertValidConfigInvariants(config)).toThrow(messagePattern);
}

function withToolLoopDefaults(
  overrides: Partial<ToolLoopDefaultsTestShape> = {}
): NovelExtractorConfig {
  const config = getDefaultConfig();
  (config as unknown as { toolLoopDefaults: ToolLoopDefaultsTestShape }).toolLoopDefaults = {
    enabledToolNames: [
      "bash",
      "bash_output",
      "edit_file",
      "glob",
      "grep",
      "kill_shell",
      "ls",
      "multi_edit",
      "read_file",
      "read_report_excerpt",
      "upsert_report_section",
      "wait",
      "write_file",
      "mark_no_update"
    ],
    maxRepeatedRecoverableToolErrors: 3,
    recoverableToolErrorHints: {
      replacement_text_not_found: `old_string 必须精确匹配文件中的原文。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      replacement_text_not_unique: `old_string 在文件中匹配到多处。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      read_tool_target_not_found: `读取目标不存在。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      read_tool_scope_denied: `读工具路径不在允许范围内。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      bash_tool_scope_denied: `bash 路径不在允许范围内。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      write_tool_scope_denied: `写工具路径不在允许范围内。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      bash_runtime_failure: `bash 命令执行失败。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      tool_schema_invalid_arguments: `工具参数结构不符合 schema。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      read_tool_invalid_arguments: `读取工具参数无效。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      edit_target_not_found: `目标报告不存在。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      tool_not_enabled: `只能调用工具清单中列出的工具。${TOOL_ERROR_FORMAT_EXAMPLE}`,
      tool_invalid_arguments: `工具参数无效。${TOOL_ERROR_FORMAT_EXAMPLE}`
    },
    systemInstruction: "必须通过文件工具写入或返回 NO_UPDATE。",
    windowInstructionLines: ["写工具 path 必须使用模板 outputFileName。", "无更新时只返回 NO_UPDATE。"],
    ...overrides
  };

  return config;
}

describe("config invariants", () => {
  it("accepts the default config", () => {
    expect(() => assertValidConfigInvariants(getDefaultConfig())).not.toThrow();
  });

  it("requires provider ids to be unique", () => {
    const config = getDefaultConfig();
    config.providerPresets.push({ ...config.providerPresets[0] });

    expectInvariantViolation(config, /provider preset id/i);
  });

  it("requires model ids to be non-empty", () => {
    const config = getDefaultConfig();
    config.providerPresets[0].models[0].id = " ";

    expectInvariantViolation(config, /model id/i);
  });

  it("requires official provider presets to keep cc-switch protocol metadata", () => {
    const missingFormat = getDefaultConfig();
    delete (missingFormat.providerPresets[0] as unknown as Record<string, unknown>).apiFormat;
    expectInvariantViolation(missingFormat, /provider api format/i);

    const missingBaseCandidate = getDefaultConfig();
    missingBaseCandidate.providerPresets[0].endpointCandidates = ["https://mirror.example.com/v1"];
    expectInvariantViolation(missingBaseCandidate, /endpoint candidates/i);

    const invalidReasoning = getDefaultConfig();
    (invalidReasoning.providerPresets[0] as unknown as Record<string, unknown>).reasoning = {
      supportsThinking: true,
      supportsEffort: true,
      thinkingParam: "",
      effortParam: "reasoning_effort",
      outputFormat: "reasoning_content"
    };
    expectInvariantViolation(invalidReasoning, /provider reasoning/i);
  });

  it.each([
    {
      label: "Anthropic Native",
      apiFormat: "anthropic_messages" as const,
      authScheme: "anthropic-api-key" as const,
      baseUrl: "https://api.anthropic.com/v1"
    },
    {
      label: "Gemini Native",
      apiFormat: "gemini_generate_content" as const,
      authScheme: "google-api-key" as const,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta"
    },
    {
      label: "Bedrock Converse",
      apiFormat: "bedrock_converse" as const,
      authScheme: "aws-sigv4" as const,
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com"
    }
  ])("accepts native LLM protocol api format $apiFormat", ({ label, apiFormat, authScheme, baseUrl }) => {
    const config = getDefaultConfig();
    config.providerPresets[0] = {
      ...config.providerPresets[0],
      displayName: label,
      apiFormat,
      authScheme,
      baseUrl,
      endpointCandidates: [baseUrl]
    };

    expect(() => assertValidConfigInvariants(config)).not.toThrow();
  });

  it("rejects provider auth schemes that do not match the api format", () => {
    const config = getDefaultConfig();
    config.providerPresets[0] = {
      ...config.providerPresets[0],
      apiFormat: "anthropic_messages",
      authScheme: "bearer"
    };

    expectInvariantViolation(config, /provider auth scheme.*anthropic_messages/i);
  });

  it("requires template names and default output file names to be non-empty", () => {
    const missingName = getDefaultConfig();
    missingName.builtInTemplates[0].name = "";
    expectInvariantViolation(missingName, /template name/i);

    const missingOutputFile = getDefaultConfig();
    missingOutputFile.builtInTemplates[0].defaultOutputFileName = " ";
    expectInvariantViolation(missingOutputFile, /default output file name/i);
  });

  it("requires extraction chapter defaults to be valid integers and ordered", () => {
    const zeroSingleRun = getDefaultConfig();
    zeroSingleRun.extractionParameterDefaults.singleRunChapterCount = 0;
    expectInvariantViolation(zeroSingleRun, /single run chapter count/i);

    const tooSmallExtractionWindow = getDefaultConfig();
    tooSmallExtractionWindow.extractionParameterDefaults.singleRunChapterCount = 3;
    tooSmallExtractionWindow.extractionParameterDefaults.extractionChapterCount = 2;
    expectInvariantViolation(tooSmallExtractionWindow, /greater than or equal/i);
  });

  it("requires overlap chapter count to be a non-negative integer smaller than single-run count", () => {
    const negativeOverlap = getDefaultConfig();
    negativeOverlap.extractionParameterDefaults.overlapChapterCount = -1;
    expectInvariantViolation(negativeOverlap, /overlap chapter count/i);

    const fractionalOverlap = getDefaultConfig();
    fractionalOverlap.extractionParameterDefaults.overlapChapterCount = 0.5;
    expectInvariantViolation(fractionalOverlap, /overlap chapter count/i);

    const overlapMatchesSingleRun = getDefaultConfig();
    overlapMatchesSingleRun.extractionParameterDefaults.singleRunChapterCount = 2;
    overlapMatchesSingleRun.extractionParameterDefaults.overlapChapterCount = 2;
    expectInvariantViolation(overlapMatchesSingleRun, /less than single run chapter count/i);
  });

  it("requires menu item ids to be unique across menus", () => {
    const config = getDefaultConfig();
    config.menu.userMenu.push({ ...config.menu.mainNavigation[0] });

    expectInvariantViolation(config, /menu item id/i);
  });

  it("requires task actions to be allowed by schema", () => {
    const config = getDefaultConfig();
    (config.taskStatus.pending.allowedActions as string[]).push("archive");

    expectInvariantViolation(config, /task action/i);
  });

  it("requires route failure max retries to be a non-negative integer", () => {
    const negativeRetries = getDefaultConfig();
    negativeRetries.extractionRuleDefaults.routeFailurePolicy.maxRetries = -1;
    expectInvariantViolation(negativeRetries, /route failure max retries/i);

    const fractionalRetries = getDefaultConfig();
    fractionalRetries.extractionRuleDefaults.routeFailurePolicy.maxRetries = 1.5;
    expectInvariantViolation(fractionalRetries, /route failure max retries/i);
  });

  it("requires route failure policy enum values to be allowed", () => {
    const invalidStrategy = getDefaultConfig();
    invalidStrategy.extractionRuleDefaults.routeFailurePolicy.fallbackStrategy = "alwaysRetry" as never;
    expectInvariantViolation(invalidStrategy, /fallback strategy/i);

    const invalidSource = getDefaultConfig();
    invalidSource.extractionRuleDefaults.routeFailurePolicy.fallbackSource = "handler" as never;
    expectInvariantViolation(invalidSource, /fallback source/i);

    const invalidNoMatch = getDefaultConfig();
    invalidNoMatch.extractionRuleDefaults.routeFailurePolicy.onFallbackNoMatch = "throw" as never;
    expectInvariantViolation(invalidNoMatch, /fallback no match/i);
  });

  it("requires each extraction rule section to contain non-empty rules", () => {
    const cases: Array<{
      name: "commonExtractionRules" | "writeRules" | "skipAlreadyExtractedRules";
      invalidRules: string[];
      messagePattern: RegExp;
    }> = [
      { name: "commonExtractionRules", invalidRules: [], messagePattern: /common extraction rules/i },
      { name: "commonExtractionRules", invalidRules: [" "], messagePattern: /common extraction rules/i },
      { name: "writeRules", invalidRules: [], messagePattern: /write rules/i },
      { name: "writeRules", invalidRules: [" "], messagePattern: /write rules/i },
      { name: "skipAlreadyExtractedRules", invalidRules: [], messagePattern: /skip already extracted rules/i },
      { name: "skipAlreadyExtractedRules", invalidRules: [" "], messagePattern: /skip already extracted rules/i },
    ];

    for (const testCase of cases) {
      const config = getDefaultConfig();
      config.extractionRuleDefaults.ruleSections[testCase.name] = testCase.invalidRules;
      expectInvariantViolation(config, testCase.messagePattern);
    }
  });

  it("requires template group fallback strategy to be allowed", () => {
    const config = getDefaultConfig();
    config.extractionRuleDefaults.templateGroupFallbackStrategy = "first-template" as never;

    expectInvariantViolation(config, /template group fallback strategy/i);
  });

  it("requires max full templates per call to be a positive integer", () => {
    for (const invalidValue of [0, 1.5]) {
      const config = getDefaultConfig();
      config.extractionRuleDefaults.maxFullTemplatesPerCall = invalidValue;
      expectInvariantViolation(config, /max full templates per call/i);
    }
  });

  it("requires template batching defaults to be configured and synced with the compatibility field", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults.extractionRuleDefaults as unknown as Record<string, unknown>)
      .templateBatching;
    expectInvariantViolation(missingDefaults, /template batching defaults/i);

    const invalidBatchSize = getDefaultConfig();
    invalidBatchSize.extractionRuleDefaults.templateBatching.maxTemplatesPerCall = 0;
    expectInvariantViolation(invalidBatchSize, /template batching max templates per call/i);

    const invalidBudget = getDefaultConfig();
    invalidBudget.extractionRuleDefaults.templateBatching.promptBudgetChars = 0;
    expectInvariantViolation(invalidBudget, /template batching prompt budget chars/i);

    const duplicateTags = getDefaultConfig();
    duplicateTags.extractionRuleDefaults.templateBatching.nonMergeableTemplateTags = [
      "high-risk",
      "high-risk"
    ];
    expectInvariantViolation(duplicateTags, /non-mergeable template tags/i);

    const divergedCompatibilityField = getDefaultConfig();
    divergedCompatibilityField.extractionRuleDefaults.maxFullTemplatesPerCall = 2;
    expectInvariantViolation(divergedCompatibilityField, /must match template batching/i);
  });

  it.each([0, -1])(
    "requires template batch failure retry interval to be positive: %s",
    (failureRetryIntervalMs) => {
      const config = getDefaultConfig();
      config.extractionRuleDefaults.templateBatching.failureRetryIntervalMs = failureRetryIntervalMs;

      expectInvariantViolation(config, /template batching failure retry interval/i);
    }
  );

  it("requires template prompt profile defaults to be configured", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).templatePromptProfileDefaults;
    expectInvariantViolation(missingDefaults, /template prompt profile defaults/i);

    const missingPatterns = getDefaultConfig();
    missingPatterns.templatePromptProfileDefaults.exampleSectionPatterns = [];
    expectInvariantViolation(missingPatterns, /example section patterns/i);

    const invalidMinChars = getDefaultConfig();
    invalidMinChars.templatePromptProfileDefaults.minProfileChars = 0;
    expectInvariantViolation(invalidMinChars, /template prompt profile min chars/i);
  });

  it("requires batch outcome defaults to be configured", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).batchOutcomeDefaults;
    expectInvariantViolation(missingDefaults, /batch outcome defaults/i);

    const invalidKeyMode = getDefaultConfig();
    invalidKeyMode.batchOutcomeDefaults.outcomeKeyMode = "fileName" as never;
    expectInvariantViolation(invalidKeyMode, /batch outcome key mode/i);

    const invalidNoUpdateTool = getDefaultConfig();
    invalidNoUpdateTool.batchOutcomeDefaults.noUpdateToolName = "noop" as never;
    expectInvariantViolation(invalidNoUpdateTool, /no-update tool name/i);

    const invalidCorrectionRounds = getDefaultConfig();
    invalidCorrectionRounds.batchOutcomeDefaults.maxCorrectionRounds = 0;
    expectInvariantViolation(invalidCorrectionRounds, /batch outcome max correction rounds/i);
  });

  it("requires coverage index defaults to be outside model-readable reports paths", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).coverageIndexDefaults;
    expectInvariantViolation(missingDefaults, /coverage index defaults/i);

    const reportsPath = getDefaultConfig();
    reportsPath.coverageIndexDefaults.relativePath = "reports/.index/coverage.json";
    expectInvariantViolation(reportsPath, /must not be under reports/i);

    const absolutePath = getDefaultConfig();
    absolutePath.coverageIndexDefaults.relativePath = "C:/tmp/coverage.json";
    expectInvariantViolation(absolutePath, /coverage index relative path/i);

    const invalidStrategy = getDefaultConfig();
    invalidStrategy.coverageIndexDefaults.corruptionStrategy = "ignore" as never;
    expectInvariantViolation(invalidStrategy, /coverage index corruption strategy/i);

    const duplicateFields = getDefaultConfig();
    duplicateFields.coverageIndexDefaults.keyFields = ["bookId", "bookId"];
    expectInvariantViolation(duplicateFields, /coverage index key fields/i);
  });

  it("requires staged-card flow defaults to preserve the staged protocol boundaries", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).stagedCardFlowDefaults;
    expectInvariantViolation(missingDefaults, /staged card flow defaults/i);

    const invalidSummaryLimit = getDefaultConfig();
    invalidSummaryLimit.stagedCardFlowDefaults.summaryMaxChars = 0;
    expectInvariantViolation(invalidSummaryLimit, /staged card summary max chars/i);

    const invalidSummaryTarget = getDefaultConfig();
    invalidSummaryTarget.stagedCardFlowDefaults.summaryTargetChars =
      invalidSummaryTarget.stagedCardFlowDefaults.summaryMaxChars;
    expectInvariantViolation(invalidSummaryTarget, /summary target chars must be lower/i);

    const invalidInteractionLimit = getDefaultConfig();
    invalidInteractionLimit.stagedCardFlowDefaults.modelInteractionMaxChars = 0;
    expectInvariantViolation(invalidInteractionLimit, /model interaction max chars/i);

    const invalidTools = getDefaultConfig();
    (invalidTools.stagedCardFlowDefaults.stageToolNames as {
      merge: { whole_card: string[] };
    }).merge.whole_card = ["apply_whole_card_changes", "write_file"];
    expectInvariantViolation(invalidTools, /staged card merge tool names/i);

    const invalidBoundaryProfile = getDefaultConfig();
    invalidBoundaryProfile.stagedCardFlowDefaults.defaultCardBoundaryProfile.cardHeadingLevel = 4 as never;
    expectInvariantViolation(invalidBoundaryProfile, /staged card default boundary profile heading level/i);

    const unsafeSensitiveDisposition = getDefaultConfig();
    unsafeSensitiveDisposition.stagedCardFlowDefaults.sensitiveInputPolicy.scopes.unscoped_artifact
      .disposition = "recover_window" as never;
    expectInvariantViolation(unsafeSensitiveDisposition, /unscoped_artifact disposition/i);

    const invalidSensitiveAttemptLimit = getDefaultConfig();
    invalidSensitiveAttemptLimit.stagedCardFlowDefaults.sensitiveInputPolicy.scopes.raw_window.maxAttempts = 0;
    expectInvariantViolation(invalidSensitiveAttemptLimit, /raw_window max attempts/i);
  });

  it("requires report path policy, rule layers and quantity policy defaults", () => {
    const missingPathPolicy = getDefaultConfig();
    delete (missingPathPolicy as unknown as Record<string, unknown>).reportPathPolicyDefaults;
    expectInvariantViolation(missingPathPolicy, /report path policy defaults/i);

    const nestedReports = getDefaultConfig();
    nestedReports.reportPathPolicyDefaults.allowSubdirectories = true;
    expectInvariantViolation(nestedReports, /flat report path policy/i);

    const missingRuleLayers = getDefaultConfig();
    missingRuleLayers.ruleLayerDefaults.p0HardRules = [];
    expectInvariantViolation(missingRuleLayers, /p0 hard rules/i);

    const invalidQuantityPolicy = getDefaultConfig();
    invalidQuantityPolicy.quantityPolicyDefaults.defaultMinItemsWhenEvidenceExists = -1;
    expectInvariantViolation(invalidQuantityPolicy, /quantity policy default minimum/i);
  });

  it("requires raw window report defaults and prefixes to be present", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).rawWindowReportDefaults;
    expectInvariantViolation(missingDefaults, /raw window report defaults/i);

    const missingFileNamePrefix = getDefaultConfig();
    (missingFileNamePrefix as unknown as Record<string, unknown>).rawWindowReportDefaults = {
      displayNamePrefix: "原始窗口"
    };
    expectInvariantViolation(missingFileNamePrefix, /raw window report file name prefix/i);

    const missingDisplayNamePrefix = getDefaultConfig();
    (missingDisplayNamePrefix as unknown as Record<string, unknown>).rawWindowReportDefaults = {
      fileNamePrefix: "raw-window"
    };
    expectInvariantViolation(missingDisplayNamePrefix, /raw window report display name prefix/i);
  });

  it("requires raw window report prefixes to be non-empty and file-name safe", () => {
    for (const invalidPrefix of [
      "",
      " ",
      "raw/window",
      "raw\\window",
      "C:raw-window",
      "\0raw-window",
      "raw-window.md",
      "raw-window.MD "
    ]) {
      const config = getDefaultConfig();
      config.rawWindowReportDefaults.fileNamePrefix = invalidPrefix;
      expectInvariantViolation(config, /raw window report file name prefix/i);
    }

    const missingDisplayNamePrefix = getDefaultConfig();
    missingDisplayNamePrefix.rawWindowReportDefaults.displayNamePrefix = " ";
    expectInvariantViolation(
      missingDisplayNamePrefix,
      /raw window report display name prefix/i
    );
  });

  it("requires tool loop defaults to be configured and internally valid", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).toolLoopDefaults;
    expectInvariantViolation(missingDefaults, /tool loop defaults/i);

    expectInvariantViolation(
      withToolLoopDefaults({ enabledToolNames: [] }),
      /tool loop enabled tool names/i
    );
    expectInvariantViolation(
      withToolLoopDefaults({ enabledToolNames: ["read_file", "read_file"] }),
      /tool loop enabled tool names/i
    );
    expectInvariantViolation(
      withToolLoopDefaults({ enabledToolNames: ["read_file", "move_file"] }),
      /tool loop enabled tool name/i
    );
    expectInvariantViolation(
      withToolLoopDefaults({ systemInstruction: " " }),
      /tool loop system instruction/i
    );
    expectInvariantViolation(
      withToolLoopDefaults({ windowInstructionLines: [] }),
      /tool loop window instruction lines/i
    );
    expectInvariantViolation(
      withToolLoopDefaults({ windowInstructionLines: [" "] }),
      /tool loop window instruction lines/i
    );

    const missingRepeatLimit = getDefaultConfig();
    delete (
      missingRepeatLimit.toolLoopDefaults as unknown as Record<string, unknown>
    ).maxRepeatedRecoverableToolErrors;
    expectInvariantViolation(missingRepeatLimit, /recoverable tool errors/i);

    const zeroRepeatLimit = getDefaultConfig();
    zeroRepeatLimit.toolLoopDefaults.maxRepeatedRecoverableToolErrors = 0;
    expectInvariantViolation(zeroRepeatLimit, /recoverable tool errors/i);

    const fractionalRepeatLimit = getDefaultConfig();
    fractionalRepeatLimit.toolLoopDefaults.maxRepeatedRecoverableToolErrors = 1.5;
    expectInvariantViolation(fractionalRepeatLimit, /recoverable tool errors/i);

    const missingHints = getDefaultConfig();
    delete (
      missingHints.toolLoopDefaults as unknown as Record<string, unknown>
    ).recoverableToolErrorHints;
    expectInvariantViolation(missingHints, /recoverable tool error hints/i);

    const missingHintKey = getDefaultConfig();
    delete (
      missingHintKey.toolLoopDefaults.recoverableToolErrorHints as unknown as Record<
        string,
        unknown
      >
    ).replacement_text_not_found;
    expectInvariantViolation(missingHintKey, /replacement_text_not_found/i);

    const emptyHint = getDefaultConfig();
    emptyHint.toolLoopDefaults.recoverableToolErrorHints.tool_invalid_arguments = " ";
    expectInvariantViolation(emptyHint, /tool_invalid_arguments/i);

    const missingFormatExample = getDefaultConfig();
    missingFormatExample.toolLoopDefaults.recoverableToolErrorHints.tool_invalid_arguments =
      "工具参数无效，请根据错误消息修正参数后重试。";
    expectInvariantViolation(missingFormatExample, /正确格式示例/i);
  });

  it("requires valid job scheduler concurrency limits", () => {
    expectInvariantViolation(withJobSchedulerDefaults({ maxConcurrentJobs: 0 }), /job scheduler max concurrent jobs/i);
    expectInvariantViolation(withJobSchedulerDefaults({ maxAllowedConcurrentJobs: 0 }), /job scheduler max allowed concurrent jobs/i);
    expectInvariantViolation(
      withJobSchedulerDefaults({ maxConcurrentJobs: 4, maxAllowedConcurrentJobs: 3 }),
      /job scheduler max concurrent jobs/i
    );
    expectInvariantViolation(withJobSchedulerDefaults({ maxConcurrentJobsPerBook: 2 }), /job scheduler per book/i);
  });

  it("requires job scheduler queue labels to be configured", () => {
    expectInvariantViolation(withJobSchedulerDefaults({ queuedByGlobalLimitText: " " }), /global limit queue text/i);
    expectInvariantViolation(withJobSchedulerDefaults({ queuedByBookLimitText: "" }), /book limit queue text/i);
  });

  it("requires MiniMax Token Plan quota matching rules to be valid", () => {
    const duplicateProvider = getDefaultConfig();
    duplicateProvider.minimaxTokenPlanWaitDefaults.providerPresetIds.push("minimax");
    expectInvariantViolation(duplicateProvider, /MiniMax Token Plan provider preset ids/i);

    const invalidModelPattern = getDefaultConfig();
    invalidModelPattern.minimaxTokenPlanWaitDefaults.textQuotaModelNamePatterns = ["["];
    expectInvariantViolation(invalidModelPattern, /text quota model name pattern is invalid/i);
  });

  it("requires valid initial window timing estimate bounds", () => {
    const zeroMinimum = getDefaultConfig();
    zeroMinimum.jobTimingDefaults.initialWindowEstimateMinMs = 0;
    expectInvariantViolation(zeroMinimum, /initial window estimate minimum/i);

    const fractionalMaximum = getDefaultConfig();
    fractionalMaximum.jobTimingDefaults.initialWindowEstimateMaxMs = 120000.5;
    expectInvariantViolation(fractionalMaximum, /initial window estimate maximum/i);

    const reversedBounds = getDefaultConfig();
    reversedBounds.jobTimingDefaults.initialWindowEstimateMinMs = 120001;
    expectInvariantViolation(reversedBounds, /must not exceed/i);
  });

  it("requires failed job retry defaults to be configured with a positive interval", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).jobFailureRetryDefaults;
    expectInvariantViolation(missingDefaults, /job failure retry defaults/i);

    expectInvariantViolation(
      withJobFailureRetryDefaults({ failureRetryIntervalMs: 0 }),
      /failure retry interval/i
    );
    expectInvariantViolation(
      withJobFailureRetryDefaults({ failureRetryIntervalMs: 1.5 }),
      /failure retry interval/i
    );
  });

  it("requires LLM failure policy defaults to contain switchable error rules", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).llmFailurePolicyDefaults;
    expectInvariantViolation(missingDefaults, /llm failure policy defaults/i);

    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ nonRetryableContextLimitFragments: [] }),
      /non-retryable context limit fragments/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ sensitiveInputHttpStatuses: [] }),
      /sensitive input http statuses/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ sensitiveInputErrorCodes: [] }),
      /sensitive input error codes/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ sensitiveInputMessageFragments: [] }),
      /sensitive input message fragments/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableHttpStatuses: [] }),
      /switchable http statuses/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableHttpStatuses: [429, 429] }),
      /switchable http statuses/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableHttpStatuses: [99] }),
      /switchable http statuses/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableMessageFragments: ["rate limit", " "] }),
      /switchable message fragments/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableNetworkErrorFragments: [] }),
      /switchable network error fragments/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ maxAutoFallbackRoundsPerWindow: 0 }),
      /max auto fallback rounds/i
    );

    const invalidSensitiveFallbackDefault = getDefaultConfig();
    invalidSensitiveFallbackDefault.llmFailurePolicyDefaults.autoSwitchModelOnSensitiveInputByDefault =
      "true" as unknown as boolean;
    expectInvariantViolation(invalidSensitiveFallbackDefault, /model fallback default/i);
  });
});

function withJobSchedulerDefaults(
  overrides: Partial<NovelExtractorConfig["jobSchedulerDefaults"]>
): NovelExtractorConfig {
  const config = getDefaultConfig();
  config.jobSchedulerDefaults = {
    maxConcurrentJobs: 2,
    maxAllowedConcurrentJobs: 3,
    maxConcurrentJobsPerBook: 1,
    queuedByGlobalLimitText: "等待可用运行槽",
    queuedByBookLimitText: "等待同书任务完成",
    ...overrides
  };
  return config;
}

function withJobFailureRetryDefaults(
  overrides: Partial<JobFailureRetryDefaultsTestShape>
): NovelExtractorConfig {
  const config = getDefaultConfig();
  (config as unknown as { jobFailureRetryDefaults: JobFailureRetryDefaultsTestShape })
    .jobFailureRetryDefaults = {
      failureRetryIntervalMs: 300000,
      ...overrides
    };
  return config;
}

function withLlmFailurePolicyDefaults(
  overrides: Partial<LlmFailurePolicyDefaultsTestShape>
): NovelExtractorConfig {
  const config = getDefaultConfig();
  (config as unknown as { llmFailurePolicyDefaults: LlmFailurePolicyDefaultsTestShape })
    .llmFailurePolicyDefaults = {
      autoSwitchModelOnSensitiveInputByDefault: true,
      nonRetryableContextLimitFragments: ["context_length_exceeded", "maximum context length"],
      sensitiveInputHttpStatuses: [400, 403],
      sensitiveInputErrorCodes: ["image_content_policy_violation"],
      sensitiveInputMessageFragments: ["input new_sensitive"],
      switchableHttpStatuses: [408, 429, 500],
      switchableMessageFragments: ["rate limit", "quota"],
      switchableNetworkErrorFragments: ["fetch failed", "ECONNRESET"],
      maxAutoFallbackRoundsPerWindow: 2,
      ...overrides
    };
  return config;
}
