import { assertValidConfigInvariants } from "./configInvariants";

export type ProviderKind = "openai-compatible";

export type ProviderApiFormat =
  | "openai_chat"
  | "openai_responses"
  | "anthropic_messages"
  | "gemini_generate_content"
  | "bedrock_converse";

export type ProviderAuthScheme =
  | "bearer"
  | "anthropic-api-key"
  | "google-api-key"
  | "aws-sigv4";

export type ProviderToolChoicePolicy = "emit" | "omit";

export interface ProviderReasoningCapability {
  supportsThinking: boolean;
  supportsEffort: boolean;
  thinkingParam: "thinking";
  effortParam: "reasoning_effort" | "none";
  effortValueMode?: "deepseek";
  outputFormat: "reasoning_content";
}

export type ProviderPresetId =
  | "deepseek"
  | "zhipu-glm"
  | "zhipu-glm-en"
  | "qwen-bailian"
  | "kimi"
  | "kimi-for-coding"
  | "minimax"
  | "minimax-en"
  | "xiaomi-mimo"
  | "xiaomi-mimo-token-plan"
  | "custom-openai-compatible";

export interface ModelOption {
  id: string;
  displayName: string;
  /** Higher values are tried first after the active model fails. */
  fallbackPriority?: number;
  contextWindow?: number;
  supportsTools: boolean;
  supportsReasoning: boolean;
  supportsParallelToolCalls?: boolean;
  inputModalities?: Array<"text" | "image">;
  baseInstructions?: string;
  /** Provider-specific request fields merged below protocol-owned fields. */
  requestOptions?: Record<string, unknown>;
  usageMapping: "openai-compatible";
}

export interface ProviderPreset {
  id: ProviderPresetId;
  displayName: string;
  kind: ProviderKind;
  baseUrl?: string;
  websiteUrl?: string;
  apiKeyUrl?: string;
  modelsUrl?: string;
  endpointCandidates?: string[];
  apiFormat: ProviderApiFormat;
  toolChoicePolicy: ProviderToolChoicePolicy;
  reasoning?: ProviderReasoningCapability;
  icon?: string;
  iconColor?: string;
  authScheme: ProviderAuthScheme;
  models: ModelOption[];
  defaultModelPolicy: "first-enabled" | "user-required";
  allowsUserModels: boolean;
}

export type TemplateId = "pill-analysis";

export interface BuiltInTemplate {
  id: TemplateId;
  name: string;
  description: string;
  defaultOutputFileName: string;
}

export interface ExtractionParameterDefaults {
  singleRunChapterCount: number;
  extractionChapterCount: number;
  overlapChapterCount: number;
}

export interface RouteFailurePolicyConfig {
  maxRetries: number;
  fallbackStrategy: "none" | "semanticRuleFilter" | "matchAll";
  fallbackSource: "runtimePolicySnapshot" | "rulesSnapshot";
  onFallbackNoMatch: "no-update" | "blocked_for_user";
}

export interface ExtractionRuleSectionDefaults {
  commonExtractionRules: string[];
  writeRules: string[];
  skipAlreadyExtractedRules: string[];
}

export type TemplateGroupFallbackStrategy = "one-template-per-group" | "by-output-file";

export interface TemplateBatchingDefaults {
  maxTemplatesPerCall: number;
  promptBudgetChars: number;
  nonMergeableTemplateTags: string[];
  failureRetryIntervalMs: number;
}

export interface ExtractionRuleDefaults {
  routeFailurePolicy: RouteFailurePolicyConfig;
  ruleSections: ExtractionRuleSectionDefaults;
  templateGroupFallbackStrategy: TemplateGroupFallbackStrategy;
  templateBatching: TemplateBatchingDefaults;
  maxFullTemplatesPerCall: number;
}

export const STAGED_CARD_FLOW_VERSION = "staged-card-v1" as const;

export type ExtractionFlowVersion = typeof STAGED_CARD_FLOW_VERSION;

export type StagedCardFieldStrategy = "markdown-fields" | "level-four-sections";

export interface StagedCardBoundaryProfile {
  cardHeadingLevel: 3;
  fieldStrategy: StagedCardFieldStrategy;
}

export type StagedSensitiveInputScope =
  | "raw_window"
  | "candidate_artifact"
  | "unscoped_artifact";

export type StagedSensitiveInputDisposition =
  | "recover_window"
  | "skip_candidate"
  | "block";

export interface StagedSensitiveInputScopePolicy<
  Disposition extends StagedSensitiveInputDisposition = StagedSensitiveInputDisposition
> {
  disposition: Disposition;
  maxAttempts: number;
}

export interface StagedSensitiveInputPolicy {
  scopes: {
    raw_window: StagedSensitiveInputScopePolicy<"recover_window" | "block">;
    candidate_artifact: StagedSensitiveInputScopePolicy<"skip_candidate" | "block">;
    unscoped_artifact: StagedSensitiveInputScopePolicy<"block">;
  };
}

export const CARD_RETRIEVAL_CONTRACT_VERSION = "card-retrieval-v1" as const;

export type CardRetrievalMode = "full_index" | "shadow" | "hybrid";
export type CardRetrievalUnavailableFallback = "full_index" | "fail";
export type CardRetrievalEmptyPoolFallback = "full_index" | "use_empty";
export type CardRetrievalLowEvidenceFallback = "full_index" | "use_pool";

export interface CardRetrievalFallbackDefaults {
  onUnavailable: CardRetrievalUnavailableFallback;
  onEmptyPool: CardRetrievalEmptyPoolFallback;
  onLowEvidence: CardRetrievalLowEvidenceFallback;
}

export interface CardRetrievalPoolDefaults {
  minCandidates: number;
  maxCandidates: number;
  /** Maximum auxiliary candidates, also bounded by the total maxCandidates soft cap. */
  maxAdditionalCandidates: number;
  maxSerializedChars: number;
  relativeScoreFloor: number;
  rankGapStop: number;
  rrfK: number;
}

export interface CardRetrievalWeightedChannelDefaults {
  enabled: boolean;
  weight: number;
}

export interface CardRetrievalMentionChannelDefaults extends CardRetrievalWeightedChannelDefaults {
  minNameChars: number;
  stopNames: string[];
}

export interface CardRetrievalLexicalChannelDefaults extends CardRetrievalWeightedChannelDefaults {
  limit: number;
  chineseNgrams: number[];
  k1: number;
  b: number;
  fieldWeights: {
    cardName: number;
    summary: number;
    lexicalText: number;
  };
  queryViews: Array<{
    sources: Array<"card_name" | "summary" | "card_markdown">;
    weight: number;
  }>;
}

export interface CardRetrievalSemanticChannelDefaults extends CardRetrievalWeightedChannelDefaults {
  limit: number;
  minSimilarity: number;
  providerId?: string;
  model?: string;
  dimensions?: number;
  normalized: boolean;
  batchSize: number;
  timeoutMs: number;
  sendDimensions: boolean;
  documentMaxChars: number;
}

export interface CardRetrievalRelationshipTypeDefaults {
  weight: number;
}

export interface CardRetrievalRelationshipFieldRule {
  fieldNames: string[];
  relationType: string;
  /** Direction relative to the card that owns the configured field. */
  direction: "outbound" | "inbound" | "undirected";
}

export interface CardRetrievalRelationshipChannelDefaults
  extends CardRetrievalWeightedChannelDefaults {
  limit: number;
  minScore: number;
  maxHops: number;
  hopDecay: number;
  minTargetNameChars: number;
  stopTargetNames: string[];
  relationTypes: Record<string, CardRetrievalRelationshipTypeDefaults>;
  fieldRules: CardRetrievalRelationshipFieldRule[];
}

export interface CardRetrievalChannelsDefaults {
  exactName: CardRetrievalWeightedChannelDefaults;
  alias: CardRetrievalWeightedChannelDefaults;
  mention: CardRetrievalMentionChannelDefaults;
  lexical: CardRetrievalLexicalChannelDefaults;
  semantic: CardRetrievalSemanticChannelDefaults;
  relationship: CardRetrievalRelationshipChannelDefaults;
}

export interface CardRetrievalStrategyProfile {
  pool?: Partial<CardRetrievalPoolDefaults>;
  channels?: {
    exactName?: Partial<CardRetrievalWeightedChannelDefaults>;
    alias?: Partial<CardRetrievalWeightedChannelDefaults>;
    mention?: Partial<CardRetrievalMentionChannelDefaults>;
    lexical?: Partial<CardRetrievalLexicalChannelDefaults>;
    semantic?: Partial<CardRetrievalSemanticChannelDefaults>;
    relationship?: Partial<CardRetrievalRelationshipChannelDefaults>;
  };
}

export interface StagedCardRetrievalDefaults {
  contractVersion: typeof CARD_RETRIEVAL_CONTRACT_VERSION;
  mode: CardRetrievalMode;
  cacheRelativeDirectory: string;
  fallback: CardRetrievalFallbackDefaults;
  pool: CardRetrievalPoolDefaults;
  channels: CardRetrievalChannelsDefaults;
  profileOverrides: Record<string, CardRetrievalStrategyProfile>;
}

export interface StagedBatchSizeDefaults {
  defaultSize: number;
  minSize: number;
  maxSize: number;
}

export interface StagedBatchingDefaults {
  candidateScreening: StagedBatchSizeDefaults;
  merge: StagedBatchSizeDefaults;
}

export interface StagedCardFlowDefaults {
  flowVersion: typeof STAGED_CARD_FLOW_VERSION;
  summaryTargetChars: number;
  summaryMaxChars: number;
  intermediateDirectoryName: string;
  cardIndexRelativeDirectory: string;
  modelInteractionMaxChars: number;
  wholeCardMergeMaxChars: number;
  maxStructuredCorrectionRounds: number;
  maxMatchRejectionRounds: number;
  scopeReviewMaxUncertainRetries: number;
  batching: StagedBatchingDefaults;
  cardRetrieval: StagedCardRetrievalDefaults;
  defaultCardBoundaryProfile: StagedCardBoundaryProfile;
  cardBoundaryProfileOverrides: Record<string, StagedCardBoundaryProfile>;
  sensitiveInputPolicy: StagedSensitiveInputPolicy;
  stageToolNames: {
    extract: [];
    scope_review: [];
    index: [];
    match: ["submit_match_result"];
    merge: {
      whole_card: ["apply_whole_card_changes", "skip_report_card_changes", "reject_report_card_match"];
      field_batch: ["apply_field_batch_changes", "skip_report_card_changes", "reject_report_card_match"];
    };
  };
}

export interface TemplatePromptProfileDefaults {
  compressionVersion: string;
  exampleSectionPatterns: string[];
  referenceSectionPatterns: string[];
  placeholderPatterns: string[];
  alwaysKeepHeadingPatterns: string[];
  minProfileChars: number;
}

export type CoverageIndexCorruptionStrategy = "fail" | "conservative-rerun";

export interface CoverageIndexDefaults {
  relativePath: string;
  corruptionStrategy: CoverageIndexCorruptionStrategy;
  keyFields: string[];
}

export type ReportPathPolicyMode = "flat";

export interface ReportPathPolicyDefaults {
  mode: ReportPathPolicyMode;
  reportsAlias: string;
  allowSubdirectories: boolean;
}

export interface RuleLayerDefaults {
  p0HardRules: string[];
  qualityRules: string[];
  formatRules: string[];
  postWriteGuards: string[];
}

export interface QuantityPolicyDefaults {
  allowZeroWhenNoEvidence: boolean;
  defaultMinItemsWhenEvidenceExists: number;
  evidenceScope: "current-window";
}

export interface JobSchedulerDefaults {
  maxConcurrentJobs: number;
  maxAllowedConcurrentJobs: number;
  maxConcurrentJobsPerBook: number;
  queuedByGlobalLimitText: string;
  queuedByBookLimitText: string;
}

export interface JobTimingDefaults {
  initialWindowEstimateMinMs: number;
  initialWindowEstimateMaxMs: number;
}

export interface JobFailureRetryDefaults {
  autoRetryOnFailure: boolean;
  failureRetryIntervalMs: number;
  nonAutoRetryableFailureCodes: string[];
}

export type TemplateBatchSchedulingStrategy =
  | "batch_affinity"
  | "least_served_round_robin";

export interface TemplateBatchConcurrencyDefaults {
  initialConcurrency: number;
  maxConcurrency: number;
  successfulWindowsPerIncrease: number;
  increaseStep: number;
  schedulingStrategy: TemplateBatchSchedulingStrategy;
  maxLeadWindows: number;
}

export interface MiniMaxTokenPlanWaitDefaults {
  enabled: boolean;
  providerPresetIds: string[];
  quotaEndpointPath: string;
  exhaustedMessageFragments: string[];
  rateLimitMessageFragments: string[];
  rateLimitRetryDelayMs: number;
  textQuotaModelNamePatterns: string[];
  retrySafetyBufferMs: number;
}

export interface LlmFailurePolicyDefaults {
  requestAttemptTimeoutMs: number;
  nonRetryableContextLimitFragments: string[];
  toolChoiceUnsupportedMessageFragments: string[];
  sensitiveInputHttpStatuses: number[];
  sensitiveInputErrorCodes: string[];
  sensitiveInputMessageFragments: string[];
  switchableHttpStatuses: number[];
  switchableMessageFragments: string[];
  switchableNetworkErrorFragments: string[];
  maxAutoFallbackRoundsPerWindow: number;
}

export interface ReportFileNameInput {
  name: string;
  outputFileName?: string;
}

export type TaskAction = "start" | "pause" | "resume" | "restart" | "delete";

export type TaskStatus = "pending" | "running" | "pause_requested" | "paused" | "completed" | "failed";

export interface TaskActionEntry {
  label: string;
}

export type TaskActionConfig = Record<TaskAction, TaskActionEntry>;

export interface TaskStatusEntry {
  label: string;
  allowedActions: TaskAction[];
}

export type TaskStatusConfig = Record<TaskStatus, TaskStatusEntry>;

export type AssetKind = "book";

export interface AssetTypeConfig {
  id: AssetKind;
  label: string;
}

export type MenuItemId =
  | "assets"
  | "extraction"
  | "graph"
  | "provider-settings"
  | "desktop-settings"
  | "language"
  | "user-menu";

export interface MenuItemConfig {
  id: MenuItemId;
  label: string;
  shortLabel?: string;
  imageSrc?: string;
}

export interface WorkbenchNavigationConfig {
  topFunctionLabel: string;
  topFunctionItems: MenuItemConfig[];
  railAssetItem: MenuItemConfig;
  railFunctionItems: MenuItemConfig[];
  railUtilityItems: MenuItemConfig[];
  languageAction: MenuItemConfig;
  userAction: MenuItemConfig;
}

export interface MenuConfig {
  mainNavigation: MenuItemConfig[];
  userMenu: MenuItemConfig[];
  workbenchNavigation: WorkbenchNavigationConfig;
}

export interface ThemeTokens {
  color: {
    appBackground: string;
    surface: string;
    surfacePaper: string;
    surfaceRaised: string;
    textPrimary: string;
    textMuted: string;
    inkSoft: string;
    accent: string;
    accentHover: string;
    accentSoft: string;
    onAccent: string;
    selected: string;
    progress: string;
    success: string;
    warning: string;
    danger: string;
    dangerSoft: string;
    infoSoft: string;
    graphLine: string;
    border: string;
    borderStrong: string;
  };
  shadow: {
    panel: string;
    control: string;
  };
  radius: {
    card: number;
    control: number;
  };
  motion: {
    intensity: number;
    durationMs: number;
  };
}

export interface NovelExtractorConfig {
  providerPresets: ProviderPreset[];
  builtInTemplates: BuiltInTemplate[];
  extractionParameterDefaults: ExtractionParameterDefaults;
  extractionRuleDefaults: ExtractionRuleDefaults;
  stagedCardFlowDefaults: StagedCardFlowDefaults;
  templatePromptProfileDefaults: TemplatePromptProfileDefaults;
  coverageIndexDefaults: CoverageIndexDefaults;
  reportPathPolicyDefaults: ReportPathPolicyDefaults;
  ruleLayerDefaults: RuleLayerDefaults;
  quantityPolicyDefaults: QuantityPolicyDefaults;
  jobSchedulerDefaults: JobSchedulerDefaults;
  jobTimingDefaults: JobTimingDefaults;
  jobFailureRetryDefaults: JobFailureRetryDefaults;
  templateBatchConcurrencyDefaults: TemplateBatchConcurrencyDefaults;
  minimaxTokenPlanWaitDefaults: MiniMaxTokenPlanWaitDefaults;
  llmFailurePolicyDefaults: LlmFailurePolicyDefaults;
  taskActions: TaskActionConfig;
  taskStatus: TaskStatusConfig;
  assetTypes: AssetTypeConfig[];
  menu: MenuConfig;
  themeTokens: ThemeTokens;
}

export function defineNovelExtractorConfig(config: NovelExtractorConfig): NovelExtractorConfig {
  assertValidConfigInvariants(config);
  return config;
}
