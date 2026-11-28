import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  STAGED_PROMPT_CONFIGURATION_VERSION,
  STAGED_CARD_FLOW_VERSION,
  getDefaultConfig,
  getProviderPresets,
  type ExtractionFlowVersion,
  type StagedCardBoundaryProfile,
  type StagedPromptContractVersion
} from "@novel-extractor/config";
import type { Book, Clock, IdGenerator, Project, ReportAsset } from "@novel-extractor/domain";
import {
  buildTemplatePromptProfile,
  renderTemplatePromptProfileCard
} from "@novel-extractor/extraction/templatePromptProfile";
import {
  createEventBus,
  type FeeAmount,
  type JobRunInput,
  type JobRuntimeEvent,
  type JobRuntime,
  type JobRuntimeResult,
  type JobRuntimeState,
  type JobWindowInput,
  type TokenUsage
} from "@novel-extractor/jobs";
import {
  createProviderRegistry,
  OpenAiCompatibleEmbeddingClient,
  OpenAiCompatibleClient,
  OpenAiCompatibleRequestError,
  toToolDefinition,
  type ChatCompletionMessage,
  type ChatCompletionResult,
  type CredentialStore as LlmCredentialStore,
  type FetchLike,
  type PreparedChatCompletionRequest,
  type ToolChoice,
  type ToolDefinition
} from "@novel-extractor/llm";
import type { RuntimeWindowManifest, RuntimeWindowManifestWindow } from "@novel-extractor/extraction/runtimeWindows";
import {
  executeBuiltinFileTool,
  getEnabledToolDefinitions,
  reportCardMergeToolNames,
  STAGED_CARD_BATCH_MATCH_TOOL_NAME,
  STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME,
  ToolExecutionError,
  type ReportCardChangeExecutionScope
} from "@novel-extractor/tools";
import type { StagedBatchingSettingsDto, TemplateDto } from "../shared/ipcTypes";
import { redactSecrets, type MemoryCredentialStore } from "./credentials";
import {
  createModelFallbackPlan,
  type ModelFallbackCandidate,
  type ModelFallbackPreference
} from "./modelFallbackPlan";
import type {
  MiniMaxTokenPlanWaitContext,
  MiniMaxTokenPlanWaitGate
} from "./minimaxTokenPlanWaitGate";
import type { MainProviderStore } from "./providerStore";
import {
  loadReportCoverageIndex,
  type ReportCoverageIndexStore,
  type ReportCoverageTarget
} from "./reportCoverageIndex";
import {
  classifyLlmFailure,
  isSensitiveInputFailure,
  isNonRetryableContextLimitFailure
} from "./llmFailureClassification";
import { planTemplateBatches } from "./templateBatchPlanner";
import { createAdaptiveConcurrencyRamp } from "./adaptiveConcurrencyRamp";
import {
  runTemplateBatchPipelines,
  TemplateBatchPipelineAbortError,
  type TemplateBatchPipelineProcessResult
} from "./templateBatchPipelineCoordinator";
import {
  toTemplateBatchCoverageRelativePath,
  toTemplateBatchLogSegments,
  toTemplateBatchTaskInfo
} from "./templateBatchArtifacts";
import {
  createTaskTextLogger,
  serializeErrorForTaskLog,
  serializeStagedModelRequestForTaskLog,
  type TaskTextLogger
} from "./taskTextLogger";
import type { StagedContextManifest } from "./stagedCardPrompts";
import {
  createEmbeddingReportCardRetrievalEngine,
  defaultCoreReportCardRetrievalEngine,
  type ReportCardRetrievalEngine
} from "./reportCardRetrievalService";
import { StagedModelRequestError } from "./stagedModelRequestError";
import {
  createStagedSensitiveInputError,
  StagedSensitiveWindowRecoveryRequiredError
} from "./stagedSensitiveRecovery";
import {
  calculateStagedModelInputBudgetChars,
  ensureStagedCardReportIndex,
  reviewStagedCardCandidateScopes,
  runStagedCardPipeline as runStagedCardPipelineDefault,
  StagedCardPipelineError,
  type StagedCardMergeToolExecutionInput,
  type StagedCardPipelineInput,
  type StagedCardPipelineModelRequest,
  type StagedCardPipelineModelResponse,
  type StagedCardPipelineResult,
  type StagedCardReportIndexChangeEvent,
  type StagedModelRequestCompatibility
} from "./stagedCardPipeline";
import type { StagedCardProcessingState } from "./stagedCardArtifacts";

interface WindowRunJobInput {
  id: string;
  bookId: string;
  /**
   * Older persisted jobs can omit the flow snapshot. They are normalized to
   * the only supported staged flow at the service boundary.
   */
  flowVersion?: ExtractionFlowVersion;
  promptContractVersion?: StagedPromptContractVersion;
  input: {
    modelId: string;
    modelSelectionMode?: "explicit" | "auto";
    singleRunChapterCount?: number;
    overlapChapterCount?: number;
    providerConfigId: string;
    skipAlreadyExtracted: boolean;
    templateBatchSize: number;
    templateIds: string[];
  };
}

function resolvePromptContractVersion(
  job: Pick<WindowRunJobInput, "promptContractVersion">
): StagedPromptContractVersion {
  return job.promptContractVersion ?? "staged-prompt-v1";
}

export interface WindowRunArtifacts {
  book: Book;
  project: Project;
  runtimeWindowManifest: RuntimeWindowManifest;
  rulesSnapshotPath: string;
  templates: TemplateDto[];
}

/**
 * Runtime-owned adapter boundary for the staged pipeline.  Keeping the UI
 * runtime concerns here makes the pipeline independently testable, while the
 * runtime remains responsible for provider usage, task control and report
 * registration.
 */
export type StagedCardPipelineRuntimeInput = StagedCardPipelineInput;

/**
 * Keep injection tests focused on the runtime-owned completion gate.  The
 * concrete pipeline returns a richer object which is structurally compatible;
 * the broader consistency flag lets tests prove that an unsafe result is not
 * allowed to create coverage.
 */
export interface StagedCardPipelineRuntimeResult {
  status: StagedCardPipelineResult["status"];
  coverageOutcome: StagedCardPipelineResult["coverageOutcome"];
  reportIndexConsistent: boolean;
}

export type StagedCardPipelineRunner = (
  input: StagedCardPipelineRuntimeInput
) => Promise<StagedCardPipelineRuntimeResult>;

export interface WindowRunServiceOptions {
  clock: Clock;
  monotonicNow?: () => number;
  credentialStore: MemoryCredentialStore;
  createRulesSemanticHash?: (
    templates: readonly TemplateDto[],
    flowVersion?: string
  ) => string;
  fetch?: FetchLike;
  findExistingReport(input: { bookId: string; fileName: string }): ReportAsset | undefined;
  idGenerator: IdGenerator;
  onRuntimeCreated?(input: { jobId: string; runtime: JobRuntime }): Promise<void> | void;
  onRuntimeSettled?(input: { jobId: string; runtime: JobRuntime }): Promise<void> | void;
  onModelCandidateChanged?(input: { jobId: string; candidate: ModelFallbackCandidate }): Promise<void> | void;
  onTokenPlanWaitStarted?(input: { jobId: string }): Promise<void> | void;
  onTokenPlanWaitEnded?(input: { jobId: string }): Promise<void> | void;
  onRuntimeState(state: JobRuntimeState): Promise<void> | void;
  providerStore: MainProviderStore;
  /** Undefined keeps the legacy automatic order; an array is the complete ordered retry list. */
  retryModels?: readonly ModelFallbackPreference[];
  stagedBatching?: StagedBatchingSettingsDto;
  registerReport(input: { path: string; report: ReportAsset }): Promise<void> | void;
  /** Allows a runtime integration test to replace the pure staged coordinator. */
  runStagedCardPipeline?: StagedCardPipelineRunner;
  /** Includes staged messages/provider bodies in task logs; compact manifests remain the default. */
  includeDetailedStagedRequestBody?: boolean;
  /** Writes high-volume request, response, and tool details in addition to errors. */
  detailedRuntimeLogsEnabled?: boolean;
  taskLogger?: TaskTextLogger;
  templateBatchFailureRetryIntervalMs?: number;
  tokenPlanWaitGate?: MiniMaxTokenPlanWaitGate;
}

export interface WindowRunService {
  runJobWindows(input: {
    artifacts: WindowRunArtifacts;
    job: WindowRunJobInput;
  }): Promise<JobRuntimeResult>;
}

const NO_TOOL_FEE: FeeAmount = {
  amount: 0,
  currency: "CNY"
};
const DEFAULT_CONFIG = getDefaultConfig();
const DEFAULT_STAGED_BATCHING: StagedBatchingSettingsDto = {
  candidateScreeningBatchSize:
    DEFAULT_CONFIG.stagedCardFlowDefaults.batching.candidateScreening.defaultSize,
  mergeBatchSize: DEFAULT_CONFIG.stagedCardFlowDefaults.batching.merge.defaultSize
};
const TEMPLATE_PROMPT_PROFILE_DEFAULTS = DEFAULT_CONFIG.templatePromptProfileDefaults;
const COVERAGE_INDEX_DEFAULTS = DEFAULT_CONFIG.coverageIndexDefaults;
const EMPTY_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cacheHitTokens: 0,
  cacheMissTokens: 0
};
const HISTORICAL_DIRECT_COVERAGE_FLOW_VERSION = "legacy-direct-v1";
const FORMAL_REPORT_FILE_NAME_PREFIX = "[报告]";
const stagedReportLocksByKey = new Map<string, Promise<void>>();
type WindowCoverageTarget = {
  template: TemplateDto;
  target: ReportCoverageTarget;
};
type CoverageOutcome = {
  outputFileName: string;
  reason?: string;
  status: "written" | "no_update";
};

type WindowCoveragePlan = {
  skippedCoverageTargets: WindowCoverageTarget[];
  templatesToProcess: TemplateDto[];
};

type WindowRunJobContext = {
  globalCoverageIndex: ReportCoverageIndexStore;
  batchCoverageIndex?: ReportCoverageIndexStore;
  batchCoverageRelativePath?: string;
  rulesSemanticHashByTemplateId: Map<string, string>;
  historicalRulesSemanticHashByTemplateId?: Map<string, string>;
  coverageSummary: {
    skippedWindowCount: number;
    processedWindowCount: number;
    skippedTemplateTargetCount: number;
    processedTemplateTargetCount: number;
    pendingWindowLabels: string[];
  };
  coveragePlanByWindowId: Map<string, WindowCoveragePlan>;
};

type BatchWindowRunJobContext = Omit<WindowRunJobContext, "batchCoverageIndex" | "batchCoverageRelativePath"> & {
  batchCoverageIndex: ReportCoverageIndexStore;
  batchCoverageRelativePath: string;
};

interface TemplateBatchRuntimeBatch {
  batchId: string;
  batchIndex: number;
  templates: TemplateDto[];
  splitReason: string;
}

interface ParallelTemplateBatchRuntimeState {
  jobId: string;
  status: JobRuntimeState["status"];
  totalTemplateTargetCount: number;
  completedTemplateTargetCount: number;
  skippedTemplateTargetCount: number;
  executedTemplateTargetCount: number;
  executedWindowElapsedMs: number;
  usage: TokenUsage;
  fee: FeeAmount | null;
  failureReason?: string;
  failureCode?: string;
  pauseRequested: boolean;
  cancelRequested: boolean;
  deleteRequested: boolean;
}

interface RuntimeChatClient {
  chatCompletion(input: {
    messages: ChatCompletionMessage[];
    tools: ToolDefinition[];
    toolChoice?: ToolChoice;
    manifest: StagedContextManifest;
    candidateRequirement?: StagedModelRequestCompatibility;
    beforeCandidateAttempt?: () => void | Promise<void>;
    onRequestPrepared?: (snapshot: PreparedChatCompletionRequest) => void | Promise<void>;
    onTokenPlanWait?: (delayMs: number) => void | Promise<void>;
    waitForTokenPlan?: (delayMs: number) => Promise<void>;
    signal?: AbortSignal;
  }): Promise<ChatCompletionResult>;
  currentCandidate(): ModelFallbackCandidate;
  contextWindowTokens(): number | undefined;
  sensitiveRecoveryManifest(): StagedContextManifest | undefined;
  ensureRequestCompatible(request: StagedModelRequestCompatibility): Promise<boolean>;
  restoreInitialCandidate(reason: string): Promise<boolean>;
  createFallbackSession(): {
    maxSwitchesPerRetrySequence: number;
    switchToNextCandidate(reason: string): Promise<boolean>;
  };
  resolveTokenPlanRetryDelay(error: unknown): Promise<number | undefined>;
}

interface SensitiveWindowChapter {
  identifier: string;
  text: string;
  title: string;
}

interface SensitiveBisectionSegment {
  branchPath: string;
  chapters: SensitiveWindowChapter[];
  depth: number;
  manifestWindow: RuntimeWindowManifestWindow;
  windowText: string;
}

interface SensitiveBisectionRecoveryResult<Result> {
  processedSegments: Array<SensitiveBisectionSegment & { result: Result }>;
  skippedChapterIdentifiers: string[];
}

function getWindowMetadata(window: JobWindowInput): RuntimeWindowManifestWindow {
  const manifestWindow = window.metadata?.manifestWindow;
  if (!manifestWindow || typeof manifestWindow !== "object") {
    throw new Error(`Missing manifest metadata for window ${window.id}`);
  }
  return manifestWindow as RuntimeWindowManifestWindow;
}

function toJobWindowInputs(manifest: RuntimeWindowManifest): JobWindowInput[] {
  return manifest.windows.map((window) => ({
    id: window.windowId,
    chapterIds: [...window.submittedChapterTitles],
    metadata: {
      manifestWindow: window
    }
  }));
}

function mapUsage(usage: ChatCompletionResult["normalizedUsage"]): TokenUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    cacheHitTokens: usage.cacheHitTokens,
    cacheMissTokens: usage.cacheMissTokens
  };
}

function addUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cacheHitTokens: (left.cacheHitTokens ?? 0) + (right.cacheHitTokens ?? 0),
    cacheMissTokens: (left.cacheMissTokens ?? 0) + (right.cacheMissTokens ?? 0)
  };
}

function toLlmToolDefinition(tool: ReturnType<typeof getEnabledToolDefinitions>[number]): ToolDefinition {
  return toToolDefinition({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema
  });
}

function createTemplatePromptHash(template: TemplateDto): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        outputFileName: template.fileName,
        templateBody: template.body,
        templateId: template.id,
        templateName: template.name
      })
    )
    .digest("hex");
}

function createTemplateContentHash(template: TemplateDto): string {
  return createHash("sha256").update(template.body).digest("hex");
}

export function toFormalReportFileName(templateFileName: string): string {
  const parsed = path.parse(templateFileName);
  const extension = parsed.ext || ".md";
  const baseName = parsed.name.startsWith(FORMAL_REPORT_FILE_NAME_PREFIX)
    ? parsed.name.slice(FORMAL_REPORT_FILE_NAME_PREFIX.length)
    : parsed.name;
  if (!baseName.includes("模板") && !parsed.name.startsWith(FORMAL_REPORT_FILE_NAME_PREFIX)) {
    return templateFileName;
  }

  const reportBaseName = baseName.replace(/模板/gu, "").trim() || baseName.trim() || "未命名";
  return `${FORMAL_REPORT_FILE_NAME_PREFIX}${reportBaseName}${extension}`;
}

function toFormalReportTemplate(template: TemplateDto): TemplateDto {
  return {
    ...template,
    fileName: toFormalReportFileName(template.fileName)
  };
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Frozen solely to preserve durable coverage hashes created by the removed direct tool-loop flow.
const HISTORICAL_DIRECT_TOOL_LOOP_SYSTEM_INSTRUCTION =
  "你是小说资料抽取助手。必须通过文件工具写入或更新正式模板 Markdown；如果本窗口没有任何可写入的新信息，最终文本必须严格返回 NO_UPDATE。最终文本只简短说明本窗口处理结果，不要放完整报告正文。";
const HISTORICAL_DIRECT_TOOL_LOOP_WINDOW_INSTRUCTION_LINES = [
  "写工具的 path 必须使用选中模板的 outputFileName 原样，不要添加目录或改名。",
  "正式报告文件名由宿主给出的 outputFileName 决定：如果模板文件名包含“模板”，正式文档不存在时宿主会把 outputFileName 派生为去掉“模板”并添加 `[报告]` 前缀的正式报告名；模型必须使用 outputFileName 原样。",
  "模板正文只作为结构、字段和写作规则参考，不是正式报告正文。",
  "正式报告标题必须使用 outputFileName 去掉扩展名后的报告名，不要保留或添加“模板”。",
  "正式报告正文必须按模板案例的卡片样式组织：每张卡片用 `### 卡片名` 开头，卡片内字段统一写成 `- 字段名：内容说明`；必要子项缩进写在对应字段下，不要写成无卡片或无字段名的连续正文。",
  "禁止使用作品全书、后续章节、未读窗口或常识先验补写信息；只能写当前窗口文本明示或当前已有报告已证实的事实；当前未证实的内容必须写原文未说明或不写。",
  "模板示例、字段说明、示例事件链和通用术语只作为格式参考；只有当前窗口原文或已读取既有报告明确证实时才可写入正式报告，未证实的分析结论必须写原文未说明或不写。",
  "这是小说资料整理任务。涉及性化描写、未成年人、服毒、自伤或暴力的内容时，不复述原文细节，只保留与当前模板字段直接相关的中性事实；与当前模板无关的敏感内容直接忽略；不得输出露骨身体描写、敏感行为过程或煽情措辞，统一使用简短、客观、非图像化的语言归纳。",
  "待创建报告有可写入信息时，直接用 write_file 创建并写入完整报告正文；不要先创建空文件或模板占位正文。",
  "修改已有报告必须遵循固定流程：grep 定位关键词/字段 -> read_file offset/limit 读取命中附近上下文 -> edit_file / multi_edit 精确替换；old_string 必须来自已读取原文且唯一匹配。",
  "不要调用 read_report_excerpt 或 upsert_report_section；本轮默认使用通用文件读写工具。",
  "工具参数必须严格按 schema 传入原生 JSON 值：edits 等数组字段必须是真 JSON 数组（[...]），不要把数组写成字符串、Markdown 代码块或多层转义文本。",
  "如果本批次只有部分模板无新增信息，必须对这些模板调用 mark_no_update，并继续为其他模板写入或更新报告。",
  "如果当前窗口没有可写入的新信息，且未执行写工具，最终文本必须严格返回 NO_UPDATE。"
] as const;

function createRulesSemanticHash(templates: readonly TemplateDto[]): string {
  return sha256Json({
    toolLoopSystemInstruction: HISTORICAL_DIRECT_TOOL_LOOP_SYSTEM_INSTRUCTION,
    toolLoopWindowInstructionLines: HISTORICAL_DIRECT_TOOL_LOOP_WINDOW_INSTRUCTION_LINES,
    templateProfileCompressionVersion: TEMPLATE_PROMPT_PROFILE_DEFAULTS.compressionVersion,
    templates: templates.map((template) => ({
      templateId: template.id,
      outputFileName: template.fileName,
      templateHash: createTemplatePromptHash(template)
    }))
  });
}

const STAGED_CARD_TOOL_SCHEMA_OPTIONS = {
  stagedCardSummary: {
    targetChars: DEFAULT_CONFIG.stagedCardFlowDefaults.summaryTargetChars,
    maxChars: DEFAULT_CONFIG.stagedCardFlowDefaults.summaryMaxChars
  }
} as const;

function stagedToolSchemaChars(toolNames: readonly string[]): number {
  if (toolNames.length === 0) return 0;
  return Array.from(
    JSON.stringify(
      getEnabledToolDefinitions([...toolNames], STAGED_CARD_TOOL_SCHEMA_OPTIONS).map(toLlmToolDefinition)
    )
  ).length;
}

export interface StagedScopeReviewStats {
  extracted: number;
  accepted: number;
  rejected: number;
  uncertain: number;
  pending: number;
  skipped: number;
}

/**
 * Summarizes durable review decisions independently of the candidate's later
 * match/merge status. This keeps resumed candidates in their original scope
 * bucket and leaves unreviewed/sensitive candidates visible instead of
 * silently treating them as accepted.
 */
export function summarizeStagedScopeReviews(
  state: Pick<StagedCardProcessingState, "candidates">
): StagedScopeReviewStats {
  const stats: StagedScopeReviewStats = {
    extracted: state.candidates.length,
    accepted: 0,
    rejected: 0,
    uncertain: 0,
    pending: 0,
    skipped: 0
  };

  for (const candidate of state.candidates) {
    switch (candidate.scopeReview?.result) {
      case "accepted":
        stats.accepted += 1;
        break;
      case "rejected_out_of_scope":
        stats.rejected += 1;
        break;
      case "uncertain":
        stats.uncertain += 1;
        break;
      default:
        if (candidate.status === "skipped_sensitive") {
          stats.skipped += 1;
        } else {
          stats.pending += 1;
        }
        break;
    }
  }

  return stats;
}

const STAGED_MERGE_TOOL_SCHEMA_CHARS = Math.max(
  ...Object.values(DEFAULT_CONFIG.stagedCardFlowDefaults.stageToolNames.merge).map((names) =>
    stagedToolSchemaChars(names)
  )
);

/** Historical v3 coverage payload. Do not treat this as the active capacity policy. */
const STAGED_CARD_COVERAGE_HASH_COMPATIBILITY_PROMPT_CONTRACT = {
  version: 3,
  extract: ["current-window-evidence-only", "json-candidate-cards", "no-tools"],
  index: ["report-cards-only", "truncate-oversized-single-field-to-budget", "no-raw-novel-text", "no-tools"],
  match: ["one-candidate-plus-complete-index", "no-raw-novel-text", "no-tools"],
  merge: ["one-candidate", "matched-cards-or-current-fields-only", "card-write-tool-only"],
  repair: ["structured-output-only", "aggregate-all-validation-errors", "no-raw-novel-text"]
} as const;

/**
 * Coverage hashes are durable resume identities, not capacity settings. Keep
 * the v3 payload byte-compatible so changing the operational interaction cap
 * does not make an existing job restart from its first window.
 */
const STAGED_CARD_COVERAGE_HASH_COMPATIBILITY_DEFAULTS = {
  summaryTargetChars: 80,
  summaryMaxChars: 99,
  extractionPromptBudgetChars: 48_000,
  indexPromptBudgetChars: 50_000,
  indexFieldTruncationThresholdChars: 50_000,
  matchPromptBudgetChars: 48_000,
  mergePromptBudgetChars: 64_000,
  responseReserveChars: 8_000,
  wholeCardMergeMaxChars: 40_000,
  fieldBatchTargetChars: 16_000,
  fieldBatchMaxChars: 20_000,
  mergeContextMaxInputRatio: 0.6,
  maxStructuredCorrectionRounds: 3,
  mergeContextOverflowStrategy: "field-batches",
  oversizedSingleFieldStrategy: "fail-field",
  defaultCardBoundaryProfile: {
    cardHeadingLevel: 3,
    fieldStrategy: "markdown-fields"
  },
  cardBoundaryProfileOverrides: {
    "[报告]角色修炼历程.md": {
      cardHeadingLevel: 3,
      fieldStrategy: "level-four-sections"
    }
  },
  stageToolNames: {
    extract: [],
    index: [],
    match: [],
    merge: ["apply_report_card_changes"]
  }
} as const;

function resolveFlowVersion(job: WindowRunJobInput): ExtractionFlowVersion {
  return job.flowVersion ?? STAGED_CARD_FLOW_VERSION;
}

function createStagedRulesSemanticHash(
  baseHash: string,
  promptContractVersion: StagedPromptContractVersion,
  templateContentHash?: string
): string {
  switch (promptContractVersion) {
    case "staged-prompt-v1":
      return sha256Json({
        baseHash,
        flowVersion: STAGED_CARD_FLOW_VERSION,
        stagePromptRules: STAGED_CARD_COVERAGE_HASH_COMPATIBILITY_PROMPT_CONTRACT,
        stagedCardFlowDefaults: STAGED_CARD_COVERAGE_HASH_COMPATIBILITY_DEFAULTS
      });
    case "staged-prompt-v2":
      if (!templateContentHash) {
        throw new Error("staged-prompt-v2 requires a template content hash");
      }
      return sha256Json({
        baseHash,
        flowVersion: STAGED_CARD_FLOW_VERSION,
        promptContractVersion,
        promptConfigurationVersion: STAGED_PROMPT_CONFIGURATION_VERSION,
        templatePlacement: "system_full_text",
        templateContentHash,
        scopeReviewPolicy: {
          maxUncertainRetries:
            DEFAULT_CONFIG.stagedCardFlowDefaults.scopeReviewMaxUncertainRetries
        },
        stagePromptRules: STAGED_CARD_COVERAGE_HASH_COMPATIBILITY_PROMPT_CONTRACT,
        stagedCardFlowDefaults: STAGED_CARD_COVERAGE_HASH_COMPATIBILITY_DEFAULTS
      });
    default:
      return assertNeverPromptContractVersion(promptContractVersion);
  }
}

function assertNeverPromptContractVersion(value: never): never {
  throw new Error(`unsupported staged prompt contract version: ${String(value)}`);
}

function createRulesSemanticHashForFlow(input: {
  createBaseHash: (templates: readonly TemplateDto[], flowVersion?: string) => string;
  flowVersion: string;
  promptContractVersion?: StagedPromptContractVersion;
  templates: readonly TemplateDto[];
}): string {
  const baseHash = input.createBaseHash(input.templates, input.flowVersion);
  const promptContractVersion = input.promptContractVersion ?? "staged-prompt-v1";
  return input.flowVersion === STAGED_CARD_FLOW_VERSION
    ? createStagedRulesSemanticHash(
        baseHash,
        promptContractVersion,
        promptContractVersion === "staged-prompt-v2"
          ? createTemplateContentHash(input.templates[0]!)
          : undefined
      )
    : baseHash;
}

type StagedContextBudget = {
  contextWindowTokens: number;
  estimatedCharsPerToken: number;
  budgetSource: "model_context_window" | "configured_model_interaction_limit_fallback";
};

function resolveStagedContextBudget(contextWindowTokens: number | undefined): StagedContextBudget {
  if (
    typeof contextWindowTokens === "number" &&
    Number.isSafeInteger(contextWindowTokens) &&
    contextWindowTokens > 0
  ) {
    return {
      contextWindowTokens,
      estimatedCharsPerToken: 1.5,
      budgetSource: "model_context_window"
    };
  }

  const staged = DEFAULT_CONFIG.stagedCardFlowDefaults;
  return {
    contextWindowTokens: Math.max(1, Math.ceil(staged.modelInteractionMaxChars / (1.5 * 0.6))),
    estimatedCharsPerToken: 1.5,
    budgetSource: "configured_model_interaction_limit_fallback"
  };
}

function resolveStagedBoundaryProfile(outputFileName: string): StagedCardBoundaryProfile {
  const staged = DEFAULT_CONFIG.stagedCardFlowDefaults;
  const configured = staged.cardBoundaryProfileOverrides[outputFileName] ?? staged.defaultCardBoundaryProfile;
  return {
    cardHeadingLevel: configured.cardHeadingLevel,
    fieldStrategy: configured.fieldStrategy
  };
}

async function withStagedReportWriteLock<T>(
  key: string,
  action: () => Promise<T>
): Promise<T> {
  const previous = stagedReportLocksByKey.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  stagedReportLocksByKey.set(key, current);

  try {
    await previous.catch(() => undefined);
    return await action();
  } finally {
    release();
    if (stagedReportLocksByKey.get(key) === current) {
      stagedReportLocksByKey.delete(key);
    }
  }
}

function createCoverageTarget(input: {
  artifacts: WindowRunArtifacts;
  manifestWindow: RuntimeWindowManifestWindow;
  rulesSemanticHash: string;
  template: TemplateDto;
}): ReportCoverageTarget {
  return {
    bookId: input.artifacts.book.id,
    templateId: input.template.id,
    outputFileName: input.template.fileName,
    templateHash: createTemplatePromptHash(input.template),
    windowHash: input.manifestWindow.windowHash,
    rulesSemanticHash: input.rulesSemanticHash,
    submittedChapterRange: input.manifestWindow.submittedChapterRange
  };
}

function formatChapterRangePartForLog(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "") {
    return "未知章节";
  }
  if (/^第.+章$/u.test(trimmed)) {
    return trimmed;
  }
  return `第${trimmed.replace(/^第/u, "").replace(/章$/u, "")}章`;
}

function toSensitiveChapterIdentifier(title: string): string {
  const chineseMatch = /第\s*([〇零一二三四五六七八九十百千万两\d]+)\s*(?:章|节|回)/u.exec(title);
  if (chineseMatch?.[1]) {
    return chineseMatch[1];
  }

  const englishMatch = /(?:chapter|chap\.?|ch\.?)\s*([a-z0-9.-]+)/iu.exec(title);
  return englishMatch?.[1] ?? title;
}

function renderSensitiveBisectionChapterText(title: string, content: string): string {
  return content.length > 0 ? `# ${title}\n\n${content}` : `# ${title}`;
}

function parseSubmittedWindowChapters(input: {
  manifestWindow: RuntimeWindowManifestWindow;
  windowText: string;
}): SensitiveWindowChapter[] {
  const actualWindowHash = createHash("sha256").update(input.windowText).digest("hex");
  if (actualWindowHash !== input.manifestWindow.windowHash) {
    throw new Error(
      `窗口 ${input.manifestWindow.windowId} 二分处理前内容哈希与窗口清单不一致，无法安全隔离敏感章节。`
    );
  }

  const lines = input.windowText.split(/\r?\n/u);
  const contextChapterTitles = input.manifestWindow.contextChapterTitles;
  const headingLineIndexes: number[] = [];
  let nextSearchLineIndex = 0;
  for (const title of contextChapterTitles) {
    const expectedHeadings = new Set([`# ${title}`, title]);
    let matchedLineIndex = -1;
    for (let lineIndex = nextSearchLineIndex; lineIndex < lines.length; lineIndex += 1) {
      if (expectedHeadings.has(lines[lineIndex]!)) {
        matchedLineIndex = lineIndex;
        break;
      }
    }
    if (matchedLineIndex < 0 || (headingLineIndexes.length === 0 && matchedLineIndex !== 0)) {
      throw new Error(
        `窗口 ${input.manifestWindow.windowId} 找不到清单章节“${title}”的标题行，无法进行敏感二分处理。`
      );
    }
    headingLineIndexes.push(matchedLineIndex);
    nextSearchLineIndex = matchedLineIndex + 1;
  }

  const parsedChapters = contextChapterTitles.map((title, index) => {
    const headingLineIndex = headingLineIndexes[index]!;
    const nextHeadingLineIndex = headingLineIndexes[index + 1] ?? lines.length;
    const content = lines.slice(headingLineIndex + 1, nextHeadingLineIndex).join("\n").trim();
    return {
      identifier: toSensitiveChapterIdentifier(title),
      text: renderSensitiveBisectionChapterText(title, content),
      title
    };
  });
  const submittedChapters: SensitiveWindowChapter[] = [];
  let searchStartIndex = 0;
  for (const submittedTitle of input.manifestWindow.submittedChapterTitles) {
    const matchedIndex = parsedChapters.findIndex(
      (chapter, index) => index >= searchStartIndex && chapter.title === submittedTitle
    );
    if (matchedIndex < 0) {
      throw new Error(
        `窗口 ${input.manifestWindow.windowId} 找不到待提交章节“${submittedTitle}”，无法进行敏感二分处理。`
      );
    }
    submittedChapters.push(parsedChapters[matchedIndex]!);
    searchStartIndex = matchedIndex + 1;
  }
  if (submittedChapters.length === 0) {
    throw new Error(`窗口 ${input.manifestWindow.windowId} 没有可进行敏感二分处理的提交章节。`);
  }
  return submittedChapters;
}

function toSensitiveBisectionChapterRange(chapters: readonly SensitiveWindowChapter[]): string {
  const first = chapters[0]?.identifier;
  const last = chapters.at(-1)?.identifier;
  if (!first || !last) {
    return "无";
  }
  return chapters.length === 1 ? first : `${first}-${last}`;
}

function createSensitiveBisectionSegment(input: {
  branchPath: string;
  chapters: readonly SensitiveWindowChapter[];
  depth: number;
  manifestWindow: RuntimeWindowManifestWindow;
}): SensitiveBisectionSegment {
  const chapters = [...input.chapters];
  const windowText = chapters.map((chapter) => chapter.text).join("\n\n");
  const windowHash = createHash("sha256").update(windowText).digest("hex");
  const extension = path.posix.extname(input.manifestWindow.fileName) || ".txt";
  const baseName = path.posix.basename(input.manifestWindow.fileName, extension);
  const fileName = `${baseName}.sensitive-bisect-${input.branchPath.toLowerCase()}-${windowHash.slice(0, 12)}${extension}`;
  const normalizedTextPath = input.manifestWindow.textPath.replace(/\\/gu, "/");
  const textPath = path.posix.join(path.posix.dirname(normalizedTextPath), fileName);
  const chapterTitles = chapters.map((chapter) => chapter.title);
  const chapterRange = toSensitiveBisectionChapterRange(chapters);

  return {
    branchPath: input.branchPath,
    chapters,
    depth: input.depth,
    manifestWindow: {
      ...input.manifestWindow,
      windowId: `${input.manifestWindow.windowId}-sensitive-${input.branchPath.toLowerCase()}-${windowHash.slice(0, 8)}`,
      fileName,
      textPath,
      windowHash,
      contextChapterRange: chapterRange,
      submittedChapterRange: chapterRange,
      contextChapterTitles: chapterTitles,
      submittedChapterTitles: chapterTitles,
      characterCount: windowText.length
    },
    windowText
  };
}

async function recoverSensitiveWindowByBisection<Result>(input: {
  batchId: string;
  batchLogger: TaskTextLogger;
  initialError: unknown;
  isSensitiveFailure(error: unknown): boolean;
  manifestWindow: RuntimeWindowManifestWindow;
  processSegment(segment: SensitiveBisectionSegment): Promise<Result>;
  projectRoot: string;
  taskLogger?: TaskTextLogger;
  totalWindowCount: number;
  windowText: string;
}): Promise<SensitiveBisectionRecoveryResult<Result>> {
  const chapters = parseSubmittedWindowChapters({
    manifestWindow: input.manifestWindow,
    windowText: input.windowText
  });
  const processedSegments: Array<SensitiveBisectionSegment & { result: Result }> = [];
  const skippedChapterIdentifiers: string[] = [];

  const appendRecoveryProgress = async (
    tags: readonly ["上下文", string],
    value: Record<string, unknown>
  ): Promise<void> => {
    await input.batchLogger.append(tags, value);
    if (input.taskLogger && input.taskLogger !== input.batchLogger) {
      await input.taskLogger.append(tags, value);
    }
  };

  const logSingleChapterSkip = async (
    chapter: SensitiveWindowChapter,
    error: unknown,
    depth: number,
    branchPath: string
  ): Promise<void> => {
    skippedChapterIdentifiers.push(chapter.identifier);
    await appendRecoveryProgress(["上下文", "输入敏感单章跳过"], {
      批次ID: input.batchId,
      窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
      原章节范围: input.manifestWindow.submittedChapterRange,
      章节编号: chapter.identifier,
      二分深度: depth,
      二分路径: branchPath,
      ...createLlmFailureDiagnosticLogValue(error)
    });
  };

  const processChildren = async (
    parentChapters: readonly SensitiveWindowChapter[],
    depth: number,
    parentBranchPath: string
  ): Promise<void> => {
    const midpoint = Math.ceil(parentChapters.length / 2);
    const childChapterGroups = [
      { branchPath: `${parentBranchPath}L`, chapters: parentChapters.slice(0, midpoint) },
      { branchPath: `${parentBranchPath}R`, chapters: parentChapters.slice(midpoint) }
    ].filter((child) => child.chapters.length > 0);

    await appendRecoveryProgress(["上下文", "输入敏感窗口二分"], {
      批次ID: input.batchId,
      窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
      原章节范围: input.manifestWindow.submittedChapterRange,
      父章节范围: toSensitiveBisectionChapterRange(parentChapters),
      左半窗: childChapterGroups[0]
        ? toSensitiveBisectionChapterRange(childChapterGroups[0].chapters)
        : "无",
      右半窗: childChapterGroups[1]
        ? toSensitiveBisectionChapterRange(childChapterGroups[1].chapters)
        : "无",
      二分深度: depth
    });

    for (const child of childChapterGroups) {
      const segment = createSensitiveBisectionSegment({
        branchPath: child.branchPath,
        chapters: child.chapters,
        depth,
        manifestWindow: input.manifestWindow
      });
      const absolutePath = path.join(input.projectRoot, segment.manifestWindow.textPath);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, segment.windowText, "utf8");
      await appendRecoveryProgress(["上下文", "输入敏感二分子窗口处理"], {
        批次ID: input.batchId,
        窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
        章节范围: segment.manifestWindow.submittedChapterRange,
        章节数: segment.chapters.length,
        二分深度: segment.depth,
        二分路径: segment.branchPath,
        子窗口文件: segment.manifestWindow.textPath
      });
      try {
        const result = await input.processSegment(segment);
        processedSegments.push({ ...segment, result });
        await appendRecoveryProgress(["上下文", "输入敏感二分子窗口结果"], {
          批次ID: input.batchId,
          窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
          章节范围: segment.manifestWindow.submittedChapterRange,
          二分深度: segment.depth,
          二分路径: segment.branchPath,
          结果: "成功"
        });
      } catch (error) {
        if (!input.isSensitiveFailure(error)) {
          throw error;
        }
        if (segment.chapters.length === 1) {
          await logSingleChapterSkip(
            segment.chapters[0]!,
            error,
            segment.depth,
            segment.branchPath
          );
          continue;
        }
        await processChildren(segment.chapters, depth + 1, segment.branchPath);
      }
    }
  };

  await appendRecoveryProgress(["上下文", "输入敏感二分处理开始"], {
    批次ID: input.batchId,
    窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
    原章节范围: input.manifestWindow.submittedChapterRange,
    提交章节数: chapters.length,
    处理方式: "模型切换候选耗尽后递归二分，单章仍敏感时跳过"
  });
  if (chapters.length === 1) {
    await logSingleChapterSkip(chapters[0]!, input.initialError, 0, "ROOT");
  } else {
    await processChildren(chapters, 1, "");
  }
  await appendRecoveryProgress(["上下文", "输入敏感二分处理结果"], {
    批次ID: input.batchId,
    窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
    原章节范围: input.manifestWindow.submittedChapterRange,
    成功子窗口: processedSegments.map(
      (segment) => segment.manifestWindow.submittedChapterRange
    ),
    跳过章节编号: skippedChapterIdentifiers
  });
  if (skippedChapterIdentifiers.length > 0) {
    await input.taskLogger?.append(["简要流程", "输入敏感章节跳过"], {
      窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
      章节范围: input.manifestWindow.submittedChapterRange,
      跳过章节编号: skippedChapterIdentifiers,
      成功子窗口数: processedSegments.length
    });
  }
  return { processedSegments, skippedChapterIdentifiers };
}

function formatSubmittedChapterRangeForLog(range: string): string {
  const parts = range
    .replace(/\s+/gu, "")
    .split(/(?:-|~|至|—|–)/u)
    .filter((part) => part !== "");
  if (parts.length === 0) {
    return "[未知章节]";
  }
  if (parts.length === 1) {
    return `[${formatChapterRangePartForLog(parts[0])}]`;
  }

  return `[${formatChapterRangePartForLog(parts[0])}-${formatChapterRangePartForLog(parts[parts.length - 1])}]`;
}

function createWindowLabel(window: RuntimeWindowManifestWindow, _totalWindowCount: number): string {
  return formatSubmittedChapterRangeForLog(window.submittedChapterRange);
}

function createTemplateBriefLabel(templates: readonly TemplateDto[]): string {
  if (templates.length === 0) {
    return "未知模板";
  }

  const firstTemplate = templates[0];
  const firstLabel = firstTemplate.name.trim() || path.parse(firstTemplate.fileName).name.replace(/^\[报告\]/u, "");
  const normalizedFirstLabel = /模板$/u.test(firstLabel) ? firstLabel : `${firstLabel}模板`;
  return templates.length === 1 ? normalizedFirstLabel : `${normalizedFirstLabel}等${templates.length}个模板`;
}

function createBatchBriefLogValue(input: {
  batch: TemplateBatchRuntimeBatch;
  error?: unknown;
  manifestWindow: RuntimeWindowManifestWindow;
  nextRetryDelayMs?: number;
  templates: readonly TemplateDto[];
  totalWindowCount: number;
}): Record<string, unknown> {
  return {
    批次ID: input.batch.batchId,
    模板: createTemplateBriefLabel(input.templates),
    模板数量: input.templates.length,
    窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
    窗口文件: input.manifestWindow.fileName,
    章节范围: input.manifestWindow.submittedChapterRange,
    ...(input.error === undefined ? {} : { 错误: toSafeErrorMessage(input.error) }),
    ...(input.nextRetryDelayMs === undefined ? {} : { 下次重试延迟毫秒: input.nextRetryDelayMs })
  };
}

function isRateLimitError(error: unknown): boolean {
  if (error instanceof OpenAiCompatibleRequestError) {
    return (
      error.details.status === 429 ||
      /rate\s*limit|限流|速率限制|用量上限|quota/iu.test(error.message)
    );
  }

  return /rate\s*limit|限流|速率限制|用量上限|quota/iu.test(toSafeErrorMessage(error));
}

function createWindowCoverageTargets(input: {
  artifacts: WindowRunArtifacts;
  manifestWindow: RuntimeWindowManifestWindow;
  rulesSemanticHashByTemplateId: ReadonlyMap<string, string>;
}): WindowCoverageTarget[] {
  return input.artifacts.templates.map((template) => {
    const rulesSemanticHash = input.rulesSemanticHashByTemplateId.get(template.id);
    if (!rulesSemanticHash) {
      throw new Error(`Missing rules semantic hash for template ${template.id}`);
    }

    return {
      template,
      target: createCoverageTarget({
        artifacts: input.artifacts,
        manifestWindow: input.manifestWindow,
        rulesSemanticHash,
        template
      })
    };
  });
}

function isCoveredWithHistoricalHashFallback(input: {
  coverageIndex: ReportCoverageIndexStore;
  historicalRulesSemanticHash?: string;
  target: ReportCoverageTarget;
}): boolean {
  if (input.coverageIndex.isCovered(input.target)) return true;
  if (
    !input.historicalRulesSemanticHash ||
    input.historicalRulesSemanticHash === input.target.rulesSemanticHash
  ) {
    return false;
  }
  return input.coverageIndex.isCovered({
    ...input.target,
    rulesSemanticHash: input.historicalRulesSemanticHash
  });
}

function toReportsRoot(artifacts: WindowRunArtifacts): string {
  return path.join(artifacts.project.rootPath, "assets", "books", artifacts.book.id, "reports");
}

function toReportDisplayName(fileName: string): string {
  return path.basename(fileName, path.extname(fileName));
}

function toSafeErrorMessage(error: unknown, secrets: readonly string[] = []): string {
  return redactSecrets(error instanceof Error ? error.message : "窗口执行失败", secrets);
}

function toFailureCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

function compactDiagnosticText(value: string, maxLength = 1_000): string {
  const compact = value.replace(/\s+/gu, " ").trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 3)}...` : compact;
}

function createLlmFailureDiagnosticLogValue(error: unknown): Record<string, unknown> {
  const defaults = DEFAULT_CONFIG.llmFailurePolicyDefaults;
  const classification = classifyLlmFailure(error, defaults);
  const diagnostic: Record<string, unknown> = {
    ...serializeErrorForTaskLog(error),
    错误: error instanceof OpenAiCompatibleRequestError
      ? `OpenAI-compatible ${error.kind} request failed`
      : compactDiagnosticText(toSafeErrorMessage(error)),
    输入敏感判定: isSensitiveInputFailure(error, defaults),
    失败分类: classification.reason,
    可自动重试: classification.retryable,
    可切换候选模型: classification.switchable,
    ...(classification.detail === undefined ? {} : { 分类详情: classification.detail })
  };

  if (!(error instanceof OpenAiCompatibleRequestError)) {
    return diagnostic;
  }

  const body = isPlainRecord(error.details.body) ? error.details.body : undefined;
  const providerError = isPlainRecord(body?.error) ? body.error : body;
  const providerCode = providerError?.code;
  const providerType = providerError?.type;
  const providerMessage = providerError?.message;

  return {
    ...diagnostic,
    请求错误类型: error.kind,
    ...(error.details.status === undefined ? {} : { HTTP状态: error.details.status }),
    ...(error.details.statusText === undefined
      ? {}
      : { HTTP状态文本: compactDiagnosticText(error.details.statusText) }),
    ...(typeof providerCode === "string" && providerCode.trim() !== ""
      ? { 供应商错误码: compactDiagnosticText(providerCode) }
      : {}),
    ...(typeof providerType === "string" && providerType.trim() !== ""
      ? { 供应商错误类型: compactDiagnosticText(providerType) }
      : {}),
    ...(typeof providerMessage === "string" && providerMessage.trim() !== ""
      ? { 供应商错误消息: compactDiagnosticText(providerMessage) }
      : {})
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactJsonValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, secrets));
  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactJsonValue(item, secrets)])
    );
  }
  return value;
}

function maxAutoFallbackSwitches(candidateCount: number): number {
  const rounds = DEFAULT_CONFIG.llmFailurePolicyDefaults.maxAutoFallbackRoundsPerWindow;

  return Math.max(0, candidateCount * Math.max(0, Math.floor(rounds)));
}

function formatModelCandidate(candidate: ModelFallbackCandidate): string {
  return `${candidate.providerDisplayName} / ${candidate.modelDisplayName}`;
}

function modelCandidateKey(candidate: ModelFallbackCandidate): string {
  return `${candidate.providerConfigId}/${candidate.modelId}`;
}

function stagedSensitiveRecoveryScopeKey(manifest: StagedContextManifest): string {
  return JSON.stringify({
    stage: manifest.stage,
    promptKind: manifest.promptKind,
    windowId: manifest.windowId,
    templateId: manifest.templateId,
    candidateId: manifest.candidateId,
    scopeReviewAttempt: manifest.scopeReviewAttempt,
    mergeMode: manifest.mergeMode,
    batchId: manifest.batchId,
    batchOrdinal: manifest.batchOrdinal,
    includedArtifacts: (manifest.includedArtifacts ?? []).map((artifact) => [
      artifact.name,
      artifact.hash
    ])
  });
}

function createStagedRetryModelFallback(
  chatClient: RuntimeChatClient
): NonNullable<StagedCardPipelineInput["retryModelFallback"]> {
  return {
    sensitiveRecoveryManifest: () => chatClient.sensitiveRecoveryManifest(),
    ensureRequestCompatible: (request) => chatClient.ensureRequestCompatible(request),
    createSession() {
      const session = chatClient.createFallbackSession();
      return {
        maxSwitchesPerRetrySequence: session.maxSwitchesPerRetrySequence,
        switchModel: (event) =>
          session.switchToNextCandidate(`${event.retryPolicy}_exhausted`)
      };
    }
  };
}

export function createWindowRunService(options: WindowRunServiceOptions): WindowRunService {
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  type TokenPlanWaitRuntimeState = {
    activeWaiterCount: number;
    completedElapsedMs: number;
    startedAtMs?: number;
  };
  const tokenPlanWaitStateByJobId = new Map<string, TokenPlanWaitRuntimeState>();

  const llmCredentialStore: LlmCredentialStore = {
    async resolveApiKey(ref) {
      return options.credentialStore.readApiKey(ref) ?? null;
    }
  };

  function getTokenPlanWaitState(jobId: string): TokenPlanWaitRuntimeState {
    const existing = tokenPlanWaitStateByJobId.get(jobId);
    if (existing) {
      return existing;
    }
    const created: TokenPlanWaitRuntimeState = { activeWaiterCount: 0, completedElapsedMs: 0 };
    tokenPlanWaitStateByJobId.set(jobId, created);
    return created;
  }

  function getTokenPlanWaitElapsedMs(jobId: string, nowMs: number = monotonicNow()): number {
    const state = tokenPlanWaitStateByJobId.get(jobId);
    if (!state) {
      return 0;
    }
    return (
      state.completedElapsedMs +
      (state.activeWaiterCount > 0 && state.startedAtMs !== undefined
        ? Math.max(0, nowMs - state.startedAtMs)
        : 0)
    );
  }

  async function waitForTokenPlanReset(
    jobId: string,
    delayMs: number,
    wait?: (delayMs: number) => Promise<void>
  ): Promise<void> {
    const state = getTokenPlanWaitState(jobId);
    const isFirstWaiter = state.activeWaiterCount === 0;
    state.activeWaiterCount += 1;
    if (isFirstWaiter) {
      state.startedAtMs = monotonicNow();
    }

    try {
      if (isFirstWaiter) {
        await options.onTokenPlanWaitStarted?.({ jobId });
      }
      if (wait) {
        await wait(delayMs);
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
    } finally {
      state.activeWaiterCount = Math.max(0, state.activeWaiterCount - 1);
      if (state.activeWaiterCount === 0) {
        const endedAtMs = monotonicNow();
        if (state.startedAtMs !== undefined) {
          state.completedElapsedMs += Math.max(0, endedAtMs - state.startedAtMs);
        }
        state.startedAtMs = undefined;
        await options.onTokenPlanWaitEnded?.({ jobId });
      }
    }
  }

  async function readWindowText(project: Project, manifestWindow: RuntimeWindowManifestWindow): Promise<string> {
    return fs.readFile(path.join(project.rootPath, manifestWindow.textPath), "utf8");
  }

  async function getReportRedactionSecrets(providerConfigId: string): Promise<string[]> {
    const providerConfig = (await options.providerStore.listProviderConfigs()).find(
      (config) => config.id === providerConfigId
    );
    const apiKey = providerConfig?.apiKeyRef
      ? options.credentialStore.readApiKey(providerConfig.apiKeyRef)
      : undefined;
    return apiKey ? [apiKey] : [];
  }

  async function registerTemplateOutputReport(input: {
    artifacts: WindowRunArtifacts;
    reportFileName: string;
  }): Promise<ReportAsset> {
    const reportsRoot = toReportsRoot(input.artifacts);
    const reportPath = path.join(reportsRoot, input.reportFileName);
    const stat = await fs.stat(reportPath);
    const existingReport = options.findExistingReport({
      bookId: input.artifacts.book.id,
      fileName: input.reportFileName
    });
    const now = options.clock.now();
    const report: ReportAsset = {
      id: existingReport?.id ?? options.idGenerator.createId("report"),
      bookId: input.artifacts.book.id,
      fileName: input.reportFileName,
      displayName: toReportDisplayName(input.reportFileName),
      relativePath: path.relative(input.artifacts.project.rootPath, reportPath),
      byteSize: stat.size,
      createdAt: existingReport?.createdAt ?? now,
      updatedAt: now,
      reportKind: "template-output"
    };

    await options.registerReport({ path: reportPath, report });
    return report;
  }

  function getStagedToolDefinitions(request: StagedCardPipelineModelRequest): ToolDefinition[] {
    const configuredToolNames =
      request.stage === "repair"
        ? []
        : request.stage === "merge"
          ? [...DEFAULT_CONFIG.stagedCardFlowDefaults.stageToolNames.merge[request.context.manifest.mergeMode!]]
          : [...DEFAULT_CONFIG.stagedCardFlowDefaults.stageToolNames[request.stage]];
    const usesBatchProtocol =
      request.toolNames.length === 1 &&
      request.context.manifest.batchId !== undefined &&
      ((request.stage === "match" && request.toolNames[0] === STAGED_CARD_BATCH_MATCH_TOOL_NAME) ||
        (request.stage === "merge" &&
          request.context.manifest.mergeMode === "whole_card" &&
          request.toolNames[0] === STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME));
    const usesConfiguredProtocol =
      request.toolNames.length === configuredToolNames.length &&
      request.toolNames.every((name, index) => name === configuredToolNames[index]);
    if (!usesConfiguredProtocol && !usesBatchProtocol) {
      throw new Error(
        `staged ${request.stage} stage received a tool list outside the configured whitelist`
      );
    }
    const expectedToolChoice: ToolChoice = request.toolNames.length === 0 ? "none" : "required";
    if (request.toolChoice !== expectedToolChoice) {
      throw new Error(
        `staged ${request.stage} stage received toolChoice outside the configured stage policy`
      );
    }
    return getEnabledToolDefinitions(
      [...request.toolNames],
      STAGED_CARD_TOOL_SCHEMA_OPTIONS
    ).map(toLlmToolDefinition);
  }

  async function appendStagedContextManifest(input: {
    batch: TemplateBatchRuntimeBatch;
    batchLogger: TaskTextLogger;
    contextBudget: StagedContextBudget;
    flowVersion: ExtractionFlowVersion;
    manifest: StagedContextManifest;
    outputFileName: string;
  }): Promise<void> {
    await input.batchLogger.append(
      ["大模型请求", "上下文清单"],
      serializeStagedModelRequestForTaskLog({
        manifest: input.manifest,
        metadata: {
          流程版本: input.flowVersion,
          批次ID: input.batch.batchId,
          阶段: input.manifest.stage,
          窗口ID: input.manifest.windowId,
          模板ID: input.manifest.templateId,
          输出文件: input.outputFileName,
          上下文预算来源: input.contextBudget.budgetSource
        }
      })
    );
  }

  async function appendReportCardIndexChangeLog(input: {
    batchLogger: TaskTextLogger;
    event: StagedCardReportIndexChangeEvent;
  }): Promise<void> {
    await input.batchLogger.append(["上下文", "报告卡索引变更"], {
      操作: input.event.changeKind === "created" ? "新建" : "更新",
      模板ID: input.event.templateId,
      输出文件: input.event.outputFileName,
      当前卡片数: input.event.cardCount,
      本次新增或重评卡片数: input.event.summaryReevaluatedCardIds.length,
      索引状态: input.event.status
    });
  }

  function createStagedRuntimeModelAdapter(input: {
    abortSignal: AbortSignal;
    batch: TemplateBatchRuntimeBatch;
    batchLogger: TaskTextLogger;
    chatClient: RuntimeChatClient;
    contextBudget: StagedContextBudget;
    flowVersion: ExtractionFlowVersion;
    job: WindowRunJobInput;
    onUsageDelta?(usage: TokenUsage): Promise<void> | void;
    onTokenPlanWaitLog?(input: {
      error: Error;
      nextRetryDelayMs: number;
    }): Promise<void> | void;
    onRetryableFailureLog?(input: {
      error: Error;
      nextRetryDelayMs: number;
      rateLimited: boolean;
    }): Promise<void> | void;
    requestRetryDelayMs: number;
    windowId: string;
    windowIndex?: number;
    windowLabel: string;
    waitForRequestRetry(delayMs: number): Promise<void>;
  }): {
    model: StagedCardPipelineInput["model"];
  } {
    const appendTokenPlanWaitLog = async (
      nextRetryDelayMs: number,
      request: StagedCardPipelineModelRequest
    ): Promise<void> => {
      const waitingCandidate = input.chatClient.currentCandidate();
      const error = new Error("MiniMax Token Plan 额度已用尽，等待额度窗口重置");
      await input.batchLogger.append(["错误", "批次重试"], {
        批次ID: input.batch.batchId,
        窗口ID: input.windowId,
        窗口: input.windowLabel,
        阶段: request.stage,
        供应商: waitingCandidate.providerDisplayName,
        模型: waitingCandidate.modelId,
        错误: error.message,
        下次重试延迟毫秒: nextRetryDelayMs,
        上下文字符数: request.context.manifest.inputChars
      });
      await input.onTokenPlanWaitLog?.({ error, nextRetryDelayMs });
    };

    return {
      model: {
        async complete(request): Promise<StagedCardPipelineModelResponse> {
          const interactionStartedAt = monotonicNow();
          const toolDefinitions = getStagedToolDefinitions(request);
          const toolSchemaChars = toolDefinitions.length === 0
            ? 0
            : Array.from(JSON.stringify(toolDefinitions)).length;
          const requestCandidate = input.chatClient.currentCandidate();
          const secrets = await getReportRedactionSecrets(requestCandidate.providerConfigId);
          input.batchLogger.setSecrets(secrets);
          let completion: ChatCompletionResult;
          let providerAttemptStartedAt: number | undefined;
          let requestLogElapsedMs = 0;
          let requestLogTotalElapsedMs = 0;
          while (true) {
            try {
              completion = await input.chatClient.chatCompletion({
                messages: request.context.messages,
                tools: toolDefinitions,
                toolChoice: request.toolChoice,
                manifest: request.context.manifest,
                signal: input.abortSignal,
                candidateRequirement: {
                  inputChars: request.context.manifest.inputChars,
                  estimatedOutputChars: request.context.manifest.estimatedOutputChars,
                  toolSchemaChars
                },
                beforeCandidateAttempt: () => {
                  const currentBudget = resolveStagedContextBudget(input.chatClient.contextWindowTokens());
                  const budgetChars = calculateStagedModelInputBudgetChars({
                    defaults: DEFAULT_CONFIG.stagedCardFlowDefaults,
                    contextBudget: {
                      contextWindowTokens: currentBudget.contextWindowTokens,
                      estimatedCharsPerToken: currentBudget.estimatedCharsPerToken,
                      toolSchemaChars
                    },
                    estimatedOutputChars: request.context.manifest.estimatedOutputChars,
                    toolSchemaChars
                  });
                  if (request.context.manifest.inputChars > budgetChars) {
                    throw new StagedCardPipelineError(
                      "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
                      "staged request no longer fits the active fallback model or unified interaction limit"
                    );
                  }
                },
                onTokenPlanWait: async (nextRetryDelayMs) => {
                  await appendTokenPlanWaitLog(nextRetryDelayMs, request);
                },
                onRequestPrepared: async (snapshot) => {
                  const requestLogStartedAt = monotonicNow();
                  const preparedCandidate = input.chatClient.currentCandidate();
                  const preparedBudget = resolveStagedContextBudget(input.chatClient.contextWindowTokens());
                  await input.batchLogger.append(
                    ["大模型请求", "ProviderBody"],
                    serializeStagedModelRequestForTaskLog({
                      manifest: request.context.manifest,
                      metadata: {
                        流程版本: input.flowVersion,
                        批次ID: input.batch.batchId,
                        阶段: request.stage,
                        供应商: preparedCandidate.providerDisplayName,
                        模型: preparedCandidate.modelId,
                        协议: snapshot.apiFormat,
                        请求URL: snapshot.url,
                        窗口ID: input.windowId,
                        窗口: input.windowLabel,
                        上下文预算来源: preparedBudget.budgetSource
                      },
                      messages: request.context.messages,
                      providerBody: snapshot.body,
                      includeDetailedBody: options.includeDetailedStagedRequestBody === true
                    })
                  );
                  const requestLogFinishedAt = monotonicNow();
                  requestLogElapsedMs = Math.max(
                    0,
                    Math.round(requestLogFinishedAt - requestLogStartedAt)
                  );
                  requestLogTotalElapsedMs += requestLogElapsedMs;
                  providerAttemptStartedAt = requestLogFinishedAt;
                },
                waitForTokenPlan: (delayMs) =>
                  waitForTokenPlanReset(input.job.id, delayMs, input.waitForRequestRetry)
              });
              break;
            } catch (error) {
              const failedCandidate = input.chatClient.currentCandidate();
              const failedSecrets = await getReportRedactionSecrets(failedCandidate.providerConfigId);
              input.batchLogger.setSecrets(failedSecrets);
              await input.batchLogger.append(["错误", "大模型请求失败"], {
                批次ID: input.batch.batchId,
                窗口ID: input.windowId,
                窗口: input.windowLabel,
                阶段: request.stage,
                供应商: failedCandidate.providerDisplayName,
                模型: failedCandidate.modelId,
                ...(request.context.manifest.candidateId === undefined
                  ? {}
                  : { 候选卡片ID: request.context.manifest.candidateId }),
                ...(request.context.manifest.mergeMode === undefined
                  ? {}
                  : { 合并模式: request.context.manifest.mergeMode }),
                ...(request.context.manifest.batchId === undefined
                  ? {}
                  : { 阶段批次ID: request.context.manifest.batchId }),
                上下文字符数: request.context.manifest.inputChars,
                ...createLlmFailureDiagnosticLogValue(error)
              });

              if (
                error instanceof StagedCardPipelineError &&
                error.code === "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED"
              ) {
                throw error;
              }

              if (isNonRetryableContextLimitFailure(error, DEFAULT_CONFIG.llmFailurePolicyDefaults)) {
                throw new StagedModelRequestError({
                  cause: error,
                  failureKind: "context_limit",
                  stage: request.stage,
                  providerConfigId: failedCandidate.providerConfigId,
                  providerDisplayName: failedCandidate.providerDisplayName,
                  modelId: failedCandidate.modelId,
                  candidateId: request.context.manifest.candidateId,
                  mergeMode: request.context.manifest.mergeMode,
                  batchId: request.context.manifest.batchId
                });
              }

              if (isSensitiveInputFailure(error, DEFAULT_CONFIG.llmFailurePolicyDefaults)) {
                throw new StagedModelRequestError({
                  cause: error,
                  failureKind: "sensitive_input",
                  stage: request.stage,
                  providerConfigId: failedCandidate.providerConfigId,
                  providerDisplayName: failedCandidate.providerDisplayName,
                  modelId: failedCandidate.modelId,
                  candidateId: request.context.manifest.candidateId,
                  mergeMode: request.context.manifest.mergeMode,
                  batchId: request.context.manifest.batchId
                });
              }

              if (!(error instanceof OpenAiCompatibleRequestError)) {
                throw error;
              }
              const tokenPlanRetryDelayMs =
                await input.chatClient.resolveTokenPlanRetryDelay(error);
              if (tokenPlanRetryDelayMs !== undefined) {
                await appendTokenPlanWaitLog(tokenPlanRetryDelayMs, request);
                await waitForTokenPlanReset(
                  input.job.id,
                  tokenPlanRetryDelayMs,
                  input.waitForRequestRetry
                );
                continue;
              }

              const classification = classifyLlmFailure(
                error,
                DEFAULT_CONFIG.llmFailurePolicyDefaults
              );
              if (!classification.retryable) {
                throw error;
              }

              const requestRetryDelayMs = Math.max(1, input.requestRetryDelayMs);
              const retryError = new Error(toSafeErrorMessage(error, failedSecrets));
              await input.batchLogger.append(["错误", "批次重试"], {
                批次ID: input.batch.batchId,
                窗口ID: input.windowId,
                ...(input.windowIndex === undefined ? {} : { 窗口序号: input.windowIndex }),
                窗口: input.windowLabel,
                阶段: request.stage,
                供应商: failedCandidate.providerDisplayName,
                模型: failedCandidate.modelId,
                错误: retryError.message,
                失败分类: classification.reason,
                下次重试延迟毫秒: requestRetryDelayMs,
                上下文字符数: request.context.manifest.inputChars
              });
              await input.onRetryableFailureLog?.({
                error: retryError,
                nextRetryDelayMs: requestRetryDelayMs,
                rateLimited: isRateLimitError(error)
              });
              await input.waitForRequestRetry(requestRetryDelayMs);
              await input.chatClient.restoreInitialCandidate("retryable_request_failure");
            }
          }
          const completionFinishedAt = monotonicNow();
          const usageDelta = mapUsage(completion.normalizedUsage);
          await input.onUsageDelta?.(usageDelta);
          await input.batchLogger.append(["大模型返回"], {
            阶段: request.stage,
            请求耗时毫秒:
              providerAttemptStartedAt === undefined
                ? undefined
                : Math.max(0, Math.round(completionFinishedAt - providerAttemptStartedAt)),
            交互总耗时毫秒: Math.max(0, Math.round(completionFinishedAt - interactionStartedAt)),
            请求日志写入耗时毫秒: requestLogElapsedMs,
            请求日志写入累计耗时毫秒: requestLogTotalElapsedMs,
            正文: redactSecrets(completion.content, secrets),
            工具调用: redactJsonValue(completion.toolCalls, secrets),
            Token使用: usageDelta
          });
          return {
            content: completion.content,
            toolCalls: completion.toolCalls.map((toolCall, index) => ({
              id: toolCall.id || `staged-${request.stage}-${index + 1}`,
              name: toolCall.name,
              arguments: toolCall.arguments
            })),
            usage: {
              promptTokens: usageDelta.inputTokens,
              completionTokens: usageDelta.outputTokens,
              totalTokens: usageDelta.totalTokens
            }
          };
        }
      }
    };
  }

  function createStagedSensitiveInputRuntimeHandling(input: {
    batchLogger: TaskTextLogger;
    chatClient: RuntimeChatClient;
    resolveAttempt?(manifest: StagedContextManifest): number;
  }): NonNullable<StagedCardPipelineInput["sensitiveInput"]> {
    return {
      isSensitiveFailure(error) {
        return error instanceof StagedModelRequestError && error.failureKind === "sensitive_input";
      },
      policy: DEFAULT_CONFIG.stagedCardFlowDefaults.sensitiveInputPolicy,
      ...(input.resolveAttempt === undefined ? {} : { resolveAttempt: input.resolveAttempt }),
      async onDecision(decision) {
        const decisionError = createStagedSensitiveInputError(decision);
        const candidate = input.chatClient.currentCandidate();
        const logValue = {
          错误代码: decisionError.code,
          阶段: decision.context.stage,
          窗口ID: decision.context.windowId,
          模板ID: decision.context.templateId,
          ...(decision.context.candidateId === undefined
            ? {}
            : { 候选卡片ID: decision.context.candidateId }),
          ...(decision.context.mergeMode === undefined
            ? {}
            : { 合并模式: decision.context.mergeMode }),
          ...(decision.context.batchId === undefined
            ? {}
            : { 阶段批次ID: decision.context.batchId }),
          输入包含原文: decision.context.containsRawNovelText,
          敏感输入作用域: decision.context.scope,
          处置: decision.action === "block" ? "block_stage" : decision.action,
          处理次数: decision.context.attempt,
          最大处理次数: decision.context.maxAttempts,
          供应商: candidate.providerDisplayName,
          模型: candidate.modelId
        };
        const tags = decision.action === "recover_window"
          ? (["错误", "输入敏感窗口触发"] as const)
          : decision.action === "skip_candidate"
            ? (["上下文", "输入敏感候选跳过"] as const)
            : (["错误", "输入敏感阶段阻塞"] as const);
        await input.batchLogger.append(tags, logValue);
      }
    };
  }

  function createStagedMergeToolExecutor(input: {
    artifacts: WindowRunArtifacts;
    batchLogger: TaskTextLogger;
    chatClient: RuntimeChatClient;
    reportRelativePath: string;
    template: TemplateDto;
  }): StagedCardPipelineInput["executeMergeTool"] {
    return async ({ toolCall, scope, prepareReceipt }: StagedCardMergeToolExecutionInput) => {
      const requestCandidate = input.chatClient.currentCandidate();
      const secrets = await getReportRedactionSecrets(requestCandidate.providerConfigId);
      input.batchLogger.setSecrets(secrets);
      await input.batchLogger.append(["工具调用", toolCall.name], {
        候选卡片ID: scope.candidateId,
        合并模式: scope.mergeMode,
        ...(scope.batchId === undefined ? {} : { 字段批次ID: scope.batchId }),
        工具调用ID: toolCall.id,
        模型原始输入: redactJsonValue(toolCall.arguments, secrets)
      });

      if (!reportCardMergeToolNames(scope.mergeMode).some((name) => name === toolCall.name)) {
        throw new ToolExecutionError(
          `staged merge does not permit ${toolCall.name} for ${scope.mergeMode}`,
          "UNKNOWN_TOOL"
        );
      }

      const reportCardChangeScope: ReportCardChangeExecutionScope = {
        ...scope,
        reportRelativePath: input.reportRelativePath
      };
      try {
        const result = await executeBuiltinFileTool(toolCall.name, toolCall.arguments, {
          projectRoot: input.artifacts.project.rootPath,
          reportsRoot: toReportsRoot(input.artifacts),
          allowedReportFileNames: [input.template.fileName],
          reportCardChangeScope,
          onReportCardChangePrepared: prepareReceipt
        });
        await input.batchLogger.append(["工具返回", toolCall.name], {
          候选卡片ID: scope.candidateId,
          合并模式: scope.mergeMode,
          ...(scope.batchId === undefined ? {} : { 字段批次ID: scope.batchId }),
          返回: redactSecrets(result, secrets)
        });
        return result;
      } catch (error) {
        await input.batchLogger.append(["工具返回", toolCall.name], {
          候选卡片ID: scope.candidateId,
          合并模式: scope.mergeMode,
          ...(scope.batchId === undefined ? {} : { 字段批次ID: scope.batchId }),
          错误: toSafeErrorMessage(error, secrets),
          错误代码: error instanceof ToolExecutionError ? error.code : undefined
        });
        throw error;
      }
    };
  }

  async function createRuntimeChatClient(input: {
    batchId?: string;
    job: WindowRunJobInput;
    onRateLimit?(): Promise<void> | void;
    taskLogger?: TaskTextLogger;
  }): Promise<RuntimeChatClient> {
    const { job } = input;
    const providerConfigs = await options.providerStore.listProviderConfigs();
    const providerPresets = getProviderPresets();
    const presetsById = new Map(providerPresets.map((preset) => [preset.id, preset]));
    const registry = createProviderRegistry({
      presets: providerPresets,
      providerConfigs
    });
    const explicitCandidate = (): ModelFallbackCandidate => {
      const { provider, modelId } = registry.resolveModelRef(
        `${job.input.providerConfigId}/${job.input.modelId}`
      );
      const model = provider.models.find((candidate) => candidate.id === modelId);

      return {
        providerConfigId: job.input.providerConfigId,
        providerDisplayName: provider.displayName,
        modelId,
        modelDisplayName: model?.displayName ?? modelId
      };
    };
    const fallbackPlan = createModelFallbackPlan(
      providerConfigs.map((providerConfig) => ({
        id: providerConfig.id,
        displayName: providerConfig.displayName,
        enabled: providerConfig.enabled,
        hasApiKey: Boolean(providerConfig.apiKeyRef),
        models: providerConfig.models.map((model) => ({
          ...model,
          fallbackPriority: presetsById
            .get(providerConfig.presetId)
            ?.models.find((presetModel) => presetModel.id === model.id)?.fallbackPriority
        }))
      })),
      job.input.providerConfigId,
      job.input.modelId,
      options.retryModels
    );
    const explicitInitialCandidate = explicitCandidate();
    const initialCandidate =
      job.input.modelSelectionMode === "auto"
        ? fallbackPlan.current() ?? explicitInitialCandidate
        : explicitInitialCandidate;
    interface FallbackSessionState {
      attemptedCandidateKeys: Set<string>;
      selectedCandidateKey?: string;
    }
    let activeAvailabilitySession: FallbackSessionState | undefined;
    let sensitiveRecoveryCause: unknown;
    let activeSensitiveRecoveryManifest: StagedContextManifest | undefined;
    let currentCandidate = initialCandidate;
    let client = createClientForCandidate(currentCandidate);
    const maxSwitches = maxAutoFallbackSwitches(fallbackPlan.candidateCount());
    const tokenPlanFailureChecks = new WeakMap<object, Promise<number | undefined>>();

    function tokenPlanWaitContext(candidate: ModelFallbackCandidate): MiniMaxTokenPlanWaitContext {
      const { provider } = registry.resolveModelRef(
        `${candidate.providerConfigId}/${candidate.modelId}`
      );
      return {
        apiKeyRef: provider.apiKeyRef,
        baseUrl: provider.baseUrl,
        modelId: candidate.modelId,
        presetId: provider.presetId,
        providerConfigId: candidate.providerConfigId
      };
    }

    function currentTokenPlanWaitContext(): MiniMaxTokenPlanWaitContext {
      return tokenPlanWaitContext(currentCandidate);
    }

    function requestOptionsForCandidate(
      candidate: ModelFallbackCandidate
    ): Record<string, unknown> | undefined {
      const { provider, modelId } = registry.resolveModelRef(
        `${candidate.providerConfigId}/${candidate.modelId}`
      );
      const requestOptions = provider.models.find((model) => model.id === modelId)?.requestOptions;
      return requestOptions ? { ...requestOptions } : undefined;
    }

    function createClientForCandidate(candidate: ModelFallbackCandidate): OpenAiCompatibleClient {
      const { provider } = registry.resolveModelRef(
        `${candidate.providerConfigId}/${candidate.modelId}`
      );

      return new OpenAiCompatibleClient(provider, llmCredentialStore, {
        fetch: options.fetch,
        attemptTimeoutMs: DEFAULT_CONFIG.llmFailurePolicyDefaults.requestAttemptTimeoutMs,
        ...(activeSensitiveRecoveryManifest === undefined
          ? {}
          : { retry: { maxAttempts: 1 } }),
        toolChoiceUnsupportedMessageFragments:
          DEFAULT_CONFIG.llmFailurePolicyDefaults.toolChoiceUnsupportedMessageFragments
      });
    }

    function contextWindowTokensForCandidate(
      candidate: ModelFallbackCandidate
    ): number | undefined {
      const { provider } = registry.resolveModelRef(
        `${candidate.providerConfigId}/${candidate.modelId}`
      );
      return provider.models.find((model) => model.id === candidate.modelId)?.contextWindow;
    }

    function candidateInputBudgetChars(
      candidate: ModelFallbackCandidate,
      request: StagedModelRequestCompatibility
    ): number {
      const budget = resolveStagedContextBudget(contextWindowTokensForCandidate(candidate));
      return calculateStagedModelInputBudgetChars({
        defaults: DEFAULT_CONFIG.stagedCardFlowDefaults,
        contextBudget: {
          contextWindowTokens: budget.contextWindowTokens,
          estimatedCharsPerToken: budget.estimatedCharsPerToken,
          toolSchemaChars: request.toolSchemaChars
        },
        estimatedOutputChars: request.estimatedOutputChars,
        toolSchemaChars: request.toolSchemaChars
      });
    }

    function candidateAcceptsRequest(
      candidate: ModelFallbackCandidate,
      request: StagedModelRequestCompatibility
    ): boolean {
      return request.inputChars <= candidateInputBudgetChars(candidate, request);
    }

    function noCompatibleRetryModelError(
      request: StagedModelRequestCompatibility
    ): StagedCardPipelineError {
      return new StagedCardPipelineError(
        "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
        `staged request requires ${request.inputChars} input characters, but no configured retry model has enough context capacity`
      );
    }

    async function applyCandidateSwitch(
      nextCandidate: ModelFallbackCandidate | undefined,
      reason: string
    ): Promise<boolean> {
      if (
        !nextCandidate ||
        modelCandidateKey(nextCandidate) === modelCandidateKey(currentCandidate)
      ) {
        return false;
      }
      const previousCandidate = currentCandidate;
      currentCandidate = nextCandidate;
      client = createClientForCandidate(currentCandidate);
      const modelSwitchLogValue = {
        ...(input.batchId ? { 批次ID: input.batchId } : {}),
        原因: reason,
        从: formatModelCandidate(previousCandidate),
        到: formatModelCandidate(currentCandidate)
      };
      await input.taskLogger?.append(["上下文", "模型切换"], modelSwitchLogValue);
      if (options.taskLogger && options.taskLogger !== input.taskLogger) {
        await options.taskLogger.append(["上下文", "模型切换"], modelSwitchLogValue);
      }
      await options.onModelCandidateChanged?.({
        jobId: job.id,
        candidate: currentCandidate
      });
      return true;
    }

    async function restoreInitialModelCandidate(reason: string): Promise<boolean> {
      activeAvailabilitySession = undefined;
      activeSensitiveRecoveryManifest = undefined;
      sensitiveRecoveryCause = undefined;
      fallbackPlan.reset();
      const switched = await applyCandidateSwitch(initialCandidate, reason);
      if (!switched) {
        client = createClientForCandidate(currentCandidate);
      }
      return switched;
    }

    async function appendSkippedCandidateLog(
      candidate: ModelFallbackCandidate,
      reason: "credential_unavailable" | "known_quota_blocked" | "context_budget_exceeded",
      details?: {
        retryDelayMs?: number;
        requiredInputChars?: number;
        budgetChars?: number;
      }
    ): Promise<void> {
      const value = {
        ...(input.batchId ? { 批次ID: input.batchId } : {}),
        候选模型: formatModelCandidate(candidate),
        跳过原因: reason,
        ...(details?.retryDelayMs === undefined
          ? {}
          : { 预计恢复等待毫秒: details.retryDelayMs }),
        ...(details?.requiredInputChars === undefined
          ? {}
          : { 请求输入字符数: details.requiredInputChars }),
        ...(details?.budgetChars === undefined
          ? {}
          : { 模型输入预算字符数: details.budgetChars })
      };
      await input.taskLogger?.append(["上下文", "候选模型跳过"], value);
      if (options.taskLogger && options.taskLogger !== input.taskLogger) {
        await options.taskLogger.append(["上下文", "候选模型跳过"], value);
      }
    }

    async function selectNextAvailableCandidate(
      state: FallbackSessionState,
      request?: StagedModelRequestCompatibility
    ): Promise<ModelFallbackCandidate | undefined> {
      for (let index = 0; index < fallbackPlan.candidateCount(); index += 1) {
        const candidate = fallbackPlan.advance();
        if (!candidate) return undefined;
        const key = modelCandidateKey(candidate);
        if (state.attemptedCandidateKeys.has(key)) continue;
        state.attemptedCandidateKeys.add(key);

        const context = tokenPlanWaitContext(candidate);
        const apiKey = context.apiKeyRef
          ? options.credentialStore.readApiKey(context.apiKeyRef)?.trim()
          : undefined;
        if (!apiKey) {
          await appendSkippedCandidateLog(candidate, "credential_unavailable");
          continue;
        }
        const retryDelayMs = options.tokenPlanWaitGate?.getRemainingDelayMs(context);
        if (retryDelayMs !== undefined) {
          await appendSkippedCandidateLog(candidate, "known_quota_blocked", { retryDelayMs });
          continue;
        }
        if (request && !candidateAcceptsRequest(candidate, request)) {
          await appendSkippedCandidateLog(candidate, "context_budget_exceeded", {
            requiredInputChars: request.inputChars,
            budgetChars: candidateInputBudgetChars(candidate, request)
          });
          continue;
        }
        state.selectedCandidateKey = key;
        return candidate;
      }
      return undefined;
    }

    return {
      currentCandidate() {
        return currentCandidate;
      },
      contextWindowTokens() {
        return contextWindowTokensForCandidate(currentCandidate);
      },
      sensitiveRecoveryManifest() {
        return activeSensitiveRecoveryManifest;
      },
      async ensureRequestCompatible(request) {
        if (candidateAcceptsRequest(currentCandidate, request)) return true;
        const state = activeAvailabilitySession ?? {
          attemptedCandidateKeys: new Set([modelCandidateKey(currentCandidate)])
        };
        state.attemptedCandidateKeys.add(modelCandidateKey(currentCandidate));
        await appendSkippedCandidateLog(currentCandidate, "context_budget_exceeded", {
          requiredInputChars: request.inputChars,
          budgetChars: candidateInputBudgetChars(currentCandidate, request)
        });
        const switched = await applyCandidateSwitch(
          await selectNextAvailableCandidate(state, request),
          "context_budget_exceeded"
        );
        if (switched) activeAvailabilitySession = state;
        return switched;
      },
      async restoreInitialCandidate(reason) {
        return restoreInitialModelCandidate(reason);
      },
      createFallbackSession() {
        const state: FallbackSessionState = activeAvailabilitySession ?? {
          attemptedCandidateKeys: new Set([modelCandidateKey(currentCandidate)])
        };
        return {
          maxSwitchesPerRetrySequence: Math.max(0, fallbackPlan.candidateCount() - 1),
          async switchToNextCandidate(reason) {
            const switched = await applyCandidateSwitch(
              await selectNextAvailableCandidate(state),
              reason
            );
            if (switched) activeAvailabilitySession = state;
            return switched;
          }
        };
      },
      async resolveTokenPlanRetryDelay(error) {
        if (typeof error === "object" && error !== null) {
          const pendingCheck = tokenPlanFailureChecks.get(error);
          if (pendingCheck) {
            tokenPlanFailureChecks.delete(error);
            return pendingCheck;
          }
        }
        const context = currentTokenPlanWaitContext();
        return (
          options.tokenPlanWaitGate?.getRemainingDelayMs(context) ??
          options.tokenPlanWaitGate?.recordFailure(context, error)
        );
      },
      async chatCompletion(chatInput) {
        if (
          activeSensitiveRecoveryManifest !== undefined &&
          stagedSensitiveRecoveryScopeKey(activeSensitiveRecoveryManifest) !==
            stagedSensitiveRecoveryScopeKey(chatInput.manifest)
        ) {
          await restoreInitialModelCandidate("sensitive_request_scope_ended");
        }
        let switchCount = 0;
        const callFallbackState: FallbackSessionState =
          activeAvailabilitySession ?? {
            attemptedCandidateKeys: new Set([modelCandidateKey(currentCandidate)])
          };
        let mandatoryFallbackActive =
          activeAvailabilitySession !== undefined || activeSensitiveRecoveryManifest !== undefined;
        for (;;) {
          if (
            chatInput.candidateRequirement &&
            !candidateAcceptsRequest(currentCandidate, chatInput.candidateRequirement)
          ) {
            callFallbackState.attemptedCandidateKeys.add(modelCandidateKey(currentCandidate));
            await appendSkippedCandidateLog(currentCandidate, "context_budget_exceeded", {
              requiredInputChars: chatInput.candidateRequirement.inputChars,
              budgetChars: candidateInputBudgetChars(
                currentCandidate,
                chatInput.candidateRequirement
              )
            });
            const switched = await applyCandidateSwitch(
              await selectNextAvailableCandidate(
                callFallbackState,
                chatInput.candidateRequirement
              ),
              "context_budget_exceeded"
            );
            if (!switched) {
              if (activeSensitiveRecoveryManifest !== undefined) throw sensitiveRecoveryCause;
              throw noCompatibleRetryModelError(chatInput.candidateRequirement);
            }
            activeAvailabilitySession = callFallbackState;
            switchCount += 1;
            continue;
          }
          const tokenPlanWaitDelayMs = options.tokenPlanWaitGate?.getRemainingDelayMs(
            currentTokenPlanWaitContext()
          );
          if (tokenPlanWaitDelayMs !== undefined) {
            if (activeSensitiveRecoveryManifest !== undefined) {
              callFallbackState.attemptedCandidateKeys.add(modelCandidateKey(currentCandidate));
              const switched = await applyCandidateSwitch(
                await selectNextAvailableCandidate(
                  callFallbackState,
                  chatInput.candidateRequirement
                ),
                "known_quota_blocked"
              );
              if (!switched) throw sensitiveRecoveryCause;
              activeAvailabilitySession = callFallbackState;
              switchCount += 1;
              continue;
            }
            await chatInput.onTokenPlanWait?.(tokenPlanWaitDelayMs);
            if (chatInput.waitForTokenPlan) {
              await chatInput.waitForTokenPlan(tokenPlanWaitDelayMs);
            } else {
              await new Promise<void>((resolve) => setTimeout(resolve, tokenPlanWaitDelayMs));
            }
            continue;
          }
          await chatInput.beforeCandidateAttempt?.();
          try {
            const result = await client.chatCompletion({
              providerId: currentCandidate.providerConfigId,
              modelId: currentCandidate.modelId,
              providerOptions: requestOptionsForCandidate(currentCandidate),
              messages: chatInput.messages,
              tools: chatInput.tools,
              toolChoice: chatInput.toolChoice,
              onRequestPrepared: chatInput.onRequestPrepared,
              signal: chatInput.signal
            });
            if (
              activeAvailabilitySession === callFallbackState &&
              callFallbackState.selectedCandidateKey === modelCandidateKey(currentCandidate) &&
              activeSensitiveRecoveryManifest === undefined
            ) {
              activeAvailabilitySession = undefined;
            }
            return result;
          } catch (error) {
            if (isRateLimitError(error)) {
              try {
                await input.onRateLimit?.();
              } catch {
                // Concurrency learning is best-effort and must not replace the provider error.
              }
            }
            const classification = classifyLlmFailure(error, DEFAULT_CONFIG.llmFailurePolicyDefaults);
            const sensitiveFailure = isSensitiveInputFailure(
              error,
              DEFAULT_CONFIG.llmFailurePolicyDefaults
            );
            if (sensitiveFailure && activeSensitiveRecoveryManifest === undefined) {
              activeSensitiveRecoveryManifest = chatInput.manifest;
              sensitiveRecoveryCause = error;
              activeAvailabilitySession = callFallbackState;
            }
            if (classification.switchable) {
              const tokenPlanFailureCheck = options.tokenPlanWaitGate?.recordFailure(
                currentTokenPlanWaitContext(),
                error
              );
              if (tokenPlanFailureCheck) {
                if (typeof error === "object" && error !== null) {
                  tokenPlanFailureChecks.set(error, tokenPlanFailureCheck);
                }
                await tokenPlanFailureCheck;
              }
            }
            if (sensitiveFailure) mandatoryFallbackActive = true;
            const sensitiveRecoveryActive = activeSensitiveRecoveryManifest !== undefined;
            const autoFallbackEnabled =
              !sensitiveFailure &&
              (sensitiveRecoveryActive ||
                ((job.input.modelSelectionMode === "auto" || mandatoryFallbackActive) &&
                  classification.switchable));
            if (
              fallbackPlan.candidateCount() === 0 ||
              (!autoFallbackEnabled && !sensitiveFailure) ||
              switchCount >= maxSwitches
            ) {
              if (sensitiveRecoveryActive) throw sensitiveRecoveryCause;
              throw error;
            }

            callFallbackState.attemptedCandidateKeys.add(modelCandidateKey(currentCandidate));
            const nextCandidate = await selectNextAvailableCandidate(
              callFallbackState,
              chatInput.candidateRequirement
            );
            const switched = await applyCandidateSwitch(
              nextCandidate,
              sensitiveFailure ? "sensitive_input" : classification.reason
            );
            if (!switched) {
              if (sensitiveRecoveryActive) throw sensitiveRecoveryCause;
              throw error;
            }
            if (sensitiveRecoveryActive) activeAvailabilitySession = callFallbackState;
            switchCount += 1;
          }
        }
      }
    };
  }

  async function createConfiguredRetrievalEngine(): Promise<ReportCardRetrievalEngine | undefined> {
    const providerConfigs = await options.providerStore.listProviderConfigs();
    const registry = createProviderRegistry({
      presets: getProviderPresets(),
      providerConfigs
    });
    const enginesBySemanticIdentity = new Map<string, ReportCardRetrievalEngine>();
    return {
      async retrieve(input) {
        const semantic = input.policy.channels.semantic;
        if (!semantic.enabled) {
          return defaultCoreReportCardRetrievalEngine.retrieve(input);
        }
        if (!semantic.providerId || !semantic.model || !semantic.dimensions) {
          return { available: false, candidates: [], channelResults: [] };
        }
        const engineKey = JSON.stringify({
          providerId: semantic.providerId,
          model: semantic.model,
          dimensions: semantic.dimensions,
          normalized: semantic.normalized,
          sendDimensions: semantic.sendDimensions,
          batchSize: semantic.batchSize,
          timeoutMs: semantic.timeoutMs
        });
        let engine = enginesBySemanticIdentity.get(engineKey);
        if (!engine) {
          let provider: ReturnType<typeof registry.getProviderDefinition>;
          try {
            provider = registry.getProviderDefinition(semantic.providerId);
          } catch {
            return { available: false, candidates: [], channelResults: [] };
          }
          if (provider.authScheme !== "bearer" || !provider.apiKeyRef) {
            return { available: false, candidates: [], channelResults: [] };
          }
          const apiKeyRef = provider.apiKeyRef;
          const embeddingClient = new OpenAiCompatibleEmbeddingClient(
            {
              providerId: provider.id,
              baseUrl: provider.baseUrl,
              model: semantic.model,
              dimensions: semantic.dimensions,
              normalized: semantic.normalized,
              sendDimensions: semantic.sendDimensions,
              batchSize: semantic.batchSize,
              timeoutMs: semantic.timeoutMs
            },
            {
              resolveApiKey: async () => llmCredentialStore.resolveApiKey(apiKeyRef)
            },
            { fetch: options.fetch }
          );
          engine = createEmbeddingReportCardRetrievalEngine({ embeddingClient });
          enginesBySemanticIdentity.set(engineKey, engine);
        }
        return engine.retrieve(input);
      }
    };
  }

  function createRuntimeInput(input: {
    artifacts: WindowRunArtifacts;
    job: WindowRunJobInput;
    candidate: ModelFallbackCandidate;
  }): JobRunInput {
    return {
      jobId: input.job.id,
      bookId: input.artifacts.book.id,
      modelId: input.candidate.modelId,
      providerConfigId: input.candidate.providerConfigId,
      templateIds: [...input.job.input.templateIds],
      windows: toJobWindowInputs(input.artifacts.runtimeWindowManifest),
      metadata: {
        rulesSnapshotPath: input.artifacts.rulesSnapshotPath
      }
    };
  }

  async function createWindowRunJobContext(input: {
    artifacts: WindowRunArtifacts;
    job: WindowRunJobInput;
    totalWindowCount: number;
  }): Promise<WindowRunJobContext> {
    const globalCoverageIndex = await loadReportCoverageIndex({
      projectRoot: input.artifacts.project.rootPath,
      relativePath: COVERAGE_INDEX_DEFAULTS.relativePath,
      corruptionStrategy: COVERAGE_INDEX_DEFAULTS.corruptionStrategy
    });
    const createRulesHash = options.createRulesSemanticHash ?? createRulesSemanticHash;
    const flowVersion = resolveFlowVersion(input.job);
    const rulesSemanticHashByTemplateId = new Map(
      input.artifacts.templates.map((template) => [
        template.id,
        createRulesSemanticHashForFlow({
          createBaseHash: createRulesHash,
          flowVersion,
          promptContractVersion: resolvePromptContractVersion(input.job),
          templates: [template]
        })
      ])
    );
    const historicalRulesSemanticHashByTemplateId = new Map(
      input.artifacts.templates.map((template) => [
        template.id,
        createRulesSemanticHashForFlow({
          createBaseHash: createRulesHash,
          flowVersion: HISTORICAL_DIRECT_COVERAGE_FLOW_VERSION,
          templates: [template]
        })
      ])
    );
    const coveragePlanByWindowId = new Map<string, WindowCoveragePlan>();
    let skippedWindowCount = 0;
    let skippedTemplateTargetCount = 0;
    let processedTemplateTargetCount = 0;
    const pendingWindowLabels: string[] = [];

    for (const manifestWindow of input.artifacts.runtimeWindowManifest.windows) {
      const coverageTargets = createWindowCoverageTargets({
        artifacts: input.artifacts,
        manifestWindow,
        rulesSemanticHashByTemplateId
      });
      const skippedCoverageTargets = input.job.input.skipAlreadyExtracted
        ? coverageTargets.filter(({ template, target }) =>
            isCoveredWithHistoricalHashFallback({
              coverageIndex: globalCoverageIndex,
              historicalRulesSemanticHash: historicalRulesSemanticHashByTemplateId.get(template.id),
              target
            })
          )
        : [];
      const skippedTemplateIds = new Set(skippedCoverageTargets.map(({ template }) => template.id));
      const templatesToProcess = input.artifacts.templates.filter(
        (template) => !skippedTemplateIds.has(template.id)
      );

      coveragePlanByWindowId.set(manifestWindow.windowId, {
        skippedCoverageTargets,
        templatesToProcess
      });
      skippedTemplateTargetCount += skippedCoverageTargets.length;
      processedTemplateTargetCount += templatesToProcess.length;

      if (templatesToProcess.length === 0) {
        skippedWindowCount += 1;
      } else {
        pendingWindowLabels.push(createWindowLabel(manifestWindow, input.totalWindowCount));
      }
    }

    return {
      globalCoverageIndex,
      rulesSemanticHashByTemplateId,
      historicalRulesSemanticHashByTemplateId,
      coverageSummary: {
        skippedWindowCount,
        processedWindowCount: input.totalWindowCount - skippedWindowCount,
        skippedTemplateTargetCount,
        processedTemplateTargetCount,
        pendingWindowLabels
      },
      coveragePlanByWindowId
    };
  }

  async function createBatchWindowRunJobContext(input: {
    artifacts: WindowRunArtifacts;
    batchCoverageRelativePath: string;
    globalCoverageIndex: ReportCoverageIndexStore;
    job: WindowRunJobInput;
    historicalRulesSemanticHashByTemplateId?: Map<string, string>;
    rulesSemanticHashByTemplateId: Map<string, string>;
    totalWindowCount: number;
  }): Promise<BatchWindowRunJobContext> {
    const batchCoverageIndex = await loadReportCoverageIndex({
      projectRoot: input.artifacts.project.rootPath,
      relativePath: input.batchCoverageRelativePath,
      corruptionStrategy: COVERAGE_INDEX_DEFAULTS.corruptionStrategy
    });
    const coveragePlanByWindowId = new Map<string, WindowCoveragePlan>();
    let skippedWindowCount = 0;
    let skippedTemplateTargetCount = 0;
    let processedTemplateTargetCount = 0;
    const pendingWindowLabels: string[] = [];

    for (const manifestWindow of input.artifacts.runtimeWindowManifest.windows) {
      const coverageTargets = createWindowCoverageTargets({
        artifacts: input.artifacts,
        manifestWindow,
        rulesSemanticHashByTemplateId: input.rulesSemanticHashByTemplateId
      });
      const skippedCoverageTargets = input.job.input.skipAlreadyExtracted
        ? coverageTargets.filter(({ template, target }) =>
            isCoveredWithHistoricalHashFallback({
              coverageIndex: input.globalCoverageIndex,
              historicalRulesSemanticHash:
                input.historicalRulesSemanticHashByTemplateId?.get(template.id),
              target
            })
          )
        : [];
      const skippedTemplateIds = new Set(skippedCoverageTargets.map(({ template }) => template.id));
      const templatesToProcess = input.artifacts.templates.filter(
        (template) => !skippedTemplateIds.has(template.id)
      );

      coveragePlanByWindowId.set(manifestWindow.windowId, {
        skippedCoverageTargets,
        templatesToProcess
      });
      skippedTemplateTargetCount += skippedCoverageTargets.length;
      processedTemplateTargetCount += templatesToProcess.length;

      if (templatesToProcess.length === 0) {
        skippedWindowCount += 1;
      } else {
        pendingWindowLabels.push(createWindowLabel(manifestWindow, input.totalWindowCount));
      }
    }

    return {
      globalCoverageIndex: input.globalCoverageIndex,
      batchCoverageIndex,
      batchCoverageRelativePath: input.batchCoverageRelativePath,
      rulesSemanticHashByTemplateId: input.rulesSemanticHashByTemplateId,
      historicalRulesSemanticHashByTemplateId: input.historicalRulesSemanticHashByTemplateId,
      coverageSummary: {
        skippedWindowCount,
        processedWindowCount: input.totalWindowCount - skippedWindowCount,
        skippedTemplateTargetCount,
        processedTemplateTargetCount,
        pendingWindowLabels
      },
      coveragePlanByWindowId
    };
  }

  function requireBatchValue<TKey, TValue>(
    map: ReadonlyMap<TKey, TValue>,
    key: TKey,
    label: string
  ): TValue {
    const value = map.get(key);
    if (value === undefined) {
      throw new Error(`Missing ${label} for batch ${String(key)}`);
    }
    return value;
  }

  function createBatchLoggerWithTestMirror(batchLogger: TaskTextLogger): TaskTextLogger {
    const mirrorLogger = options.taskLogger;
    if (!mirrorLogger || (typeof mirrorLogger.absolutePath === "string" && mirrorLogger.absolutePath.length > 0)) {
      return batchLogger;
    }

    return {
      absolutePath: batchLogger.absolutePath,
      relativePath: batchLogger.relativePath,
      simpleAbsolutePath: batchLogger.simpleAbsolutePath,
      simpleRelativePath: batchLogger.simpleRelativePath,
      async append(tags, value) {
        await batchLogger.append(tags, value);
        await mirrorLogger.append(tags, value);
      },
      setSecrets(secrets) {
        batchLogger.setSecrets(secrets);
        mirrorLogger.setSecrets(secrets);
      }
    };
  }

  async function recordBatchCoverageOutcome(input: {
    artifacts: WindowRunArtifacts;
    batchContext: BatchWindowRunJobContext;
    batchLogger: TaskTextLogger;
    manifestWindow: RuntimeWindowManifestWindow;
    outcome: CoverageOutcome;
    templateId?: string;
  }): Promise<boolean> {
    if (input.outcome.status !== "written" && input.outcome.status !== "no_update") {
      return false;
    }

    const template = input.templateId
      ? input.artifacts.templates.find((candidate) => candidate.id === input.templateId)
      : input.artifacts.templates.find((candidate) => candidate.fileName === input.outcome.outputFileName);
    if (!template) {
      return false;
    }
    const rulesSemanticHash = input.batchContext.rulesSemanticHashByTemplateId.get(template.id);
    if (!rulesSemanticHash) {
      throw new Error(`Missing rules semantic hash for template ${template.id}`);
    }

    const record = {
      ...createCoverageTarget({
        artifacts: input.artifacts,
        manifestWindow: input.manifestWindow,
        rulesSemanticHash,
        template
      }),
      status: input.outcome.status,
      updatedAt: options.clock.now()
    };
    input.batchContext.globalCoverageIndex.recordCovered(record);
    input.batchContext.batchCoverageIndex.recordCovered(record);
    await input.batchLogger.append(["上下文", "覆盖索引记录"], {
      全局索引路径: COVERAGE_INDEX_DEFAULTS.relativePath,
      批次索引路径: input.batchContext.batchCoverageRelativePath,
      输出文件: input.outcome.outputFileName,
      状态: input.outcome.status
    });
    return true;
  }

  function createParallelTemplateBatchRuntimeFacade(input: {
    initialCompletedTemplateTargetCount: number;
    initialSkippedTemplateTargetCount: number;
    job: WindowRunJobInput;
    runPipelines(): Promise<void>;
    totalTemplateTargetCount: number;
  }): {
    abortSignal: AbortSignal;
    beginWindow(): void;
    endWindow(): void;
    runtime: JobRuntime;
    sleep(ms: number): Promise<"elapsed" | "woken">;
    waitForInWindowRetry(ms: number): Promise<void>;
    waitForRunPermission(): Promise<void>;
    shouldAbort(): TemplateBatchPipelineAbortError | null;
    recordAuxiliaryUsage(usage: TokenUsage): Promise<void>;
    recordProgress(progress: TemplateBatchPipelineProcessResult): Promise<void>;
    rememberFatalStop(error: unknown): void;
    wakeAllWaiters(): void;
  } {
    const eventBus = createEventBus<JobRuntimeEvent>();
    const abortController = new AbortController();
    let state: ParallelTemplateBatchRuntimeState | undefined;
    let activeJobId: string | null = null;
    let fatalAbortError: TemplateBatchPipelineAbortError | null = null;
    let activeWindowCount = 0;
    let inWindowRetryWaitCount = 0;
    const controlWaiters = new Set<() => void>();
    const retrySleepWaiters = new Set<() => void>();
    let latestStateSnapshot: JobRuntimeState | undefined;
    let requestedStateRevision = 0;
    let persistedStateRevision = 0;
    let statePersistenceDrain: Promise<void> | undefined;
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    let didResolveSettled = false;

    function markSettled(): void {
      if (!didResolveSettled) {
        didResolveSettled = true;
        resolveSettled();
      }
    }

    function toRuntimeState(source: ParallelTemplateBatchRuntimeState): JobRuntimeState {
      return {
        jobId: source.jobId,
        status: source.status,
        completedWindowCount: source.completedTemplateTargetCount,
        totalWindowCount: source.totalTemplateTargetCount,
        skippedWindowCount: source.skippedTemplateTargetCount,
        executedWindowCount: source.executedTemplateTargetCount,
        executedWindowElapsedMs: source.executedWindowElapsedMs,
        usage: { ...source.usage },
        fee: source.fee ? { ...source.fee } : null,
        failureReason: source.failureReason,
        failureCode: source.failureCode
      };
    }

    async function emit(type: JobRuntimeEvent["type"], payload: Record<string, unknown>): Promise<void> {
      await eventBus.publish({
        type,
        payload,
        createdAt: options.clock.now()
      } as JobRuntimeEvent);
    }

    async function saveState(): Promise<void> {
      if (!state) {
        return;
      }
      latestStateSnapshot = toRuntimeState(state);
      const targetRevision = ++requestedStateRevision;
      while (persistedStateRevision < targetRevision) {
        statePersistenceDrain ??= (async () => {
          while (persistedStateRevision < requestedStateRevision) {
            const snapshot = latestStateSnapshot;
            if (!snapshot) {
              return;
            }
            const revision = requestedStateRevision;
            await options.onRuntimeState(snapshot);
            persistedStateRevision = revision;
          }
        })().finally(() => {
          statePersistenceDrain = undefined;
        });
        await statePersistenceDrain;
      }
    }

    function cloneCurrentState(): JobRuntimeState | undefined {
      return state ? toRuntimeState(state) : undefined;
    }

    function wakeWaiters(waitersToWake: Set<() => void>): void {
      const waiters = [...waitersToWake];
      waitersToWake.clear();
      for (const wake of waiters) {
        wake();
      }
    }

    function wakeControlWaiters(): void {
      wakeWaiters(controlWaiters);
    }

    function wakeRetrySleepWaiters(): void {
      wakeWaiters(retrySleepWaiters);
    }

    function wakeAllWaiters(): void {
      wakeControlWaiters();
      wakeRetrySleepWaiters();
    }

    function shouldAbort(): TemplateBatchPipelineAbortError | null {
      if (fatalAbortError) {
        return fatalAbortError;
      }
      if (state?.deleteRequested) {
        return new TemplateBatchPipelineAbortError("delete requested", "deleted");
      }
      if (state?.cancelRequested) {
        return new TemplateBatchPipelineAbortError("cancel requested", "cancelled");
      }
      return null;
    }

    function rememberFatalStop(error: unknown): void {
      fatalAbortError ??= new TemplateBatchPipelineAbortError(
        toSafeErrorMessage(error),
        "fatal_config",
        toFailureCode(error)
      );
      if (!abortController.signal.aborted) abortController.abort(fatalAbortError);
      wakeAllWaiters();
    }

    async function sleep(ms: number): Promise<"elapsed" | "woken"> {
      if (shouldAbort() || state?.pauseRequested) {
        return "woken";
      }

      return new Promise<"elapsed" | "woken">((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          retrySleepWaiters.delete(wake);
          resolve("elapsed");
        }, ms);
        const wake = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          retrySleepWaiters.delete(wake);
          resolve("woken");
        };
        retrySleepWaiters.add(wake);
      });
    }

    async function waitForRunPermission(): Promise<void> {
      if (!state) {
        return;
      }
      if (shouldAbort()) {
        return;
      }

      while (state.pauseRequested && activeWindowCount > 0 && !shouldAbort()) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            controlWaiters.delete(wake);
            resolve();
          };
          controlWaiters.add(wake);
        });
      }

      if (shouldAbort()) {
        return;
      }

      if (state.pauseRequested) {
        state.status = "paused";
        state.pauseRequested = false;
        await saveState();
        await emit("job.paused", {
          jobId: input.job.id,
          completedWindowCount: state.completedTemplateTargetCount
        });
      }

      while (state.status === "paused" && !shouldAbort()) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            controlWaiters.delete(wake);
            resolve();
          };
          controlWaiters.add(wake);
        });
      }
    }

    async function waitForInWindowRetry(ms: number): Promise<void> {
      inWindowRetryWaitCount += 1;
      try {
        await sleep(ms);

        const abortBeforePause = shouldAbort();
        if (abortBeforePause) {
          throw abortBeforePause;
        }
        if (!state?.pauseRequested) {
          return;
        }

        state.status = "paused";
        state.pauseRequested = false;
        await saveState();
        await emit("job.paused", {
          jobId: input.job.id,
          completedWindowCount: state.completedTemplateTargetCount
        });

        while (state.status === "paused" && !shouldAbort()) {
          await new Promise<void>((resolve) => {
            const wake = () => {
              controlWaiters.delete(wake);
              resolve();
            };
            controlWaiters.add(wake);
          });
        }

        const abortAfterPause = shouldAbort();
        if (abortAfterPause) {
          throw abortAfterPause;
        }
      } finally {
        inWindowRetryWaitCount = Math.max(0, inWindowRetryWaitCount - 1);
      }
    }

    async function finishTerminal(
      status: "completed" | "cancelled" | "deleted" | "failed",
      message?: string,
      failureCode?: string
    ): Promise<void> {
      if (!state) {
        return;
      }
      state.status = status;
      state.failureReason = message;
      state.failureCode = failureCode;
      await saveState();
      if (status === "completed") {
        await emit("job.completed", {
          jobId: input.job.id,
          completedWindowCount: state.completedTemplateTargetCount,
          usage: { ...state.usage },
          fee: state.fee ? { ...state.fee } : null
        });
      } else if (status === "cancelled") {
        await emit("job.cancelled", {
          jobId: input.job.id,
          completedWindowCount: state.completedTemplateTargetCount
        });
      } else if (status === "deleted") {
        await emit("job.deleted", { jobId: input.job.id });
      } else {
        await emit("job.failed", { jobId: input.job.id, message: message ?? "Job failed" });
      }
      activeJobId = null;
    }

    const runtime: JobRuntime = {
      events: eventBus,
      async startJob(runtimeInput) {
        if (activeJobId !== null) {
          return { ok: false, error: { code: "job_already_running" } };
        }

        state = {
          jobId: input.job.id,
          status: "running",
          totalTemplateTargetCount: input.totalTemplateTargetCount,
          completedTemplateTargetCount: input.initialCompletedTemplateTargetCount,
          skippedTemplateTargetCount: input.initialSkippedTemplateTargetCount,
          executedTemplateTargetCount: 0,
          executedWindowElapsedMs: 0,
          usage: { ...EMPTY_USAGE },
          fee: null,
          pauseRequested: false,
          cancelRequested: false,
          deleteRequested: false
        };
        activeJobId = input.job.id;

        try {
          await saveState();
          await emit("job.started", {
            jobId: input.job.id,
            bookId: runtimeInput.bookId,
            modelId: runtimeInput.modelId,
            templateIds: runtimeInput.templateIds,
            totalWindowCount: input.totalTemplateTargetCount
          });
          await input.runPipelines();
          const terminalAbort = shouldAbort();
          if (terminalAbort) {
            throw terminalAbort;
          }
          await finishTerminal("completed");
          return { ok: true, state: cloneCurrentState()! };
        } catch (error) {
          if (!(error instanceof TemplateBatchPipelineAbortError)) {
            // Register real failures before re-reading control state so the
            // documented fatal > delete > cancel priority is preserved even
            // for bootstrap failures outside the batch coordinator.
            rememberFatalStop(error);
          }
          // AbortSignal preserves only its first reason, while job control has
          // an explicit fatal > delete > cancel priority. Re-read current state
          // at the terminal boundary so a later higher-priority action wins.
          const effectiveError = shouldAbort() ?? error;
          if (effectiveError instanceof TemplateBatchPipelineAbortError) {
            if (effectiveError.code === "cancelled") {
              await finishTerminal("cancelled");
              return { ok: true, state: cloneCurrentState()! };
            }
            if (effectiveError.code === "deleted") {
              await finishTerminal("deleted");
              return { ok: true, state: cloneCurrentState()! };
            }
            const message = effectiveError.message || "Job failed";
            await finishTerminal("failed", message, effectiveError.failureCode);
            return {
              ok: false,
              error: {
                code: "job_failed",
                message,
                failureCode: effectiveError.failureCode
              }
            };
          }

          const message = effectiveError instanceof Error ? effectiveError.message : "Job failed";
          const failureCode = toFailureCode(effectiveError);
          await finishTerminal("failed", message, failureCode);
          return { ok: false, error: { code: "job_failed", message, failureCode } };
        } finally {
          markSettled();
        }
      },
      async pauseJob(jobId) {
        if (!state || state.jobId !== jobId) {
          return { ok: false, error: { code: "job_not_found" } };
        }
        if (state.status !== "running") {
          return { ok: false, error: { code: "invalid_job_state", currentStatus: state.status } };
        }
        state.status = "pause_requested";
        state.pauseRequested = true;
        await saveState();
        await emit("job.pause.requested", { jobId });
        wakeAllWaiters();
        return { ok: true };
      },
      async resumeJob(jobId) {
        if (!state || state.jobId !== jobId) {
          return { ok: false, error: { code: "job_not_found" } };
        }
        if (state.status !== "paused") {
          return { ok: false, error: { code: "invalid_job_state", currentStatus: state.status } };
        }
        state.status = "running";
        await saveState();
        await emit("job.resume.requested", { jobId });
        wakeAllWaiters();
        return { ok: true };
      },
      async cancelJob(jobId) {
        if (!state || state.jobId !== jobId) {
          return { ok: false, error: { code: "job_not_found" } };
        }
        if (state.status !== "running" && state.status !== "pause_requested" && state.status !== "paused") {
          return { ok: false, error: { code: "invalid_job_state", currentStatus: state.status } };
        }
        state.cancelRequested = true;
        if (!abortController.signal.aborted) {
          abortController.abort(new TemplateBatchPipelineAbortError("cancel requested", "cancelled"));
        }
        await emit("job.cancel.requested", { jobId });
        wakeAllWaiters();
        return { ok: true };
      },
      async deleteJob(jobId) {
        if (!state || state.jobId !== jobId) {
          return { ok: false, error: { code: "job_not_found" } };
        }
        if (state.status !== "running" && state.status !== "pause_requested" && state.status !== "paused") {
          return { ok: false, error: { code: "invalid_job_state", currentStatus: state.status } };
        }
        state.deleteRequested = true;
        if (!abortController.signal.aborted) {
          abortController.abort(new TemplateBatchPipelineAbortError("delete requested", "deleted"));
        }
        wakeAllWaiters();
        if (activeWindowCount === 0 || activeWindowCount === inWindowRetryWaitCount) {
          await settled;
        }
        return { ok: true };
      },
      getJobState(jobId) {
        if (!state || state.jobId !== jobId) {
          return undefined;
        }
        return cloneCurrentState();
      }
    };

    return {
      abortSignal: abortController.signal,
      beginWindow() {
        activeWindowCount += 1;
      },
      endWindow() {
        activeWindowCount = Math.max(0, activeWindowCount - 1);
        wakeControlWaiters();
      },
      runtime,
      sleep,
      waitForInWindowRetry,
      waitForRunPermission,
      shouldAbort,
      async recordAuxiliaryUsage(auxiliaryUsage) {
        if (!state) {
          return;
        }
        state.usage = addUsage(state.usage, auxiliaryUsage);
        await saveState();
      },
      async recordProgress(progress) {
        if (!state) {
          return;
        }
        const previouslyCoveredTemplateTargetCount = Math.max(
          0,
          Math.min(
            progress.previouslyCoveredTemplateTargetCount ?? 0,
            progress.completedTemplateTargetCount,
            progress.skippedTemplateTargetCount
          )
        );
        const newlyCompletedTemplateTargetCount =
          progress.completedTemplateTargetCount - previouslyCoveredTemplateTargetCount;
        const newlySkippedTemplateTargetCount =
          progress.skippedTemplateTargetCount - previouslyCoveredTemplateTargetCount;
        state.completedTemplateTargetCount += newlyCompletedTemplateTargetCount;
        state.skippedTemplateTargetCount += newlySkippedTemplateTargetCount;
        state.executedTemplateTargetCount += progress.executedTemplateTargetCount;
        state.executedWindowElapsedMs += Math.max(0, progress.executedWindowElapsedMs ?? 0);
        if (progress.usageAlreadyPersisted !== true) {
          state.usage = addUsage(state.usage, progress.usage);
        }
        await saveState();
        await emit("job.window.completed", {
          jobId: input.job.id,
          completedTemplateTargetCount: newlyCompletedTemplateTargetCount,
          skippedTemplateTargetCount: newlySkippedTemplateTargetCount,
          executedTemplateTargetCount: progress.executedTemplateTargetCount,
          usage: progress.usage,
          fee: NO_TOOL_FEE,
          skipped: progress.executedTemplateTargetCount === 0
        });
      },
      rememberFatalStop,
      wakeAllWaiters
    };
  }

  async function runStagedManifestWindowTemplateBatch(input: {
    artifacts: WindowRunArtifacts;
    batch: TemplateBatchRuntimeBatch;
    batchContext: BatchWindowRunJobContext;
    batchLogger: TaskTextLogger;
    chatClient: RuntimeChatClient;
    job: WindowRunJobInput;
    manifestWindow: RuntimeWindowManifestWindow;
    recordUsageDelta(usage: TokenUsage): Promise<void>;
    shouldAbort(): unknown;
    abortSignal: AbortSignal;
    retrievalEngine?: ReportCardRetrievalEngine;
    requestRetryDelayMs: number;
    totalWindowCount: number;
    waitForRequestRetry(delayMs: number): Promise<void>;
  }): Promise<TemplateBatchPipelineProcessResult> {
    const coveragePlan = input.batchContext.coveragePlanByWindowId.get(input.manifestWindow.windowId);
    if (!coveragePlan) {
      throw new Error(`Missing coverage plan for window ${input.manifestWindow.windowId}`);
    }

    if (coveragePlan.templatesToProcess.length === 0) {
      await input.batchLogger.append(["上下文", "覆盖索引跳过窗口"], {
        批次ID: input.batch.batchId,
        窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
        窗口文件: input.manifestWindow.fileName,
        流程版本: STAGED_CARD_FLOW_VERSION
      });
      return {
        completedTemplateTargetCount: input.batch.templates.length,
        skippedTemplateTargetCount: input.batch.templates.length,
        executedTemplateTargetCount: 0,
        previouslyCoveredTemplateTargetCount: input.batch.templates.length,
        usage: { ...EMPTY_USAGE }
      };
    }

    await options.taskLogger?.append(
      ["简要流程", "执行中"],
      createBatchBriefLogValue({
        batch: input.batch,
        manifestWindow: input.manifestWindow,
        templates: coveragePlan.templatesToProcess,
        totalWindowCount: input.totalWindowCount
      })
    );

    const rawNovelText = await readWindowText(input.artifacts.project, input.manifestWindow);
    const contextBudget = resolveStagedContextBudget(input.chatClient.contextWindowTokens());
    const reportRelativeRoot = toReportsRoot(input.artifacts);
    let coverageRecordCount = 0;
    let sensitiveSkippedTemplateCount = 0;
    let windowUsage = { ...EMPTY_USAGE };

    try {
      for (const template of coveragePlan.templatesToProcess) {
        const abort = input.shouldAbort();
        if (abort) {
          throw abort;
        }

      const promptContractVersion = resolvePromptContractVersion(input.job);
      const promptProfile = promptContractVersion === "staged-prompt-v1"
        ? buildTemplatePromptProfile({
            defaults: TEMPLATE_PROMPT_PROFILE_DEFAULTS,
            template: {
              id: template.id,
              name: template.name,
              fileName: template.fileName,
              body: template.body
            },
            templateHash: createTemplatePromptHash(template)
          })
        : undefined;
      const reportPath = path.join(reportRelativeRoot, template.fileName);
      const reportRelativePath = path.relative(input.artifacts.project.rootPath, reportPath).replace(/\\/gu, "/");
      const rulesSemanticHash = input.batchContext.rulesSemanticHashByTemplateId.get(template.id);
      if (!rulesSemanticHash) {
        throw new Error(`Missing rules semantic hash for staged template ${template.id}`);
      }
      const modelAdapter = createStagedRuntimeModelAdapter({
        abortSignal: input.abortSignal,
        batch: input.batch,
        batchLogger: input.batchLogger,
        chatClient: input.chatClient,
        contextBudget,
        flowVersion: STAGED_CARD_FLOW_VERSION,
        job: input.job,
        onUsageDelta: async (usageDelta) => {
          windowUsage = addUsage(windowUsage, usageDelta);
          await input.recordUsageDelta(usageDelta);
        },
        onTokenPlanWaitLog: ({ error, nextRetryDelayMs }) =>
          options.taskLogger?.append(
            ["简要流程", "限流"],
            createBatchBriefLogValue({
              batch: input.batch,
              error,
              manifestWindow: input.manifestWindow,
              nextRetryDelayMs,
              templates: input.batch.templates,
              totalWindowCount: input.totalWindowCount
            })
          ),
        onRetryableFailureLog: ({ error, nextRetryDelayMs, rateLimited }) =>
          options.taskLogger?.append(
            ["简要流程", rateLimited ? "限流" : "执行失败"],
            createBatchBriefLogValue({
              batch: input.batch,
              error,
              manifestWindow: input.manifestWindow,
              nextRetryDelayMs,
              templates: input.batch.templates,
              totalWindowCount: input.totalWindowCount
            })
          ),
        requestRetryDelayMs: input.requestRetryDelayMs,
        windowId: input.manifestWindow.windowId,
        windowIndex: input.manifestWindow.index + 1,
        windowLabel: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
        waitForRequestRetry: input.waitForRequestRetry
      });
      let didRegisterReport = false;
      const reportLockKey = `${input.artifacts.book.id}\u001f${template.fileName}`;
       const pipelineInput: StagedCardPipelineInput = {
        promptContractVersion,
        projectRoot: input.artifacts.project.rootPath,
        jobId: input.job.id,
        bookId: input.artifacts.book.id,
        window: {
          windowId: input.manifestWindow.windowId,
          windowHash: input.manifestWindow.windowHash,
          chapterRange: input.manifestWindow.submittedChapterRange,
          chapterTitles: [...input.manifestWindow.submittedChapterTitles],
          rawNovelText
        },
        template: {
          templateId: template.id,
          templateHash: createTemplatePromptHash(template),
          outputFileName: template.fileName,
          templateFullText: template.body,
          promptProfile: promptProfile === undefined ? "" : renderTemplatePromptProfileCard(promptProfile),
          mergeRules: promptProfile?.body ?? "",
          boundaryProfile: resolveStagedBoundaryProfile(template.fileName)
        },
        reportRelativePath,
        defaults: DEFAULT_CONFIG.stagedCardFlowDefaults,
        batching: { ...(options.stagedBatching ?? DEFAULT_STAGED_BATCHING) },
        rulesSemanticHash,
        model: modelAdapter.model,
        sensitiveInput: createStagedSensitiveInputRuntimeHandling({
          batchLogger: input.batchLogger,
          chatClient: input.chatClient
        }),
        contextWindowTokens: contextBudget.contextWindowTokens,
        estimatedCharsPerToken: contextBudget.estimatedCharsPerToken,
        toolSchemaChars: STAGED_MERGE_TOOL_SCHEMA_CHARS,
        resolveToolSchemaChars: stagedToolSchemaChars,
        resolveContextBudget: () => {
          const current = resolveStagedContextBudget(input.chatClient.contextWindowTokens());
          return {
            contextWindowTokens: current.contextWindowTokens,
            estimatedCharsPerToken: current.estimatedCharsPerToken,
            toolSchemaChars: STAGED_MERGE_TOOL_SCHEMA_CHARS
          };
        },
        now: () => options.clock.now(),
        shouldAbort: input.shouldAbort,
        abortSignal: input.abortSignal,
        retrievalEngine: input.retrievalEngine,
        withReportLock: (action) => withStagedReportWriteLock(reportLockKey, action),
        onContextManifest: async (manifest) => {
          await appendStagedContextManifest({
            batch: input.batch,
            batchLogger: input.batchLogger,
            contextBudget: resolveStagedContextBudget(input.chatClient.contextWindowTokens()),
            flowVersion: STAGED_CARD_FLOW_VERSION,
            manifest,
            outputFileName: template.fileName
          });
        },
        onReportCardIndexChanged: (event) =>
          appendReportCardIndexChangeLog({
            batchLogger: input.batchLogger,
            event
        }),
        onMergeToolParameterError: async (event) => {
          const tags = event.correctionKind === "exact_name_identity_confirmation"
            ? (["候选身份复核", event.toolName] as const)
            : (["工具参数错误", event.toolName] as const);
          const value = {
            候选卡片ID: event.candidateId,
            合并模式: event.mergeMode,
            ...(event.batchId === undefined ? {} : { 阶段批次ID: event.batchId }),
            参数错误次数: event.correctionRound,
            最大尝试次数: event.maxCorrectionRounds,
            将返回模型修正: event.willRetry,
            错误代码: event.errorCode,
            错误: event.errorMessage,
            正确参数规则: event.parameterRules
          };
          await input.batchLogger.append(tags, value);
          if (options.taskLogger && options.taskLogger.absolutePath !== input.batchLogger.absolutePath) {
            await options.taskLogger.append(tags, value);
          }
        },
        retryModelFallback: createStagedRetryModelFallback(input.chatClient),
        executeMergeTool: createStagedMergeToolExecutor({
          artifacts: input.artifacts,
          batchLogger: input.batchLogger,
          chatClient: input.chatClient,
          reportRelativePath,
          template
        }),
        onReportWritten: async () => {
          await registerTemplateOutputReport({
            artifacts: input.artifacts,
            reportFileName: template.fileName
          });
          didRegisterReport = true;
        }
      };
      const executePipeline = async (
        effectiveInput: StagedCardPipelineInput
      ): Promise<StagedCardPipelineRuntimeResult> => options.runStagedCardPipeline
        ? options.runStagedCardPipeline(effectiveInput)
        : (async () => {
            // Candidate extraction and template-scope review are report-independent
            // and can proceed before the shared formal-report lock. Both artifacts
            // are durable and are reused by the transaction below.
            const scopeReviewState = await reviewStagedCardCandidateScopes(effectiveInput);
            if (effectiveInput.promptContractVersion === "staged-prompt-v2") {
              const scopeReviewStats = summarizeStagedScopeReviews(scopeReviewState);
              const tags = ["上下文", "候选模板准入统计"] as const;
              const value = {
                批次ID: input.batch.batchId,
                窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
                窗口ID: effectiveInput.window.windowId,
                章节范围: effectiveInput.window.chapterRange,
                模板ID: template.id,
                模板: template.name,
                报告文件: template.fileName,
                提取候选数: scopeReviewStats.extracted,
                准入通过数: scopeReviewStats.accepted,
                越界拒绝数: scopeReviewStats.rejected,
                不确定数: scopeReviewStats.uncertain,
                待审核数: scopeReviewStats.pending,
                敏感跳过数: scopeReviewStats.skipped
              };
              await input.batchLogger.append(tags, value);
              if (
                options.taskLogger &&
                options.taskLogger.absolutePath !== input.batchLogger.absolutePath
              ) {
                await options.taskLogger.append(tags, value);
              }
            }
            return withStagedReportWriteLock(reportLockKey, () =>
              runStagedCardPipelineDefault({
                ...effectiveInput,
                // The runtime lock encloses every report/index operation. Avoid
                // recursively waiting on that same lock for individual mutations.
                withReportLock: async (action) => action()
              })
            );
          })();

      let result: StagedCardPipelineRuntimeResult;
      try {
        result = await executePipeline(pipelineInput);
      } catch (error) {
        if (!(error instanceof StagedSensitiveWindowRecoveryRequiredError)) {
          throw error;
        }

        const recovery = await recoverSensitiveWindowByBisection({
          batchId: input.batch.batchId,
          batchLogger: input.batchLogger,
          initialError: error,
          isSensitiveFailure: (childError) =>
            childError instanceof StagedSensitiveWindowRecoveryRequiredError,
          manifestWindow: input.manifestWindow,
          processSegment: async (segment) => {
            await input.chatClient.restoreInitialCandidate("sensitive_bisection_segment_started");
            return executePipeline({
              ...pipelineInput,
              window: {
                windowId: segment.manifestWindow.windowId,
                windowHash: segment.manifestWindow.windowHash,
                chapterRange: segment.manifestWindow.submittedChapterRange,
                chapterTitles: [...segment.manifestWindow.submittedChapterTitles],
                rawNovelText: segment.windowText
              }
            });
          },
          projectRoot: input.artifacts.project.rootPath,
          taskLogger: options.taskLogger,
          totalWindowCount: input.totalWindowCount,
          windowText: rawNovelText
        });

        if (recovery.processedSegments.length === 0) {
          sensitiveSkippedTemplateCount += 1;
          const recorded = await recordBatchCoverageOutcome({
            artifacts: input.artifacts,
            batchContext: input.batchContext,
            batchLogger: input.batchLogger,
            manifestWindow: input.manifestWindow,
            templateId: template.id,
            outcome: {
              outputFileName: template.fileName,
              status: "no_update"
            }
          });
          coverageRecordCount += recorded ? 1 : 0;
          continue;
        }
        const recoveredResults = recovery.processedSegments.map((segment) => segment.result);
        for (const recoveredResult of recoveredResults) {
          if (
            recoveredResult.status !== "completed" ||
            recoveredResult.reportIndexConsistent !== true ||
            recoveredResult.coverageOutcome === undefined
          ) {
            throw new Error(
              `staged-card-v1 sensitive bisection did not reach a coverage-safe terminal state for ${template.fileName}`
            );
          }
        }
        result = {
          status: "completed",
          reportIndexConsistent: true,
          coverageOutcome: recoveredResults.some(
            (recoveredResult) => recoveredResult.coverageOutcome === "written"
          )
            ? "written"
            : "no_update"
        };
      }

      if (
        result.status !== "completed" ||
        result.reportIndexConsistent !== true ||
        result.coverageOutcome === undefined
      ) {
        throw new Error(
          `staged-card-v1 did not reach a coverage-safe terminal state for ${template.fileName}`
        );
      }

      if (result.coverageOutcome === "written" && !didRegisterReport) {
        await registerTemplateOutputReport({
          artifacts: input.artifacts,
          reportFileName: template.fileName
        });
      }

      const recorded = await recordBatchCoverageOutcome({
        artifacts: input.artifacts,
        batchContext: input.batchContext,
        batchLogger: input.batchLogger,
        manifestWindow: input.manifestWindow,
        templateId: template.id,
        outcome: {
          outputFileName: template.fileName,
          status: result.coverageOutcome
        }
      });
      coverageRecordCount += recorded ? 1 : 0;
    }

    if (coverageRecordCount > 0) {
      const coverageSaveStartedAt = monotonicNow();
      const globalCoverageSaveStartedAt = coverageSaveStartedAt;
      await input.batchContext.globalCoverageIndex.save();
      const globalCoverageSaveFinishedAt = monotonicNow();
      await input.batchContext.batchCoverageIndex.save();
      const coverageSaveFinishedAt = monotonicNow();
      const memoryUsage = process.memoryUsage();
      await input.batchLogger.append(["性能", "覆盖索引持久化"], {
        批次ID: input.batch.batchId,
        模板: createTemplateBriefLabel(input.batch.templates),
        窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
        窗口文件: input.manifestWindow.fileName,
        章节范围: input.manifestWindow.submittedChapterRange,
        全局索引耗时毫秒: Math.max(
          0,
          Math.round(globalCoverageSaveFinishedAt - globalCoverageSaveStartedAt)
        ),
        批次索引耗时毫秒: Math.max(
          0,
          Math.round(coverageSaveFinishedAt - globalCoverageSaveFinishedAt)
        ),
        总耗时毫秒: Math.max(0, Math.round(coverageSaveFinishedAt - coverageSaveStartedAt)),
        进程RSS字节: memoryUsage.rss,
        堆已用字节: memoryUsage.heapUsed
      });
      await input.batchLogger.append(["上下文", "覆盖索引更新"], {
        批次ID: input.batch.batchId,
        全局索引路径: COVERAGE_INDEX_DEFAULTS.relativePath,
        批次索引路径: input.batchContext.batchCoverageRelativePath,
        窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
        新增或更新记录数: coverageRecordCount,
        流程版本: STAGED_CARD_FLOW_VERSION
      });
    }

    await options.taskLogger?.append(
      ["简要流程", "执行成功"],
      createBatchBriefLogValue({
        batch: input.batch,
        manifestWindow: input.manifestWindow,
        templates: coveragePlan.templatesToProcess,
        totalWindowCount: input.totalWindowCount
      })
    );
    return {
      completedTemplateTargetCount: input.batch.templates.length,
      skippedTemplateTargetCount:
        input.batch.templates.length - coveragePlan.templatesToProcess.length + sensitiveSkippedTemplateCount,
      executedTemplateTargetCount: coveragePlan.templatesToProcess.length - sensitiveSkippedTemplateCount,
      previouslyCoveredTemplateTargetCount: coveragePlan.skippedCoverageTargets.length,
      usage: windowUsage,
      usageAlreadyPersisted: true
    };
    } catch (error) {
      throw error;
    }
  }

  return {
    async runJobWindows({ artifacts, job }) {
      const retrievalEngine = await createConfiguredRetrievalEngine();
      const reportArtifacts: WindowRunArtifacts = {
        ...artifacts,
        templates: artifacts.templates.map(toFormalReportTemplate)
      };
      const templateBatches = planTemplateBatches({
        templates: reportArtifacts.templates,
        maxTemplatesPerCall: job.input.templateBatchSize
      }) as TemplateBatchRuntimeBatch[];
      const context = await createWindowRunJobContext({
        artifacts: reportArtifacts,
        job,
        totalWindowCount: reportArtifacts.runtimeWindowManifest.windows.length
      });
      await options.taskLogger?.append(["上下文", "覆盖索引预检"], {
        索引路径: COVERAGE_INDEX_DEFAULTS.relativePath,
        跳过已提取: job.input.skipAlreadyExtracted,
        窗口总数: reportArtifacts.runtimeWindowManifest.windows.length,
        已覆盖窗口数: context.coverageSummary.skippedWindowCount,
        待处理窗口数: context.coverageSummary.processedWindowCount,
        已覆盖模板目标数: context.coverageSummary.skippedTemplateTargetCount,
        待处理模板目标数: context.coverageSummary.processedTemplateTargetCount,
        待处理窗口: context.coverageSummary.pendingWindowLabels
      });

      const batchConcurrencyRamp = createAdaptiveConcurrencyRamp(
        DEFAULT_CONFIG.templateBatchConcurrencyDefaults
      );
      const initialConcurrencySnapshot = batchConcurrencyRamp.snapshot();
      await options.taskLogger?.append(["上下文", "自适应并发"], {
        状态: "启动",
        调度策略: DEFAULT_CONFIG.templateBatchConcurrencyDefaults.schedulingStrategy,
        最大领先窗口数: DEFAULT_CONFIG.templateBatchConcurrencyDefaults.maxLeadWindows,
        初始并发: initialConcurrencySnapshot.currentConcurrency,
        最大并发: initialConcurrencySnapshot.maxConcurrency,
        每完成窗口数增加一次:
          DEFAULT_CONFIG.templateBatchConcurrencyDefaults.successfulWindowsPerIncrease,
        每次增加并发:
          DEFAULT_CONFIG.templateBatchConcurrencyDefaults.increaseStep
      });
      const freezeBatchConcurrencyGrowth = async (): Promise<void> => {
        if (!batchConcurrencyRamp.freezeGrowth()) {
          return;
        }
        const snapshot = batchConcurrencyRamp.snapshot();
        await options.taskLogger?.append(["上下文", "自适应并发"], {
          状态: "限流后冻结",
          当前并发: snapshot.currentConcurrency,
          最大并发: snapshot.maxConcurrency
        });
      };

      const batchArtifactsById = new Map<string, WindowRunArtifacts>();
      const batchLoggerById = new Map<string, TaskTextLogger>();
      const batchContextById = new Map<string, BatchWindowRunJobContext>();
      const batchChatClientById = new Map<string, RuntimeChatClient>();
      const batchByTemplateId = new Map<string, TemplateBatchRuntimeBatch>();

      for (const batch of templateBatches) {
        const batchArtifacts: WindowRunArtifacts = {
          ...reportArtifacts,
          templates: batch.templates
        };
        const batchLogger = createBatchLoggerWithTestMirror(await createTaskTextLogger({
          clock: options.clock,
          jobId: job.id,
          projectRoot: reportArtifacts.project.rootPath,
          taskInfo: toTemplateBatchTaskInfo(job.id, batch.batchId),
          logDirectorySegments: toTemplateBatchLogSegments(job.id, batch.batchId),
          baseFileNamePrefix: batch.batchId,
          detailedRuntimeLogsEnabled: options.detailedRuntimeLogsEnabled ?? true
        }));
        const batchCoverageRelativePath = toTemplateBatchCoverageRelativePath(job.id, batch.batchId);
        const batchContext = await createBatchWindowRunJobContext({
          artifacts: batchArtifacts,
          batchCoverageRelativePath,
          globalCoverageIndex: context.globalCoverageIndex,
          job,
          historicalRulesSemanticHashByTemplateId:
            context.historicalRulesSemanticHashByTemplateId,
          rulesSemanticHashByTemplateId: context.rulesSemanticHashByTemplateId,
          totalWindowCount: reportArtifacts.runtimeWindowManifest.windows.length
        });
        const batchChatClient = await createRuntimeChatClient({
          batchId: batch.batchId,
          job,
          onRateLimit: freezeBatchConcurrencyGrowth,
          taskLogger: batchLogger
        });

        batchArtifactsById.set(batch.batchId, batchArtifacts);
        batchLoggerById.set(batch.batchId, batchLogger);
        batchContextById.set(batch.batchId, batchContext);
        batchChatClientById.set(batch.batchId, batchChatClient);
        for (const template of batch.templates) {
          batchByTemplateId.set(template.id, batch);
        }
      }

      const firstBatch = templateBatches[0];
      const firstChatClient = firstBatch
        ? requireBatchValue(batchChatClientById, firstBatch.batchId, "chat client")
        : await createRuntimeChatClient({
            job,
            onRateLimit: freezeBatchConcurrencyGrowth,
            taskLogger: options.taskLogger
          });
      const runtimeInput = createRuntimeInput({
        artifacts: reportArtifacts,
        job,
        candidate: firstChatClient.currentCandidate()
      });
      const pipelineWindows = runtimeInput.windows.map((window) => ({
        ...window,
        windowId: window.id
      }));
      const retryIntervalMs =
        options.templateBatchFailureRetryIntervalMs ??
        DEFAULT_CONFIG.extractionRuleDefaults.templateBatching.failureRetryIntervalMs;
      let runtimeControls: ReturnType<typeof createParallelTemplateBatchRuntimeFacade>;

      async function bootstrapCoveredReportIndexes(): Promise<void> {
        const flowVersion = STAGED_CARD_FLOW_VERSION;
        if (
          !job.input.skipAlreadyExtracted ||
          context.coverageSummary.skippedTemplateTargetCount === 0
        ) {
          return;
        }

        for (const template of reportArtifacts.templates) {
            await runtimeControls.waitForRunPermission();
            const abort = runtimeControls.shouldAbort();
            if (abort) {
              throw abort;
            }

            const batch = requireBatchValue(batchByTemplateId, template.id, "template batch");
            const batchArtifacts = requireBatchValue(batchArtifactsById, batch.batchId, "artifacts");
            const batchLogger = requireBatchValue(batchLoggerById, batch.batchId, "logger");
            const batchContext = requireBatchValue(batchContextById, batch.batchId, "context");
            const chatClient = requireBatchValue(batchChatClientById, batch.batchId, "chat client");
            const rulesSemanticHash = batchContext.rulesSemanticHashByTemplateId.get(template.id);
            if (!rulesSemanticHash) {
              throw new Error(`Missing rules semantic hash for template ${template.id}`);
            }
            const promptContractVersion = resolvePromptContractVersion(job);
            const promptProfile = promptContractVersion === "staged-prompt-v1"
              ? buildTemplatePromptProfile({
                  defaults: TEMPLATE_PROMPT_PROFILE_DEFAULTS,
                  template: {
                    id: template.id,
                    name: template.name,
                    fileName: template.fileName,
                    body: template.body
                  },
                  templateHash: createTemplatePromptHash(template)
                })
              : undefined;
            const reportPath = path.join(toReportsRoot(batchArtifacts), template.fileName);
            const reportRelativePath = path
              .relative(batchArtifacts.project.rootPath, reportPath)
              .replace(/\\/gu, "/");
            const contextBudget = resolveStagedContextBudget(chatClient.contextWindowTokens());
            const bootstrapWindowId = `staged-index-bootstrap-${template.id}`;
            const modelAdapter = createStagedRuntimeModelAdapter({
              abortSignal: runtimeControls.abortSignal,
              batch,
              batchLogger,
              chatClient,
              contextBudget,
              flowVersion,
              job,
              onUsageDelta: runtimeControls.recordAuxiliaryUsage,
              onTokenPlanWaitLog: ({ error, nextRetryDelayMs }) =>
                options.taskLogger?.append(["简要流程", "限流"], {
                  批次ID: batch.batchId,
                  模板: createTemplateBriefLabel([template]),
                  模板数量: 1,
                  窗口: "旧报告索引补建",
                  窗口文件: "无",
                  章节范围: "旧报告索引补建",
                  错误: error.message,
                  下次重试延迟毫秒: nextRetryDelayMs
                }),
              onRetryableFailureLog: ({ error, nextRetryDelayMs, rateLimited }) =>
                options.taskLogger?.append(["简要流程", rateLimited ? "限流" : "执行失败"], {
                  批次ID: batch.batchId,
                  模板: createTemplateBriefLabel([template]),
                  模板数量: 1,
                  窗口: "旧报告索引补建",
                  窗口文件: "无",
                  章节范围: "旧报告索引补建",
                  错误: error.message,
                  下次重试延迟毫秒: nextRetryDelayMs
                }),
              requestRetryDelayMs: retryIntervalMs,
              windowId: bootstrapWindowId,
              windowLabel: "旧报告索引补建",
              waitForRequestRetry: runtimeControls.waitForInWindowRetry
            });
            try {
              const result = await ensureStagedCardReportIndex({
                promptContractVersion,
                projectRoot: batchArtifacts.project.rootPath,
                jobId: job.id,
                bookId: batchArtifacts.book.id,
                window: {
                  windowId: bootstrapWindowId,
                  windowHash: sha256Json({
                    flowVersion,
                    purpose: "report-card-index-bootstrap",
                    templateId: template.id
                  }),
                  chapterRange: "旧报告索引补建",
                  chapterTitles: [],
                  rawNovelText: ""
                },
                template: {
                  templateId: template.id,
                  templateHash: createTemplatePromptHash(template),
                  outputFileName: template.fileName,
                  templateFullText: template.body,
                  promptProfile: promptProfile === undefined ? "" : renderTemplatePromptProfileCard(promptProfile),
                  mergeRules: promptProfile?.body ?? "",
                  boundaryProfile: resolveStagedBoundaryProfile(template.fileName)
                },
                reportRelativePath,
                defaults: DEFAULT_CONFIG.stagedCardFlowDefaults,
                batching: { ...(options.stagedBatching ?? DEFAULT_STAGED_BATCHING) },
                rulesSemanticHash,
                model: modelAdapter.model,
                retryModelFallback: createStagedRetryModelFallback(chatClient),
                sensitiveInput: createStagedSensitiveInputRuntimeHandling({
                  batchLogger,
                  chatClient
                }),
                contextWindowTokens: contextBudget.contextWindowTokens,
                estimatedCharsPerToken: contextBudget.estimatedCharsPerToken,
                toolSchemaChars: STAGED_MERGE_TOOL_SCHEMA_CHARS,
                resolveToolSchemaChars: stagedToolSchemaChars,
                resolveContextBudget: () => {
                  const current = resolveStagedContextBudget(chatClient.contextWindowTokens());
                  return {
                    contextWindowTokens: current.contextWindowTokens,
                    estimatedCharsPerToken: current.estimatedCharsPerToken,
                    toolSchemaChars: STAGED_MERGE_TOOL_SCHEMA_CHARS
                  };
                },
                now: () => options.clock.now(),
                shouldAbort: runtimeControls.shouldAbort,
                onContextManifest: (manifest) =>
                  appendStagedContextManifest({
                    batch,
                    batchLogger,
                    contextBudget: resolveStagedContextBudget(chatClient.contextWindowTokens()),
                    flowVersion,
                    manifest,
                    outputFileName: template.fileName
                  }),
                onReportCardIndexChanged: (event) =>
                  appendReportCardIndexChangeLog({
                    batchLogger,
                    event
                  })
              });
              if (result.changeKind === "none") {
                await batchLogger.append(
                  ["上下文", "历史报告卡索引补建"],
                  {
                    模板ID: template.id,
                    输出文件: template.fileName,
                    状态: result.status,
                    流程版本: flowVersion
                  }
                );
              }
            } catch (error) {
              if (
                error instanceof StagedCardPipelineError &&
                error.code === "REPORT_CARD_INDEX_BOOTSTRAP_FAILED"
              ) {
                await batchLogger.append(["错误", "报告卡索引补建失败"], {
                  代码: "INDEX_BOOTSTRAP_FAILED",
                  模板ID: template.id,
                  输出文件: template.fileName,
                  错误: toSafeErrorMessage(error),
                  流程版本: flowVersion
                });
                throw error;
              }
              throw error;
            } finally {
              await chatClient.restoreInitialCandidate("bootstrap_scope_ended");
            }
        }
      }

      runtimeControls = createParallelTemplateBatchRuntimeFacade({
        initialCompletedTemplateTargetCount: context.coverageSummary.skippedTemplateTargetCount,
        initialSkippedTemplateTargetCount: context.coverageSummary.skippedTemplateTargetCount,
        job,
        totalTemplateTargetCount: runtimeInput.windows.length * reportArtifacts.templates.length,
        async runPipelines() {
          await bootstrapCoveredReportIndexes();
          await runTemplateBatchPipelines({
            batches: templateBatches,
            windows: pipelineWindows,
            retryIntervalMs,
            concurrencyRamp: batchConcurrencyRamp,
            schedulingStrategy:
              DEFAULT_CONFIG.templateBatchConcurrencyDefaults.schedulingStrategy,
            maxLeadWindows: DEFAULT_CONFIG.templateBatchConcurrencyDefaults.maxLeadWindows,
            now: monotonicNow,
            async onConcurrencyChanged(snapshot) {
              await options.taskLogger?.append(["上下文", "自适应并发"], {
                状态: "逐步增加",
                当前并发: snapshot.currentConcurrency,
                最大并发: snapshot.maxConcurrency
              });
            },
            sleep: runtimeControls.sleep,
            onFatalStop: runtimeControls.rememberFatalStop,
            waitForRunPermission: runtimeControls.waitForRunPermission,
            shouldAbort: runtimeControls.shouldAbort,
            async processWindow({ batch, window, windowIndex }) {
              const manifestWindow = getWindowMetadata(window);
              const batchArtifacts = requireBatchValue(batchArtifactsById, batch.batchId, "artifacts");
              const batchLogger = requireBatchValue(batchLoggerById, batch.batchId, "logger");
              const batchContext = requireBatchValue(batchContextById, batch.batchId, "context");
              const batchChatClient = requireBatchValue(batchChatClientById, batch.batchId, "chat client");
              const windowStartedAt = monotonicNow();
              const tokenPlanWaitElapsedAtWindowStart = getTokenPlanWaitElapsedMs(
                job.id,
                windowStartedAt
              );

              runtimeControls.beginWindow();
              try {
                const result = await runStagedManifestWindowTemplateBatch({
                  artifacts: batchArtifacts,
                  batch,
                  batchContext,
                  batchLogger,
                  chatClient: batchChatClient,
                  job,
                  manifestWindow,
                  recordUsageDelta: runtimeControls.recordAuxiliaryUsage,
                  shouldAbort: runtimeControls.shouldAbort,
                  abortSignal: runtimeControls.abortSignal,
                  retrievalEngine,
                  requestRetryDelayMs: retryIntervalMs,
                  totalWindowCount: runtimeInput.windows.length,
                  waitForRequestRetry: runtimeControls.waitForInWindowRetry
                });
                const windowEndedAt = monotonicNow();
                const tokenPlanWaitElapsedDuringWindow = Math.max(
                  0,
                  getTokenPlanWaitElapsedMs(job.id, windowEndedAt) -
                    tokenPlanWaitElapsedAtWindowStart
                );
                return {
                  ...result,
                  executedWindowElapsedMs:
                    result.executedTemplateTargetCount > 0
                      ? Math.max(
                          0,
                          windowEndedAt - windowStartedAt - tokenPlanWaitElapsedDuringWindow
                        )
                      : 0
                };
              } catch (error) {
                if (error instanceof TemplateBatchPipelineAbortError) {
                  throw error;
                }
                if (
                  error instanceof StagedModelRequestError &&
                  error.failureKind === "context_limit"
                ) {
                  await options.taskLogger?.append(
                    ["简要流程", "执行失败"],
                    createBatchBriefLogValue({
                      batch,
                      error,
                      manifestWindow,
                      templates: batch.templates,
                      totalWindowCount: runtimeInput.windows.length
                    })
                  );
                  runtimeControls.rememberFatalStop(error);
                  throw new TemplateBatchPipelineAbortError(error.message, "fatal_config");
                }
                if (error instanceof StagedModelRequestError) {
                  throw error;
                }
                if (error instanceof OpenAiCompatibleRequestError) {
                  throw error;
                }
                await options.taskLogger?.append(
                  ["简要流程", "执行失败"],
                  createBatchBriefLogValue({
                    batch,
                    error,
                    manifestWindow,
                    templates: batch.templates,
                    totalWindowCount: runtimeInput.windows.length
                  })
                );
                runtimeControls.rememberFatalStop(error);
                throw new TemplateBatchPipelineAbortError(toSafeErrorMessage(error), "fatal_config");
              } finally {
                try {
                  await batchChatClient.restoreInitialCandidate("window_scope_ended");
                } finally {
                  runtimeControls.endWindow();
                }
              }
            },
            async onProgress({
              completedTemplateTargetCount,
              skippedTemplateTargetCount,
              executedTemplateTargetCount,
              previouslyCoveredTemplateTargetCount,
              executedWindowElapsedMs,
              usage,
              usageAlreadyPersisted
            }) {
              await runtimeControls.recordProgress({
                completedTemplateTargetCount,
                skippedTemplateTargetCount,
                executedTemplateTargetCount,
                previouslyCoveredTemplateTargetCount,
                executedWindowElapsedMs,
                usage,
                usageAlreadyPersisted
              });
            },
            async onBatchFailure({ batch, window, windowIndex, error, nextRetryDelayMs }) {
              const batchLogger = requireBatchValue(batchLoggerById, batch.batchId, "logger");
              const manifestWindow = getWindowMetadata(window);
              await batchLogger.append(["错误", "批次重试"], {
                批次ID: batch.batchId,
                窗口ID: window.windowId,
                窗口序号: windowIndex + 1,
                错误: toSafeErrorMessage(error),
                下次重试延迟毫秒: nextRetryDelayMs
              });
              await options.taskLogger?.append(
                ["简要流程", isRateLimitError(error) ? "限流" : "执行失败"],
                createBatchBriefLogValue({
                  batch,
                  error,
                  manifestWindow,
                  nextRetryDelayMs,
                  templates: batch.templates,
                  totalWindowCount: runtimeInput.windows.length
                })
              );
            },
            async onRetryWaitCompleted({
              batch,
              window,
              windowIndex,
              retryDelayMs,
              sleepResult,
              actualWaitMs,
              wakeDelayMs
            }) {
              const batchLogger = requireBatchValue(batchLoggerById, batch.batchId, "logger");
              await batchLogger.append(["错误", "批次重试唤醒"], {
                批次ID: batch.batchId,
                窗口ID: window.windowId,
                窗口序号: windowIndex + 1,
                计划等待毫秒: retryDelayMs,
                实际等待毫秒: actualWaitMs,
                唤醒延迟毫秒: wakeDelayMs,
                唤醒原因: sleepResult === "elapsed" ? "定时器到期" : "运行状态变化"
              });
            }
          });
        }
      });

      await options.onRuntimeCreated?.({ jobId: job.id, runtime: runtimeControls.runtime });
      try {
        return await runtimeControls.runtime.startJob(runtimeInput);
      } finally {
        try {
          await options.onRuntimeSettled?.({ jobId: job.id, runtime: runtimeControls.runtime });
        } finally {
          tokenPlanWaitStateByJobId.delete(job.id);
        }
      }
    }
  };
}
