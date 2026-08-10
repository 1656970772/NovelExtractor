import type {
  BatchOutcomeKeyMode,
  CoverageIndexCorruptionStrategy,
  MenuItemConfig,
  NovelExtractorConfig,
  ProviderApiFormat,
  ProviderAuthScheme,
  ProviderReasoningCapability,
  QuantityPolicyDefaults,
  ReportPathPolicyMode,
  TaskAction,
  TemplateGroupFallbackStrategy,
  ToolLoopToolName
} from "./schema";

export class ConfigInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigInvariantError";
  }
}

const ALLOWED_TASK_ACTIONS = new Set<TaskAction>([
  "start",
  "pause",
  "resume",
  "restart",
  "delete"
]);
const ALLOWED_PROVIDER_API_FORMATS = new Set<ProviderApiFormat>([
  "openai_chat",
  "openai_responses",
  "anthropic_messages",
  "gemini_generate_content",
  "bedrock_converse"
]);
const ALLOWED_PROVIDER_AUTH_SCHEMES = new Set<ProviderAuthScheme>([
  "bearer",
  "anthropic-api-key",
  "google-api-key",
  "aws-sigv4"
]);
const PROVIDER_AUTH_SCHEMES_BY_API_FORMAT: Record<ProviderApiFormat, Set<ProviderAuthScheme>> = {
  openai_chat: new Set(["bearer"]),
  openai_responses: new Set(["bearer"]),
  anthropic_messages: new Set(["anthropic-api-key"]),
  gemini_generate_content: new Set(["google-api-key"]),
  bedrock_converse: new Set(["aws-sigv4"])
};
const ALLOWED_REASONING_EFFORT_PARAMS = new Set<
  ProviderReasoningCapability["effortParam"]
>(["reasoning_effort", "none"]);
const ALLOWED_REASONING_OUTPUT_FORMATS = new Set<
  ProviderReasoningCapability["outputFormat"]
>(["reasoning_content"]);
const REQUIRED_TASK_ACTIONS: TaskAction[] = ["start", "pause", "resume", "restart", "delete"];
const ALLOWED_FALLBACK_STRATEGIES = new Set(["none", "semanticRuleFilter", "matchAll"]);
const ALLOWED_FALLBACK_SOURCES = new Set(["runtimePolicySnapshot", "rulesSnapshot"]);
const ALLOWED_FALLBACK_NO_MATCH_ACTIONS = new Set(["no-update", "blocked_for_user"]);
const ALLOWED_TEMPLATE_GROUP_FALLBACK_STRATEGIES = new Set<TemplateGroupFallbackStrategy>([
  "one-template-per-group",
  "by-output-file"
]);
const ALLOWED_BATCH_OUTCOME_KEY_MODES = new Set<BatchOutcomeKeyMode>([
  "outputFileName",
  "templateIdAndOutputFileName"
]);
const ALLOWED_COVERAGE_INDEX_CORRUPTION_STRATEGIES = new Set<CoverageIndexCorruptionStrategy>([
  "fail",
  "conservative-rerun"
]);
const ALLOWED_REPORT_PATH_POLICY_MODES = new Set<ReportPathPolicyMode>(["flat"]);
const ALLOWED_QUANTITY_EVIDENCE_SCOPES = new Set<QuantityPolicyDefaults["evidenceScope"]>([
  "current-window"
]);
const ALLOWED_STAGED_CARD_FIELD_STRATEGIES = new Set(["markdown-fields", "level-four-sections"]);
const ALLOWED_TOOL_LOOP_TOOL_NAMES = new Set<ToolLoopToolName>([
  "read_file",
  "read_report_excerpt",
  "upsert_report_section",
  "grep",
  "glob",
  "ls",
  "write_file",
  "edit_file",
  "multi_edit",
  "bash",
  "bash_output",
  "wait",
  "kill_shell",
  "mark_no_update"
]);
const REQUIRED_RECOVERABLE_TOOL_ERROR_HINT_KEYS = [
  "replacement_text_not_found",
  "replacement_text_not_unique",
  "read_tool_target_not_found",
  "read_tool_scope_denied",
  "bash_tool_scope_denied",
  "write_tool_scope_denied",
  "bash_runtime_failure",
  "tool_schema_invalid_arguments",
  "read_tool_invalid_arguments",
  "edit_target_not_found",
  "tool_not_enabled",
  "tool_invalid_arguments"
] as const;
const WINDOWS_DRIVE_PATH_PREFIX = /^[A-Za-z]:/;

function assertNonEmpty(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ConfigInvariantError(`${label} must be non-empty.`);
  }
}

function assertConfigObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigInvariantError(`${label} must be configured.`);
  }
}

function assertUnique(values: string[], label: string): void {
  const seen = new Set<string>();

  for (const value of values) {
    if (seen.has(value)) {
      throw new ConfigInvariantError(`${label} must be unique: ${value}.`);
    }
    seen.add(value);
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigInvariantError(`${label} must be a positive integer.`);
  }
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new ConfigInvariantError(`${label} must be a non-negative integer.`);
  }
}

function assertAllowedValue(value: string, allowedValues: Set<string>, label: string): void {
  if (!allowedValues.has(value)) {
    throw new ConfigInvariantError(`${label} is not allowed: ${value}.`);
  }
}

function assertBoolean(value: unknown, label: string): asserts value is boolean {
  if (typeof value !== "boolean") {
    throw new ConfigInvariantError(`${label} must be a boolean.`);
  }
}

function assertNonEmptyRules(rules: unknown, label: string): void {
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new ConfigInvariantError(`${label} must contain at least one rule.`);
  }

  rules.forEach((rule, index) => {
    assertNonEmpty(rule, `${label} rule ${index + 1}`);
  });
}

function assertNonEmptyStringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigInvariantError(`${label} must contain at least one value.`);
  }

  value.forEach((item, index) => {
    assertNonEmpty(item, `${label} ${index + 1}`);
  });
}

function assertHttpStatusArray(value: unknown, label: string): asserts value is number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigInvariantError(`${label} must contain at least one status.`);
  }

  value.forEach((status, index) => {
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new ConfigInvariantError(`${label} ${index + 1} must be a valid HTTP status.`);
    }
  });
  assertUnique(
    value.map((status) => String(status)),
    label
  );
}

function assertProviderReasoning(value: unknown, label: string): void {
  assertConfigObject(value, label);

  assertBoolean(value.supportsThinking, `${label} supports thinking`);
  assertBoolean(value.supportsEffort, `${label} supports effort`);
  assertNonEmpty(value.thinkingParam, `${label} thinking param`);
  assertAllowedValue(String(value.thinkingParam), new Set(["thinking"]), `${label} thinking param`);
  assertNonEmpty(value.effortParam, `${label} effort param`);
  assertAllowedValue(
    String(value.effortParam),
    ALLOWED_REASONING_EFFORT_PARAMS as Set<string>,
    `${label} effort param`
  );
  assertNonEmpty(value.outputFormat, `${label} output format`);
  assertAllowedValue(
    String(value.outputFormat),
    ALLOWED_REASONING_OUTPUT_FORMATS as Set<string>,
    `${label} output format`
  );
  if (value.effortValueMode !== undefined) {
    assertAllowedValue(String(value.effortValueMode), new Set(["deepseek"]), `${label} effort value mode`);
  }
}

function assertProviderPresets(config: NovelExtractorConfig): void {
  if (!Array.isArray(config.providerPresets)) {
    throw new ConfigInvariantError("provider presets must be configured.");
  }

  assertUnique(
    config.providerPresets.map((provider) => provider.id),
    "provider preset id"
  );

  for (const provider of config.providerPresets) {
    assertAllowedValue(
      String(provider.apiFormat),
      ALLOWED_PROVIDER_API_FORMATS as Set<string>,
      `provider api format for ${provider.id}`
    );
    assertAllowedValue(
      String(provider.authScheme),
      ALLOWED_PROVIDER_AUTH_SCHEMES as Set<string>,
      `provider auth scheme for ${provider.id}`
    );
    assertAllowedValue(
      String(provider.authScheme),
      PROVIDER_AUTH_SCHEMES_BY_API_FORMAT[provider.apiFormat] as Set<string>,
      `provider auth scheme for ${provider.id} api format ${provider.apiFormat}`
    );

    if (provider.reasoning !== undefined) {
      assertProviderReasoning(provider.reasoning, `provider reasoning for ${provider.id}`);
    }

    if (!provider.allowsUserModels) {
      assertNonEmpty(provider.baseUrl, `provider base url for ${provider.id}`);
      if (!Array.isArray(provider.endpointCandidates)) {
        throw new ConfigInvariantError(
          `endpoint candidates for provider ${provider.id} must be configured.`
        );
      }
      provider.endpointCandidates.forEach((candidate, index) => {
        assertNonEmpty(candidate, `endpoint candidates for provider ${provider.id} ${index + 1}`);
      });
      if (!provider.endpointCandidates.includes(provider.baseUrl)) {
        throw new ConfigInvariantError(
          `endpoint candidates for provider ${provider.id} must include baseUrl.`
        );
      }
    }

    if (!Array.isArray(provider.models)) {
      throw new ConfigInvariantError(`models for provider ${provider.id} must be configured.`);
    }
    for (const model of provider.models) {
      assertNonEmpty(model.id, `model id for provider ${provider.id}`);
    }
    assertUnique(
      provider.models.map((model) => model.id),
      `model id for provider ${provider.id}`
    );
  }
}

function assertSafeRawWindowReportFileNamePrefix(value: unknown): void {
  const label = "raw window report file name prefix";
  assertNonEmpty(value, label);

  if (value.includes("\0")) {
    throw new ConfigInvariantError(`${label} must not contain null characters.`);
  }
  if (/[\\/]/.test(value)) {
    throw new ConfigInvariantError(`${label} must not contain path separators.`);
  }
  if (WINDOWS_DRIVE_PATH_PREFIX.test(value.trim())) {
    throw new ConfigInvariantError(`${label} must not use absolute path semantics.`);
  }
  if (value.trim().toLowerCase().endsWith(".md")) {
    throw new ConfigInvariantError(`${label} must not include a .md suffix.`);
  }
}

function assertSafeRelativePath(value: unknown, label: string): asserts value is string {
  assertNonEmpty(value, label);

  const normalizedValue = value.replace(/\\/g, "/").trim();
  if (normalizedValue.startsWith("/") || WINDOWS_DRIVE_PATH_PREFIX.test(normalizedValue)) {
    throw new ConfigInvariantError(`${label} must be a relative path.`);
  }
  if (
    normalizedValue === "." ||
    normalizedValue === ".." ||
    normalizedValue.includes("../") ||
    normalizedValue.includes("/..")
  ) {
    throw new ConfigInvariantError(`${label} must not traverse directories.`);
  }
}

function assertRawWindowReportDefaults(config: NovelExtractorConfig): void {
  const rawWindowReportDefaults = (config as { rawWindowReportDefaults?: unknown })
    .rawWindowReportDefaults;

  if (
    rawWindowReportDefaults === null ||
    typeof rawWindowReportDefaults !== "object" ||
    Array.isArray(rawWindowReportDefaults)
  ) {
    throw new ConfigInvariantError("raw window report defaults must be configured.");
  }

  const defaults = rawWindowReportDefaults as Record<string, unknown>;
  assertSafeRawWindowReportFileNamePrefix(defaults.fileNamePrefix);
  assertNonEmpty(defaults.displayNamePrefix, "raw window report display name prefix");
}

function assertSafeDirectoryName(value: unknown, label: string): void {
  assertNonEmpty(value, label);

  if (value === "." || value === ".." || /[\\/]/u.test(value)) {
    throw new ConfigInvariantError(`${label} must be a single directory name.`);
  }
}

function assertStagedCardBoundaryProfile(value: unknown, label: string): void {
  assertConfigObject(value, `${label} boundary profile`);
  const profile = value as Record<string, unknown>;

  if (profile.cardHeadingLevel !== 3) {
    throw new ConfigInvariantError(`${label} boundary profile heading level must be 3.`);
  }
  assertAllowedValue(
    String(profile.fieldStrategy),
    ALLOWED_STAGED_CARD_FIELD_STRATEGIES,
    `${label} boundary profile field strategy`
  );
}

function assertStagedCardFlowDefaults(config: NovelExtractorConfig): void {
  const stagedCardFlowDefaults = (config as { stagedCardFlowDefaults?: unknown }).stagedCardFlowDefaults;
  assertConfigObject(stagedCardFlowDefaults, "staged card flow defaults");
  const defaults = stagedCardFlowDefaults as Record<string, unknown>;

  if (defaults.flowVersion !== "staged-card-v1") {
    throw new ConfigInvariantError("staged card flow version must be staged-card-v1.");
  }
  assertPositiveInteger(defaults.summaryTargetChars as number, "staged card summary target chars");
  assertPositiveInteger(defaults.summaryMaxChars as number, "staged card summary max chars");
  if ((defaults.summaryTargetChars as number) >= (defaults.summaryMaxChars as number)) {
    throw new ConfigInvariantError("staged card summary target chars must be lower than summary max chars.");
  }
  assertSafeDirectoryName(defaults.intermediateDirectoryName, "staged card intermediate directory name");
  assertSafeRelativePath(defaults.cardIndexRelativeDirectory, "staged card index relative directory");
  if (
    (defaults.cardIndexRelativeDirectory as string)
      .replace(/\\/g, "/")
      .toLowerCase()
      .startsWith("reports/")
  ) {
    throw new ConfigInvariantError("staged card index relative directory must not be under reports.");
  }

  assertPositiveInteger(
    defaults.modelInteractionMaxChars as number,
    "staged card model interaction max chars"
  );
  assertPositiveInteger(
    defaults.maxStructuredCorrectionRounds as number,
    "staged card max structured correction rounds"
  );

  assertStagedCardBoundaryProfile(defaults.defaultCardBoundaryProfile, "staged card default");
  assertConfigObject(defaults.cardBoundaryProfileOverrides, "staged card boundary profile overrides");
  for (const [outputFileName, profile] of Object.entries(defaults.cardBoundaryProfileOverrides)) {
    assertNonEmpty(outputFileName, "staged card boundary profile override output file name");
    assertStagedCardBoundaryProfile(profile, `staged card override ${outputFileName}`);
  }

  assertConfigObject(defaults.sensitiveInputPolicy, "staged sensitive input policy");
  const sensitiveInputPolicy = defaults.sensitiveInputPolicy as Record<string, unknown>;
  assertConfigObject(sensitiveInputPolicy.scopes, "staged sensitive input policy scopes");
  const sensitiveScopes = sensitiveInputPolicy.scopes as Record<string, unknown>;
  const allowedSensitiveDispositions = {
    raw_window: new Set(["recover_window", "block"]),
    candidate_artifact: new Set(["skip_candidate", "block"]),
    unscoped_artifact: new Set(["block"])
  } as const;
  for (const scope of ["raw_window", "candidate_artifact", "unscoped_artifact"] as const) {
    assertConfigObject(sensitiveScopes[scope], `staged sensitive input ${scope} policy`);
    const rule = sensitiveScopes[scope] as Record<string, unknown>;
    assertAllowedValue(
      String(rule.disposition),
      allowedSensitiveDispositions[scope],
      `staged sensitive input ${scope} disposition`
    );
    assertPositiveInteger(
      rule.maxAttempts as number,
      `staged sensitive input ${scope} max attempts`
    );
  }

  assertConfigObject(defaults.stageToolNames, "staged card stage tool names");
  const stageToolNames = defaults.stageToolNames as Record<string, unknown>;
  for (const stage of ["extract", "index"] as const) {
    if (!Array.isArray(stageToolNames[stage]) || stageToolNames[stage].length !== 0) {
      throw new ConfigInvariantError(`staged card ${stage} tool names must be empty.`);
    }
  }
  if (
    !Array.isArray(stageToolNames.match) ||
    stageToolNames.match.length !== 1 ||
    stageToolNames.match[0] !== "submit_match_result"
  ) {
    throw new ConfigInvariantError("staged card match tool names must contain only submit_match_result.");
  }
  const mergeToolNames = stageToolNames.merge;
  if (mergeToolNames === null || typeof mergeToolNames !== "object" || Array.isArray(mergeToolNames)) {
    throw new ConfigInvariantError("staged card merge tool names must be configured by merge mode.");
  }
  const mergeToolsByMode = mergeToolNames as Record<string, unknown>;
  const expectedMergeTools = {
    whole_card: ["apply_whole_card_changes", "skip_report_card_changes"],
    field_batch: ["apply_field_batch_changes", "skip_report_card_changes"]
  } as const;
  for (const mode of ["whole_card", "field_batch"] as const) {
    const actual = mergeToolsByMode[mode];
    if (
      !Array.isArray(actual) ||
      actual.length !== expectedMergeTools[mode].length ||
      actual.some((name, index) => name !== expectedMergeTools[mode][index])
    ) {
      throw new ConfigInvariantError(`staged card merge tool names are invalid for ${mode}.`);
    }
  }
}

function assertToolLoopDefaults(config: NovelExtractorConfig): void {
  const toolLoopDefaults = (config as { toolLoopDefaults?: unknown }).toolLoopDefaults;

  if (
    toolLoopDefaults === null ||
    typeof toolLoopDefaults !== "object" ||
    Array.isArray(toolLoopDefaults)
  ) {
    throw new ConfigInvariantError("tool loop defaults must be configured.");
  }

  const defaults = toolLoopDefaults as Record<string, unknown>;
  assertNonEmptyStringArray(defaults.enabledToolNames, "tool loop enabled tool names");
  assertUnique(defaults.enabledToolNames, "tool loop enabled tool names");
  defaults.enabledToolNames.forEach((toolName) => {
    assertAllowedValue(
      toolName,
      ALLOWED_TOOL_LOOP_TOOL_NAMES as Set<string>,
      "tool loop enabled tool name"
    );
  });
  assertNonEmpty(defaults.systemInstruction, "tool loop system instruction");
  assertNonEmptyStringArray(defaults.windowInstructionLines, "tool loop window instruction lines");

  if (typeof defaults.maxRepeatedRecoverableToolErrors !== "number") {
    throw new ConfigInvariantError(
      "tool loop max repeated recoverable tool errors must be a positive integer."
    );
  }
  assertPositiveInteger(
    defaults.maxRepeatedRecoverableToolErrors,
    "tool loop max repeated recoverable tool errors"
  );
  assertRequiredRecoverableToolErrorHints(defaults.recoverableToolErrorHints);
}

function assertRequiredRecoverableToolErrorHints(value: unknown): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigInvariantError("tool loop recoverable tool error hints must be configured.");
  }

  const hints = value as Record<string, unknown>;
  REQUIRED_RECOVERABLE_TOOL_ERROR_HINT_KEYS.forEach((key) => {
    const hint = hints[key];
    assertNonEmpty(hint, `tool loop recoverable tool error hint ${key}`);
    if (!hint.includes("正确格式示例")) {
      throw new ConfigInvariantError(
        `tool loop recoverable tool error hint ${key} must include 正确格式示例.`
      );
    }
  });
}

function assertTemplatePromptProfileDefaults(config: NovelExtractorConfig): void {
  assertConfigObject(config.templatePromptProfileDefaults, "template prompt profile defaults");
  const defaults = config.templatePromptProfileDefaults as Record<string, unknown>;

  assertNonEmpty(defaults.compressionVersion, "template prompt profile compression version");
  assertNonEmptyStringArray(
    defaults.exampleSectionPatterns,
    "template prompt profile example section patterns"
  );
  assertNonEmptyStringArray(
    defaults.referenceSectionPatterns,
    "template prompt profile reference section patterns"
  );
  assertNonEmptyStringArray(
    defaults.placeholderPatterns,
    "template prompt profile placeholder patterns"
  );
  assertNonEmptyStringArray(
    defaults.alwaysKeepHeadingPatterns,
    "template prompt profile always keep heading patterns"
  );
  if (typeof defaults.minProfileChars !== "number") {
    throw new ConfigInvariantError("template prompt profile min chars must be a positive integer.");
  }
  assertPositiveInteger(defaults.minProfileChars, "template prompt profile min chars");
}

function assertBatchOutcomeDefaults(config: NovelExtractorConfig): void {
  assertConfigObject(config.batchOutcomeDefaults, "batch outcome defaults");
  const defaults = config.batchOutcomeDefaults as Record<string, unknown>;

  assertAllowedValue(
    String(defaults.outcomeKeyMode),
    ALLOWED_BATCH_OUTCOME_KEY_MODES as Set<string>,
    "batch outcome key mode"
  );
  if (defaults.noUpdateToolName !== "mark_no_update") {
    throw new ConfigInvariantError("batch outcome no-update tool name must be mark_no_update.");
  }
  assertNonEmpty(
    defaults.missingOutcomeCorrectionTemplate,
    "batch outcome missing correction template"
  );
  if (typeof defaults.maxCorrectionRounds !== "number") {
    throw new ConfigInvariantError("batch outcome max correction rounds must be a positive integer.");
  }
  assertPositiveInteger(defaults.maxCorrectionRounds, "batch outcome max correction rounds");
}

function assertCoverageIndexDefaults(config: NovelExtractorConfig): void {
  assertConfigObject(config.coverageIndexDefaults, "coverage index defaults");
  const defaults = config.coverageIndexDefaults as Record<string, unknown>;

  assertSafeRelativePath(defaults.relativePath, "coverage index relative path");
  if (defaults.relativePath.replace(/\\/g, "/").toLowerCase().startsWith("reports/")) {
    throw new ConfigInvariantError("coverage index relative path must not be under reports.");
  }
  assertAllowedValue(
    String(defaults.corruptionStrategy),
    ALLOWED_COVERAGE_INDEX_CORRUPTION_STRATEGIES as Set<string>,
    "coverage index corruption strategy"
  );
  assertNonEmptyStringArray(defaults.keyFields, "coverage index key fields");
  assertUnique(defaults.keyFields, "coverage index key fields");
}

function assertReportPathPolicyDefaults(config: NovelExtractorConfig): void {
  assertConfigObject(config.reportPathPolicyDefaults, "report path policy defaults");
  const defaults = config.reportPathPolicyDefaults as Record<string, unknown>;

  assertAllowedValue(
    String(defaults.mode),
    ALLOWED_REPORT_PATH_POLICY_MODES as Set<string>,
    "report path policy mode"
  );
  assertNonEmpty(defaults.reportsAlias, "report path policy reports alias");
  assertBoolean(defaults.allowSubdirectories, "report path policy allow subdirectories");
  if (defaults.mode === "flat" && defaults.allowSubdirectories) {
    throw new ConfigInvariantError("flat report path policy must not allow subdirectories.");
  }
}

function assertRuleLayerDefaults(config: NovelExtractorConfig): void {
  assertConfigObject(config.ruleLayerDefaults, "rule layer defaults");
  const defaults = config.ruleLayerDefaults as Record<string, unknown>;

  assertNonEmptyRules(defaults.p0HardRules, "p0 hard rules");
  assertNonEmptyRules(defaults.qualityRules, "quality rules");
  assertNonEmptyRules(defaults.formatRules, "format rules");
  assertNonEmptyRules(defaults.postWriteGuards, "post write guards");
}

function assertQuantityPolicyDefaults(config: NovelExtractorConfig): void {
  assertConfigObject(config.quantityPolicyDefaults, "quantity policy defaults");
  const defaults = config.quantityPolicyDefaults as Record<string, unknown>;

  assertBoolean(defaults.allowZeroWhenNoEvidence, "quantity policy allow zero when no evidence");
  if (typeof defaults.defaultMinItemsWhenEvidenceExists !== "number") {
    throw new ConfigInvariantError(
      "quantity policy default minimum items when evidence exists must be a non-negative integer."
    );
  }
  assertNonNegativeInteger(
    defaults.defaultMinItemsWhenEvidenceExists,
    "quantity policy default minimum items when evidence exists"
  );
  assertAllowedValue(
    String(defaults.evidenceScope),
    ALLOWED_QUANTITY_EVIDENCE_SCOPES as Set<string>,
    "quantity policy evidence scope"
  );
}

function assertMenuItemsHaveLabels(items: MenuItemConfig[], label: string): void {
  for (const item of items) {
    assertNonEmpty(item.label, `${label} label for ${item.id}`);
    if (item.shortLabel !== undefined) {
      assertNonEmpty(item.shortLabel, `${label} short label for ${item.id}`);
    }
    if (item.imageSrc !== undefined) {
      assertNonEmpty(item.imageSrc, `${label} image src for ${item.id}`);
    }
  }
}

function assertJobSchedulerDefaults(config: NovelExtractorConfig): void {
  const defaults = config.jobSchedulerDefaults;
  assertConfigObject(defaults, "job scheduler defaults");
  assertPositiveInteger(defaults.maxConcurrentJobs, "job scheduler max concurrent jobs");
  assertPositiveInteger(defaults.maxAllowedConcurrentJobs, "job scheduler max allowed concurrent jobs");
  assertPositiveInteger(defaults.maxConcurrentJobsPerBook, "job scheduler per book concurrent jobs");
  assertNonEmpty(defaults.queuedByGlobalLimitText, "global limit queue text");
  assertNonEmpty(defaults.queuedByBookLimitText, "book limit queue text");

  if (defaults.maxConcurrentJobs > defaults.maxAllowedConcurrentJobs) {
    throw new ConfigInvariantError(
      "job scheduler max concurrent jobs must not exceed max allowed concurrent jobs."
    );
  }

  if (defaults.maxConcurrentJobsPerBook !== 1) {
    throw new ConfigInvariantError("job scheduler per book concurrent jobs must be 1.");
  }
}

function assertJobTimingDefaults(config: NovelExtractorConfig): void {
  const defaults = config.jobTimingDefaults;
  assertConfigObject(defaults, "job timing defaults");
  assertPositiveInteger(defaults.initialWindowEstimateMinMs, "initial window estimate minimum");
  assertPositiveInteger(defaults.initialWindowEstimateMaxMs, "initial window estimate maximum");

  if (defaults.initialWindowEstimateMinMs > defaults.initialWindowEstimateMaxMs) {
    throw new ConfigInvariantError(
      "initial window estimate minimum must not exceed initial window estimate maximum."
    );
  }
}

function assertJobFailureRetryDefaults(config: NovelExtractorConfig): void {
  const defaults = config.jobFailureRetryDefaults;
  assertConfigObject(defaults, "job failure retry defaults");

  if (typeof defaults.failureRetryIntervalMs !== "number") {
    throw new ConfigInvariantError("failure retry interval must be a positive integer.");
  }
  assertPositiveInteger(defaults.failureRetryIntervalMs, "failure retry interval");
}

function assertMiniMaxTokenPlanWaitDefaults(config: NovelExtractorConfig): void {
  const defaults = config.minimaxTokenPlanWaitDefaults;
  assertConfigObject(defaults, "MiniMax Token Plan wait defaults");
  assertBoolean(defaults.enabled, "MiniMax Token Plan wait enabled");
  assertNonEmptyStringArray(defaults.providerPresetIds, "MiniMax Token Plan provider preset ids");
  assertUnique(defaults.providerPresetIds, "MiniMax Token Plan provider preset ids");
  assertNonEmpty(defaults.quotaEndpointPath, "MiniMax Token Plan quota endpoint path");
  assertNonEmptyStringArray(
    defaults.exhaustedMessageFragments,
    "MiniMax Token Plan exhausted message fragments"
  );
  assertUnique(
    defaults.exhaustedMessageFragments,
    "MiniMax Token Plan exhausted message fragments"
  );
  assertNonEmptyStringArray(
    defaults.textQuotaModelNamePatterns,
    "MiniMax Token Plan text quota model name patterns"
  );
  assertUnique(
    defaults.textQuotaModelNamePatterns,
    "MiniMax Token Plan text quota model name patterns"
  );
  assertNonNegativeInteger(
    defaults.retrySafetyBufferMs,
    "MiniMax Token Plan retry safety buffer"
  );

  for (const pattern of defaults.textQuotaModelNamePatterns) {
    try {
      new RegExp(pattern, "iu");
    } catch {
      throw new ConfigInvariantError(
        `MiniMax Token Plan text quota model name pattern is invalid: ${pattern}`
      );
    }
  }
}

function assertLlmFailurePolicyDefaults(config: NovelExtractorConfig): void {
  const defaults = config.llmFailurePolicyDefaults;
  assertConfigObject(defaults, "llm failure policy defaults");

  if (typeof defaults.autoSwitchModelOnSensitiveInputByDefault !== "boolean") {
    throw new ConfigInvariantError(
      "sensitive-input model fallback default must be a boolean."
    );
  }

  assertNonEmptyStringArray(
    defaults.nonRetryableContextLimitFragments,
    "non-retryable context limit fragments"
  );
  assertUnique(
    defaults.nonRetryableContextLimitFragments,
    "non-retryable context limit fragments"
  );
  assertHttpStatusArray(
    defaults.sensitiveInputHttpStatuses,
    "sensitive input http statuses"
  );
  assertNonEmptyStringArray(
    defaults.sensitiveInputErrorCodes,
    "sensitive input error codes"
  );
  assertUnique(defaults.sensitiveInputErrorCodes, "sensitive input error codes");
  assertNonEmptyStringArray(
    defaults.sensitiveInputMessageFragments,
    "sensitive input message fragments"
  );
  assertUnique(
    defaults.sensitiveInputMessageFragments,
    "sensitive input message fragments"
  );
  assertHttpStatusArray(defaults.switchableHttpStatuses, "switchable http statuses");
  assertNonEmptyStringArray(
    defaults.switchableMessageFragments,
    "switchable message fragments"
  );
  assertUnique(defaults.switchableMessageFragments, "switchable message fragments");
  assertNonEmptyStringArray(
    defaults.switchableNetworkErrorFragments,
    "switchable network error fragments"
  );
  assertUnique(
    defaults.switchableNetworkErrorFragments,
    "switchable network error fragments"
  );

  if (typeof defaults.maxAutoFallbackRoundsPerWindow !== "number") {
    throw new ConfigInvariantError("max auto fallback rounds must be a positive integer.");
  }
  assertPositiveInteger(
    defaults.maxAutoFallbackRoundsPerWindow,
    "max auto fallback rounds"
  );
}

export function assertValidConfigInvariants(config: NovelExtractorConfig): void {
  assertProviderPresets(config);

  for (const template of config.builtInTemplates) {
    assertNonEmpty(template.name, "template name");
    assertNonEmpty(template.defaultOutputFileName, "template default output file name");
  }

  assertPositiveInteger(
    config.extractionParameterDefaults.singleRunChapterCount,
    "single run chapter count"
  );
  assertPositiveInteger(
    config.extractionParameterDefaults.extractionChapterCount,
    "extraction chapter count"
  );
  assertNonNegativeInteger(
    config.extractionParameterDefaults.overlapChapterCount,
    "overlap chapter count"
  );
  if (
    config.extractionParameterDefaults.extractionChapterCount <
    config.extractionParameterDefaults.singleRunChapterCount
  ) {
    throw new ConfigInvariantError(
      "extraction chapter count must be greater than or equal to single run chapter count."
    );
  }
  if (
    config.extractionParameterDefaults.overlapChapterCount >=
    config.extractionParameterDefaults.singleRunChapterCount
  ) {
    throw new ConfigInvariantError(
      "overlap chapter count must be less than single run chapter count."
    );
  }

  assertNonNegativeInteger(
    config.extractionRuleDefaults.routeFailurePolicy.maxRetries,
    "route failure max retries"
  );
  assertAllowedValue(
    config.extractionRuleDefaults.routeFailurePolicy.fallbackStrategy,
    ALLOWED_FALLBACK_STRATEGIES,
    "fallback strategy"
  );
  assertAllowedValue(
    config.extractionRuleDefaults.routeFailurePolicy.fallbackSource,
    ALLOWED_FALLBACK_SOURCES,
    "fallback source"
  );
  assertAllowedValue(
    config.extractionRuleDefaults.routeFailurePolicy.onFallbackNoMatch,
    ALLOWED_FALLBACK_NO_MATCH_ACTIONS,
    "fallback no match"
  );
  assertNonEmptyRules(
    config.extractionRuleDefaults.ruleSections.commonExtractionRules,
    "common extraction rules"
  );
  assertNonEmptyRules(config.extractionRuleDefaults.ruleSections.writeRules, "write rules");
  assertNonEmptyRules(
    config.extractionRuleDefaults.ruleSections.skipAlreadyExtractedRules,
    "skip already extracted rules"
  );
  assertAllowedValue(
    config.extractionRuleDefaults.templateGroupFallbackStrategy,
    ALLOWED_TEMPLATE_GROUP_FALLBACK_STRATEGIES,
    "template group fallback strategy"
  );
  const templateBatching = (config.extractionRuleDefaults as { templateBatching?: unknown })
    .templateBatching;
  assertConfigObject(templateBatching, "template batching defaults");
  assertPositiveInteger(
    templateBatching.maxTemplatesPerCall as number,
    "template batching max templates per call"
  );
  assertPositiveInteger(
    templateBatching.promptBudgetChars as number,
    "template batching prompt budget chars"
  );
  assertPositiveInteger(
    templateBatching.failureRetryIntervalMs as number,
    "template batching failure retry interval"
  );
  if (!Array.isArray(templateBatching.nonMergeableTemplateTags)) {
    throw new ConfigInvariantError("template batching non-mergeable template tags must be an array.");
  }
  const nonMergeableTemplateTags = templateBatching.nonMergeableTemplateTags;
  nonMergeableTemplateTags.forEach((tag, index) => {
    assertNonEmpty(tag, `template batching non-mergeable template tag ${index + 1}`);
  });
  assertUnique(nonMergeableTemplateTags, "template batching non-mergeable template tags");
  assertPositiveInteger(
    config.extractionRuleDefaults.maxFullTemplatesPerCall,
    "max full templates per call"
  );
  if (
    config.extractionRuleDefaults.maxFullTemplatesPerCall !==
    templateBatching.maxTemplatesPerCall
  ) {
    throw new ConfigInvariantError(
      "max full templates per call must match template batching max templates per call."
    );
  }
  assertRawWindowReportDefaults(config);
  assertStagedCardFlowDefaults(config);
  assertToolLoopDefaults(config);
  assertTemplatePromptProfileDefaults(config);
  assertBatchOutcomeDefaults(config);
  assertCoverageIndexDefaults(config);
  assertReportPathPolicyDefaults(config);
  assertRuleLayerDefaults(config);
  assertQuantityPolicyDefaults(config);
  assertJobSchedulerDefaults(config);
  assertJobTimingDefaults(config);
  assertJobFailureRetryDefaults(config);
  assertMiniMaxTokenPlanWaitDefaults(config);
  assertLlmFailurePolicyDefaults(config);

  assertUnique(
    [...config.menu.mainNavigation, ...config.menu.userMenu].map((item) => item.id),
    "menu item id"
  );
  assertUnique(
    config.menu.workbenchNavigation.topFunctionItems.map((item) => item.id),
    "top function item id"
  );
  assertUnique(
    config.menu.workbenchNavigation.railFunctionItems.map((item) => item.id),
    "rail function item id"
  );
  assertUnique(
    config.menu.workbenchNavigation.railUtilityItems.map((item) => item.id),
    "rail utility item id"
  );
  assertNonEmpty(config.menu.workbenchNavigation.topFunctionLabel, "top function label");
  assertMenuItemsHaveLabels(
    [
      ...config.menu.mainNavigation,
      ...config.menu.userMenu,
      ...config.menu.workbenchNavigation.topFunctionItems,
      config.menu.workbenchNavigation.railAssetItem,
      ...config.menu.workbenchNavigation.railFunctionItems,
      ...config.menu.workbenchNavigation.railUtilityItems,
      config.menu.workbenchNavigation.languageAction,
      config.menu.workbenchNavigation.userAction
    ],
    "menu item"
  );

  if (config.menu.workbenchNavigation.topFunctionItems.some((item) => item.id === "assets")) {
    throw new ConfigInvariantError("top function menu must not include assets.");
  }

  for (const action of REQUIRED_TASK_ACTIONS) {
    assertNonEmpty(config.taskActions[action].label, `task action label for ${action}`);
  }

  for (const [status, entry] of Object.entries(config.taskStatus)) {
    for (const action of entry.allowedActions as string[]) {
      if (!ALLOWED_TASK_ACTIONS.has(action as TaskAction)) {
        throw new ConfigInvariantError(`task action for status ${status} is not allowed: ${action}.`);
      }
    }
  }
}
