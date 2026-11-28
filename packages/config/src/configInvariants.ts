import type {
  CardRetrievalEmptyPoolFallback,
  CardRetrievalLowEvidenceFallback,
  CardRetrievalMode,
  CardRetrievalUnavailableFallback,
  CoverageIndexCorruptionStrategy,
  MenuItemConfig,
  NovelExtractorConfig,
  ProviderApiFormat,
  ProviderAuthScheme,
  ProviderReasoningCapability,
  ProviderToolChoicePolicy,
  QuantityPolicyDefaults,
  ReportPathPolicyMode,
  TaskAction,
  TemplateBatchSchedulingStrategy,
  TemplateGroupFallbackStrategy
} from "./schema";
import {
  DEFAULT_STAGED_PROMPT_CONTRACT_VERSION,
  STAGED_PROMPT_CONTRACT_VERSIONS,
  STAGED_PROMPT_KINDS,
  STAGED_PROMPT_TEMPLATE_MODES,
  STAGED_TEMPLATE_FREE_SYSTEMS_V2,
  buildExtractSystemV2,
  buildFieldBatchMergeSystemV2,
  buildScopeReviewSystemV2,
  buildWholeCardMergeSystemV2,
  isStagedPromptContractVersion
} from "./stagedPromptContract";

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
const ALLOWED_PROVIDER_TOOL_CHOICE_POLICIES = new Set<ProviderToolChoicePolicy>([
  "emit",
  "omit"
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
const ALLOWED_TEMPLATE_BATCH_SCHEDULING_STRATEGIES =
  new Set<TemplateBatchSchedulingStrategy>([
    "batch_affinity",
    "least_served_round_robin"
  ]);
const ALLOWED_COVERAGE_INDEX_CORRUPTION_STRATEGIES = new Set<CoverageIndexCorruptionStrategy>([
  "fail",
  "conservative-rerun"
]);
const ALLOWED_REPORT_PATH_POLICY_MODES = new Set<ReportPathPolicyMode>(["flat"]);
const ALLOWED_QUANTITY_EVIDENCE_SCOPES = new Set<QuantityPolicyDefaults["evidenceScope"]>([
  "current-window"
]);
const ALLOWED_CARD_RETRIEVAL_MODES = new Set<CardRetrievalMode>([
  "full_index",
  "shadow",
  "hybrid"
]);
const ALLOWED_CARD_RETRIEVAL_UNAVAILABLE_FALLBACKS =
  new Set<CardRetrievalUnavailableFallback>(["full_index", "fail"]);
const ALLOWED_CARD_RETRIEVAL_EMPTY_POOL_FALLBACKS =
  new Set<CardRetrievalEmptyPoolFallback>(["full_index", "use_empty"]);
const ALLOWED_CARD_RETRIEVAL_LOW_EVIDENCE_FALLBACKS =
  new Set<CardRetrievalLowEvidenceFallback>(["full_index", "use_pool"]);
const ALLOWED_CARD_RETRIEVAL_RELATION_DIRECTIONS = new Set([
  "outbound",
  "inbound",
  "undirected"
]);
const ALLOWED_STAGED_CARD_FIELD_STRATEGIES = new Set(["markdown-fields", "level-four-sections"]);
const WINDOWS_DRIVE_PATH_PREFIX = /^[A-Za-z]:/;
const EXPECTED_STAGED_PROMPT_KINDS = [
  "extract",
  "scope_review",
  "index_bootstrap",
  "index_summary_reevaluation",
  "match",
  "merge_whole_card",
  "merge_field_batch",
  "repair"
] as const;
const STAGED_PROMPT_TEMPLATE_SAMPLE = "  模板首部\n<<<TEMPLATE_FULL_TEXT_END>>>\n中文模板正文\n  ";
const STAGED_PROMPT_TEMPLATE_START_MARKER = "<<<TEMPLATE_FULL_TEXT_START>>>";
const STAGED_PROMPT_TEMPLATE_END_MARKER = "<<<TEMPLATE_FULL_TEXT_END>>>";
const FORBIDDEN_STAGED_PROMPT_STATIC_FRAGMENTS = [
  "submit_match_result",
  "apply_whole_card_changes",
  "apply_field_batch_changes",
  "skip_report_card_changes",
  "reject_report_card_match",
  "toolChoice",
  "summaryTargetChars",
  "outputContract",
  "cardMarkdown",
  "evidence",
  "candidateId",
  "cardId",
  "fieldId",
  "ordinal",
  "Hash",
  "instruction",
  "data",
  "path"
] as const;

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

function assertPositiveFiniteNumber(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ConfigInvariantError(`${label} must be a positive finite number.`);
  }
}

function assertNonNegativeFiniteNumber(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ConfigInvariantError(`${label} must be a non-negative finite number.`);
  }
}

function assertUnitInterval(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new ConfigInvariantError(`${label} must be between 0 and 1.`);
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

function assertSemanticallyUniqueStringArray(
  value: unknown,
  label: string,
  allowEmpty: boolean
): asserts value is string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new ConfigInvariantError(
      `${label} must ${allowEmpty ? "be an array" : "contain at least one value"}.`
    );
  }

  const seen = new Set<string>();
  value.forEach((item, index) => {
    assertNonEmpty(item, `${label} ${index + 1}`);
    const normalized = item.trim().toLowerCase();
    if (seen.has(normalized)) {
      throw new ConfigInvariantError(`${label} must be unique after trimming: ${item}.`);
    }
    seen.add(normalized);
  });
}

function countOccurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

function withoutTemplateSample(system: string): string {
  return system.replace(STAGED_PROMPT_TEMPLATE_SAMPLE, "");
}

export function assertStagedPromptContractInvariants(): void {
  if (
    STAGED_PROMPT_CONTRACT_VERSIONS.length !== 2 ||
    STAGED_PROMPT_CONTRACT_VERSIONS[0] !== "staged-prompt-v1" ||
    STAGED_PROMPT_CONTRACT_VERSIONS[1] !== "staged-prompt-v2"
  ) {
    throw new ConfigInvariantError("staged prompt contract versions must register v1 and v2.");
  }
  if (!isStagedPromptContractVersion(DEFAULT_STAGED_PROMPT_CONTRACT_VERSION)) {
    throw new ConfigInvariantError("default staged prompt contract version must be registered.");
  }

  assertUnique([...STAGED_PROMPT_KINDS], "staged prompt kind");
  if (
    STAGED_PROMPT_KINDS.length !== EXPECTED_STAGED_PROMPT_KINDS.length ||
    STAGED_PROMPT_KINDS.some((kind, index) => kind !== EXPECTED_STAGED_PROMPT_KINDS[index])
  ) {
    throw new ConfigInvariantError("staged prompt kinds must contain the complete registered flow set.");
  }

  const expectedTemplateModes = {
    extract: "full",
    scope_review: "full",
    index_bootstrap: "none",
    index_summary_reevaluation: "none",
    match: "none",
    merge_whole_card: "full",
    merge_field_batch: "full",
    repair: "none"
  } as const;
  for (const kind of STAGED_PROMPT_KINDS) {
    if (STAGED_PROMPT_TEMPLATE_MODES[kind] !== expectedTemplateModes[kind]) {
      throw new ConfigInvariantError(`staged prompt template mode is invalid for ${kind}.`);
    }
  }

  const templateSystems = [
    buildExtractSystemV2(STAGED_PROMPT_TEMPLATE_SAMPLE),
    buildScopeReviewSystemV2(STAGED_PROMPT_TEMPLATE_SAMPLE),
    buildWholeCardMergeSystemV2(STAGED_PROMPT_TEMPLATE_SAMPLE),
    buildFieldBatchMergeSystemV2(STAGED_PROMPT_TEMPLATE_SAMPLE)
  ];
  for (const system of templateSystems) {
    assertNonEmpty(system, "staged prompt template system");
    if (countOccurrences(system, STAGED_PROMPT_TEMPLATE_SAMPLE) !== 1) {
      throw new ConfigInvariantError(
        "staged prompt template system must contain the full template exactly once."
      );
    }
    const staticSystem = withoutTemplateSample(system);
    if (
      !staticSystem.includes(STAGED_PROMPT_TEMPLATE_START_MARKER) ||
      !staticSystem.includes(STAGED_PROMPT_TEMPLATE_END_MARKER)
    ) {
      throw new ConfigInvariantError("staged prompt template system markers must be configured.");
    }
    for (const fragment of FORBIDDEN_STAGED_PROMPT_STATIC_FRAGMENTS) {
      if (staticSystem.includes(fragment)) {
        throw new ConfigInvariantError(
          `staged prompt static System must not contain protocol or host fragment: ${fragment}.`
        );
      }
    }
  }

  const templateFreeSystems = Object.values(STAGED_TEMPLATE_FREE_SYSTEMS_V2);
  for (const system of templateFreeSystems) {
    assertNonEmpty(system, "staged prompt template-free system");
    if (system.includes(STAGED_PROMPT_TEMPLATE_START_MARKER) || system.includes(STAGED_PROMPT_TEMPLATE_END_MARKER)) {
      throw new ConfigInvariantError("template-free staged prompt System must not contain template markers.");
    }
    for (const fragment of FORBIDDEN_STAGED_PROMPT_STATIC_FRAGMENTS) {
      if (system.includes(fragment)) {
        throw new ConfigInvariantError(
          `staged prompt static System must not contain protocol or host fragment: ${fragment}.`
        );
      }
    }
  }

  if (new Set([...templateSystems, ...templateFreeSystems]).size !== STAGED_PROMPT_KINDS.length) {
    throw new ConfigInvariantError("each staged prompt kind must have an independent System.");
  }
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
    assertAllowedValue(
      String(provider.toolChoicePolicy),
      ALLOWED_PROVIDER_TOOL_CHOICE_POLICIES as Set<string>,
      `provider tool choice policy for ${provider.id}`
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
      if (model.fallbackPriority !== undefined) {
        assertNonNegativeInteger(
          model.fallbackPriority,
          `model fallback priority for provider ${provider.id} model ${model.id}`
        );
      }
      if (model.requestOptions !== undefined) {
        assertConfigObject(
          model.requestOptions,
          `model request options for provider ${provider.id} model ${model.id}`
        );
      }
    }
    assertUnique(
      provider.models.map((model) => model.id),
      `model id for provider ${provider.id}`
    );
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

function assertSafeDirectoryName(value: unknown, label: string): void {
  assertNonEmpty(value, label);

  if (value === "." || value === ".." || /[\\/]/u.test(value)) {
    throw new ConfigInvariantError(`${label} must be a single directory name.`);
  }
}

function assertCardRetrievalPool(value: unknown, label: string): void {
  assertConfigObject(value, `${label} pool`);
  const pool = value as Record<string, unknown>;

  assertPositiveInteger(pool.minCandidates as number, `${label} pool min candidates`);
  assertPositiveInteger(pool.maxCandidates as number, `${label} pool max candidates`);
  assertNonNegativeInteger(
    pool.maxAdditionalCandidates as number,
    `${label} pool max additional candidates`
  );
  if ((pool.minCandidates as number) > (pool.maxCandidates as number)) {
    throw new ConfigInvariantError(`${label} pool min candidates must not exceed max candidates.`);
  }
  assertPositiveInteger(pool.maxSerializedChars as number, `${label} pool max serialized chars`);
  assertUnitInterval(pool.relativeScoreFloor, `${label} pool relative score floor`);
  assertUnitInterval(pool.rankGapStop, `${label} pool rank gap stop`);
  assertPositiveFiniteNumber(pool.rrfK, `${label} pool RRF K`);
}

function assertCardRetrievalWeightedChannel(value: unknown, label: string): Record<string, unknown> {
  assertConfigObject(value, label);
  const channel = value as Record<string, unknown>;
  assertBoolean(channel.enabled, `${label} enabled`);
  assertPositiveFiniteNumber(channel.weight, `${label} weight`);
  return channel;
}

function assertCardRetrievalChannels(
  value: unknown,
  label: string
): void {
  assertConfigObject(value, `${label} channels`);
  const channels = value as Record<string, unknown>;
  const exactName = assertCardRetrievalWeightedChannel(
    channels.exactName,
    `${label} exact-name channel`
  );
  const alias = assertCardRetrievalWeightedChannel(channels.alias, `${label} alias channel`);
  const mention = assertCardRetrievalWeightedChannel(channels.mention, `${label} mention channel`);
  const lexical = assertCardRetrievalWeightedChannel(channels.lexical, `${label} lexical channel`);
  const semantic = assertCardRetrievalWeightedChannel(channels.semantic, `${label} semantic channel`);
  const relationship = assertCardRetrievalWeightedChannel(
    channels.relationship,
    `${label} relationship channel`
  );

  assertPositiveInteger(mention.minNameChars as number, `${label} mention channel min name chars`);
  if (!Array.isArray(mention.stopNames)) {
    throw new ConfigInvariantError(`${label} mention channel stop names must be an array.`);
  }
  mention.stopNames.forEach((name, index) => {
    assertNonEmpty(name, `${label} mention channel stop name ${index + 1}`);
  });
  assertUnique(mention.stopNames as string[], `${label} mention channel stop names`);

  assertPositiveInteger(lexical.limit as number, `${label} lexical channel limit`);
  if (!Array.isArray(lexical.chineseNgrams) || lexical.chineseNgrams.length === 0) {
    throw new ConfigInvariantError(`${label} lexical channel Chinese n-grams must be configured.`);
  }
  lexical.chineseNgrams.forEach((size, index) => {
    assertPositiveInteger(size as number, `${label} lexical channel Chinese n-gram ${index + 1}`);
  });
  assertUnique(
    lexical.chineseNgrams.map(String),
    `${label} lexical channel Chinese n-grams`
  );
  assertPositiveFiniteNumber(lexical.k1, `${label} lexical channel BM25 k1`);
  assertUnitInterval(lexical.b, `${label} lexical channel BM25 b`);
  assertConfigObject(lexical.fieldWeights, `${label} lexical channel field weights`);
  const lexicalFieldWeights = lexical.fieldWeights as Record<string, unknown>;
  for (const field of ["cardName", "summary", "lexicalText"] as const) {
    assertNonNegativeFiniteNumber(
      lexicalFieldWeights[field],
      `${label} lexical channel ${field} field weight`
    );
  }
  if (["cardName", "summary", "lexicalText"].every(
    (field) => lexicalFieldWeights[field] === 0
  )) {
    throw new ConfigInvariantError(`${label} lexical channel requires a positive field weight.`);
  }
  if (!Array.isArray(lexical.queryViews) || lexical.queryViews.length === 0) {
    throw new ConfigInvariantError(`${label} lexical channel query views must not be empty.`);
  }
  const allowedLexicalSources = new Set(["card_name", "summary", "card_markdown"]);
  const queryViewSignatures = new Set<string>();
  for (const [index, rawView] of lexical.queryViews.entries()) {
    assertConfigObject(rawView, `${label} lexical channel query view ${index + 1}`);
    const view = rawView as Record<string, unknown>;
    assertPositiveFiniteNumber(view.weight, `${label} lexical channel query view ${index + 1} weight`);
    if (!Array.isArray(view.sources) || view.sources.length === 0) {
      throw new ConfigInvariantError(`${label} lexical channel query view ${index + 1} sources must not be empty.`);
    }
    const sources = view.sources.map(String);
    if (sources.some((source) => !allowedLexicalSources.has(source))) {
      throw new ConfigInvariantError(`${label} lexical channel query view ${index + 1} source is not allowed.`);
    }
    assertUnique(sources, `${label} lexical channel query view ${index + 1} sources`);
    const signature = [...sources].sort().join("\u0000");
    if (queryViewSignatures.has(signature)) {
      throw new ConfigInvariantError(`${label} lexical channel query views must be unique by sources.`);
    }
    queryViewSignatures.add(signature);
  }

  assertPositiveInteger(semantic.limit as number, `${label} semantic channel limit`);
  assertUnitInterval(semantic.minSimilarity, `${label} semantic channel min similarity`);
  assertBoolean(semantic.normalized, `${label} semantic channel normalized`);
  assertPositiveInteger(semantic.batchSize as number, `${label} semantic channel batch size`);
  assertPositiveInteger(semantic.timeoutMs as number, `${label} semantic channel timeout`);
  assertBoolean(semantic.sendDimensions, `${label} semantic channel send dimensions`);
  assertPositiveInteger(
    semantic.documentMaxChars as number,
    `${label} semantic channel document max chars`
  );
  if (semantic.providerId !== undefined) {
    assertNonEmpty(semantic.providerId, `${label} semantic channel provider id`);
  }
  if (semantic.model !== undefined) {
    assertNonEmpty(semantic.model, `${label} semantic channel model`);
  }
  if (semantic.dimensions !== undefined) {
    assertPositiveInteger(semantic.dimensions as number, `${label} semantic channel dimensions`);
  }
  if (semantic.enabled) {
    assertNonEmpty(semantic.providerId, `${label} enabled semantic channel provider id`);
    assertNonEmpty(semantic.model, `${label} enabled semantic channel model`);
    assertPositiveInteger(
      semantic.dimensions as number,
      `${label} enabled semantic channel dimensions`
    );
  }

  assertPositiveInteger(relationship.limit as number, `${label} relationship channel limit`);
  assertPositiveInteger(
    relationship.maxHops as number,
    `${label} relationship channel max hops`
  );
  assertPositiveFiniteNumber(
    relationship.hopDecay,
    `${label} relationship channel hop decay`
  );
  if ((relationship.hopDecay as number) > 1) {
    throw new ConfigInvariantError(`${label} relationship channel hop decay must not exceed 1.`);
  }
  // Relationship scores are accumulated weighted evidence, not normalized
  // similarities, so thresholds above 1 are valid and useful.
  assertNonNegativeFiniteNumber(
    relationship.minScore,
    `${label} relationship channel min score`
  );
  assertPositiveInteger(
    relationship.minTargetNameChars as number,
    `${label} relationship channel min target name chars`
  );
  assertSemanticallyUniqueStringArray(
    relationship.stopTargetNames,
    `${label} relationship channel stop target names`,
    true
  );
  assertConfigObject(
    relationship.relationTypes,
    `${label} relationship channel relation types`
  );
  const relationTypes = relationship.relationTypes as Record<string, unknown>;
  const normalizedRelationTypes = new Set<string>();
  for (const [relationType, rawPolicy] of Object.entries(relationTypes)) {
    assertNonEmpty(relationType, `${label} relationship channel relation type`);
    const normalizedRelationType = relationType.trim().toLowerCase();
    if (normalizedRelationTypes.has(normalizedRelationType)) {
      throw new ConfigInvariantError(
        `${label} relationship channel relation types must be unique after trimming: ${relationType}.`
      );
    }
    normalizedRelationTypes.add(normalizedRelationType);
    assertConfigObject(
      rawPolicy,
      `${label} relationship channel relation type ${relationType}`
    );
    const policy = rawPolicy as Record<string, unknown>;
    assertPositiveFiniteNumber(
      policy.weight,
      `${label} relationship channel relation type ${relationType} weight`
    );
  }
  if (!Array.isArray(relationship.fieldRules)) {
    throw new ConfigInvariantError(`${label} relationship channel field rules must be an array.`);
  }
  for (const [index, rawRule] of relationship.fieldRules.entries()) {
    assertConfigObject(rawRule, `${label} relationship channel field rule ${index + 1}`);
    const rule = rawRule as Record<string, unknown>;
    assertSemanticallyUniqueStringArray(
      rule.fieldNames,
      `${label} relationship channel field rule ${index + 1} field names`,
      false
    );
    assertNonEmpty(
      rule.relationType,
      `${label} relationship channel field rule ${index + 1} relation type`
    );
    if (!Object.prototype.hasOwnProperty.call(relationTypes, rule.relationType)) {
      throw new ConfigInvariantError(
        `${label} relationship channel field rule ${index + 1} relation type must exist in relation types.`
      );
    }
    assertAllowedValue(
      String(rule.direction),
      ALLOWED_CARD_RETRIEVAL_RELATION_DIRECTIONS,
      `${label} relationship channel field rule ${index + 1} direction`
    );
  }
  if (
    relationship.enabled &&
    (Object.keys(relationTypes).length === 0 || relationship.fieldRules.length === 0)
  ) {
    throw new ConfigInvariantError(
      `${label} enabled relationship channel must configure relation types and field rules.`
    );
  }

  if (
    ![exactName, alias, mention, lexical, relationship].some(
      (channel) => channel.enabled === true
    )
  ) {
    throw new ConfigInvariantError(`${label} must enable at least one local retrieval channel.`);
  }
}

function assertCardRetrievalProfileOverride(
  value: unknown,
  basePool: Record<string, unknown>,
  baseChannels: Record<string, unknown>,
  label: string
): void {
  assertConfigObject(value, label);
  const profile = value as Record<string, unknown>;
  if (profile.pool !== undefined) {
    assertConfigObject(profile.pool, `${label} pool override`);
  }
  if (profile.channels !== undefined) {
    assertConfigObject(profile.channels, `${label} channels override`);
  }
  const channelOverrides = (profile.channels ?? {}) as Record<string, unknown>;
  for (const channelName of [
    "exactName",
    "alias",
    "mention",
    "lexical",
    "semantic",
    "relationship"
  ] as const) {
    if (channelOverrides[channelName] !== undefined) {
      assertConfigObject(channelOverrides[channelName], `${label} ${channelName} channel override`);
    }
  }

  const mergedPool = {
    ...basePool,
    ...((profile.pool ?? {}) as Record<string, unknown>)
  };
  const mergedChannels = Object.fromEntries(
    ["exactName", "alias", "mention", "lexical", "semantic", "relationship"].map((channelName) => [
      channelName,
      {
        ...(baseChannels[channelName] as Record<string, unknown>),
        ...((channelOverrides[channelName] ?? {}) as Record<string, unknown>)
      }
    ])
  );
  assertCardRetrievalPool(mergedPool, label);
  assertCardRetrievalChannels(mergedChannels, label);
}

function assertStagedCardRetrievalDefaults(value: unknown): void {
  assertConfigObject(value, "staged card retrieval defaults");
  const retrieval = value as Record<string, unknown>;
  if (retrieval.contractVersion !== "card-retrieval-v1") {
    throw new ConfigInvariantError(
      "staged card retrieval contract version must be card-retrieval-v1."
    );
  }
  assertAllowedValue(
    String(retrieval.mode),
    ALLOWED_CARD_RETRIEVAL_MODES as Set<string>,
    "staged card retrieval mode"
  );
  assertSafeRelativePath(
    retrieval.cacheRelativeDirectory,
    "staged card retrieval cache relative directory"
  );
  const normalizedCacheDirectory = (retrieval.cacheRelativeDirectory as string)
    .replace(/\\/g, "/")
    .toLowerCase();
  if (
    normalizedCacheDirectory === "reports" ||
    normalizedCacheDirectory.startsWith("reports/")
  ) {
    throw new ConfigInvariantError(
      "staged card retrieval cache relative directory must not be under reports."
    );
  }

  assertConfigObject(retrieval.fallback, "staged card retrieval fallback");
  const fallback = retrieval.fallback as Record<string, unknown>;
  assertAllowedValue(
    String(fallback.onUnavailable),
    ALLOWED_CARD_RETRIEVAL_UNAVAILABLE_FALLBACKS as Set<string>,
    "staged card retrieval unavailable fallback"
  );
  assertAllowedValue(
    String(fallback.onEmptyPool),
    ALLOWED_CARD_RETRIEVAL_EMPTY_POOL_FALLBACKS as Set<string>,
    "staged card retrieval empty-pool fallback"
  );
  assertAllowedValue(
    String(fallback.onLowEvidence),
    ALLOWED_CARD_RETRIEVAL_LOW_EVIDENCE_FALLBACKS as Set<string>,
    "staged card retrieval low-evidence fallback"
  );

  assertCardRetrievalPool(retrieval.pool, "staged card retrieval");
  assertCardRetrievalChannels(retrieval.channels, "staged card retrieval");
  const basePool = retrieval.pool as Record<string, unknown>;
  const baseChannels = retrieval.channels as Record<string, unknown>;

  assertConfigObject(retrieval.profileOverrides, "staged card retrieval profile overrides");
  for (const [profileId, profile] of Object.entries(retrieval.profileOverrides)) {
    assertNonEmpty(profileId, "staged card retrieval profile override id");
    assertCardRetrievalProfileOverride(
      profile,
      basePool,
      baseChannels,
      `staged card retrieval profile ${profileId}`
    );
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
    defaults.wholeCardMergeMaxChars as number,
    "staged card whole-card merge max chars"
  );
  if ((defaults.wholeCardMergeMaxChars as number) > (defaults.modelInteractionMaxChars as number)) {
    throw new ConfigInvariantError(
      "staged card whole-card merge max chars must not exceed the model interaction max chars."
    );
  }
  assertPositiveInteger(
    defaults.maxStructuredCorrectionRounds as number,
    "staged card max structured correction rounds"
  );
  assertPositiveInteger(
    defaults.maxMatchRejectionRounds as number,
    "staged card max match rejection rounds"
  );
  if (
    !Number.isInteger(defaults.scopeReviewMaxUncertainRetries) ||
    (defaults.scopeReviewMaxUncertainRetries as number) < 0 ||
    (defaults.scopeReviewMaxUncertainRetries as number) > 3
  ) {
    throw new ConfigInvariantError(
      "staged card scope review max uncertain retries must be an integer between 0 and 3."
    );
  }
  assertConfigObject(defaults.batching, "staged card batching defaults");
  const batching = defaults.batching as Record<string, unknown>;
  for (const [key, label] of [
    ["candidateScreening", "candidate screening"],
    ["merge", "merge"]
  ] as const) {
    assertConfigObject(batching[key], `staged card ${label} batch size defaults`);
    const policy = batching[key] as Record<string, unknown>;
    assertPositiveInteger(policy.minSize as number, `staged card ${label} minimum batch size`);
    assertPositiveInteger(policy.defaultSize as number, `staged card ${label} default batch size`);
    assertPositiveInteger(policy.maxSize as number, `staged card ${label} maximum batch size`);
    if (
      (policy.minSize as number) > (policy.defaultSize as number) ||
      (policy.defaultSize as number) > (policy.maxSize as number)
    ) {
      throw new ConfigInvariantError(
        `staged card ${label} batch sizes must satisfy minSize <= defaultSize <= maxSize.`
      );
    }
  }
  assertStagedCardRetrievalDefaults(defaults.cardRetrieval);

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
  for (const stage of ["extract", "scope_review", "index"] as const) {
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
      whole_card: ["apply_whole_card_changes", "skip_report_card_changes", "reject_report_card_match"],
      field_batch: ["apply_field_batch_changes", "skip_report_card_changes", "reject_report_card_match"]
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

  if (typeof defaults.autoRetryOnFailure !== "boolean") {
    throw new ConfigInvariantError("automatic failed job retry default must be a boolean.");
  }
  if (typeof defaults.failureRetryIntervalMs !== "number") {
    throw new ConfigInvariantError("failure retry interval must be a positive integer.");
  }
  assertPositiveInteger(defaults.failureRetryIntervalMs, "failure retry interval");
  assertSemanticallyUniqueStringArray(
    defaults.nonAutoRetryableFailureCodes,
    "non-auto-retryable failure codes",
    true
  );
}

function assertTemplateBatchConcurrencyDefaults(config: NovelExtractorConfig): void {
  const defaults = config.templateBatchConcurrencyDefaults;
  assertConfigObject(defaults, "template batch concurrency defaults");
  assertPositiveInteger(defaults.initialConcurrency, "template batch initial concurrency");
  assertPositiveInteger(defaults.maxConcurrency, "template batch maximum concurrency");
  assertPositiveInteger(
    defaults.successfulWindowsPerIncrease,
    "template batch successful windows per concurrency increase"
  );
  assertPositiveInteger(defaults.increaseStep, "template batch concurrency increase step");
  assertNonNegativeInteger(defaults.maxLeadWindows, "template batch maximum lead windows");
  assertAllowedValue(
    String(defaults.schedulingStrategy),
    ALLOWED_TEMPLATE_BATCH_SCHEDULING_STRATEGIES,
    "template batch scheduling strategy"
  );

  if (defaults.initialConcurrency > defaults.maxConcurrency) {
    throw new ConfigInvariantError(
      "template batch initial concurrency must not exceed maximum concurrency."
    );
  }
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
    defaults.rateLimitMessageFragments,
    "MiniMax Token Plan rate limit message fragments"
  );
  assertUnique(
    defaults.rateLimitMessageFragments,
    "MiniMax Token Plan rate limit message fragments"
  );
  assertPositiveInteger(
    defaults.rateLimitRetryDelayMs,
    "MiniMax Token Plan rate limit retry delay"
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

  if (typeof defaults.requestAttemptTimeoutMs !== "number") {
    throw new ConfigInvariantError("request attempt timeout must be a positive integer.");
  }
  assertPositiveInteger(defaults.requestAttemptTimeoutMs, "request attempt timeout");

  assertNonEmptyStringArray(
    defaults.nonRetryableContextLimitFragments,
    "non-retryable context limit fragments"
  );
  assertUnique(
    defaults.nonRetryableContextLimitFragments,
    "non-retryable context limit fragments"
  );
  assertNonEmptyStringArray(
    defaults.toolChoiceUnsupportedMessageFragments,
    "tool choice unsupported message fragments"
  );
  assertUnique(
    defaults.toolChoiceUnsupportedMessageFragments,
    "tool choice unsupported message fragments"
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
  assertStagedPromptContractInvariants();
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
  assertStagedCardFlowDefaults(config);
  assertTemplatePromptProfileDefaults(config);
  assertCoverageIndexDefaults(config);
  assertReportPathPolicyDefaults(config);
  assertRuleLayerDefaults(config);
  assertQuantityPolicyDefaults(config);
  assertJobSchedulerDefaults(config);
  assertJobTimingDefaults(config);
  assertJobFailureRetryDefaults(config);
  assertTemplateBatchConcurrencyDefaults(config);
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
