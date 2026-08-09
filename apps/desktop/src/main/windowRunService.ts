import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LEGACY_DIRECT_FLOW_VERSION,
  STAGED_CARD_FLOW_VERSION,
  getDefaultConfig,
  getProviderPresets,
  type ExtractionFlowVersion,
  type StagedCardBoundaryProfile,
  type StagedCardFlowDefaults
} from "@novel-extractor/config";
import type { Book, Clock, IdGenerator, Project, ReportAsset } from "@novel-extractor/domain";
import {
  buildTemplatePromptProfile,
  renderTemplatePromptProfileCard,
  type TemplatePromptProfile
} from "@novel-extractor/extraction/templatePromptProfile";
import { parseChapters } from "@novel-extractor/extraction/chapterParser";
import {
  createEventBus,
  type FeeAmount,
  type JobLlmClient,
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
  OpenAiCompatibleClient,
  OpenAiCompatibleRequestError,
  toToolDefinition,
  type ChatCompletionMessage,
  type ChatCompletionRequestToolCall,
  type ChatCompletionResult,
  type CredentialStore as LlmCredentialStore,
  type FetchLike,
  type PreparedChatCompletionRequest,
  type ToolCall,
  type ToolCallArguments,
  type ToolDefinition
} from "@novel-extractor/llm";
import type { RuntimeWindowManifest, RuntimeWindowManifestWindow } from "@novel-extractor/extraction/runtimeWindows";
import {
  BashJobManager,
  executeBuiltinFileTool,
  getEnabledToolDefinitions,
  normalizeToolArgumentsForSchema,
  parseConcatenatedJsonObjectString,
  reportCardMergeToolNames,
  ToolExecutionError,
  validateToolArguments,
  type BashTeardownResult,
  type ReportCardChangeExecutionScope
} from "@novel-extractor/tools";
import type { TemplateDto } from "../shared/ipcTypes";
import { createBatchOutcomeTracker, type BatchOutcome, type BatchOutcomeTracker } from "./batchOutcomeTracker";
import { redactSecrets, type MemoryCredentialStore } from "./credentials";
import {
  createModelFallbackPlan,
  type ModelFallbackCandidate
} from "./modelFallbackPlan";
import type {
  MiniMaxTokenPlanWaitContext,
  MiniMaxTokenPlanWaitGate
} from "./minimaxTokenPlanWaitGate";
import type { MainProviderStore } from "./providerStore";
import {
  loadReportCoverageIndex,
  type CoverageOutcomeStatus,
  type ReportCoverageIndexStore,
  type ReportCoverageTarget
} from "./reportCoverageIndex";
import {
  classifyLlmFailure,
  isSensitiveInputFailure,
  isNonRetryableContextLimitFailure
} from "./llmFailureClassification";
import { planTemplateBatches } from "./templateBatchPlanner";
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
  replaceWindowTextReferencesForTaskLog,
  serializeModelRequestForTaskLog,
  serializeStagedModelRequestForTaskLog,
  type TaskTextLogger
} from "./taskTextLogger";
import type { StagedContextManifest } from "./stagedCardPrompts";
import { StagedModelRequestError } from "./stagedModelRequestError";
import {
  createStagedSensitiveInputError,
  StagedSensitiveWindowRecoveryRequiredError
} from "./stagedSensitiveRecovery";
import {
  calculateStagedModelInputBudgetChars,
  ensureStagedCardReportIndex,
  extractStagedCardArtifact,
  runStagedCardPipeline as runStagedCardPipelineDefault,
  StagedCardPipelineError,
  type StagedCardMergeToolExecutionInput,
  type StagedCardPipelineInput,
  type StagedCardPipelineModelRequest,
  type StagedCardPipelineModelResponse,
  type StagedCardPipelineResult,
  type StagedCardReportIndexChangeEvent
} from "./stagedCardPipeline";
import {
  BASH_TOOL_SCOPE_DENIED_MESSAGE,
  classifyToolLoopRoundReason,
  classifyToolExecutionError,
  fingerprintRecoverableToolError,
  READ_TOOL_SCOPE_DENIED_MESSAGE,
  TOOL_LOOP_ROUND_REASON_LABELS,
  type ToolErrorClassification,
  type ToolLoopRoundReason
} from "./toolErrorClassification";

interface WindowRunJobInput {
  id: string;
  bookId: string;
  /**
   * Older persisted jobs predate the flow snapshot.  Keep this optional at
   * the service boundary so they continue through the legacy path.
   */
  flowVersion?: ExtractionFlowVersion;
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
    flowVersion?: ExtractionFlowVersion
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
  registerReport(input: { path: string; report: ReportAsset }): Promise<void> | void;
  /** Allows a runtime integration test to replace the pure staged coordinator. */
  runStagedCardPipeline?: StagedCardPipelineRunner;
  /** Includes staged messages/provider bodies in task logs; compact manifests remain the default. */
  includeDetailedStagedRequestBody?: boolean;
  taskLogger?: TaskTextLogger;
  enabledToolNames?: readonly string[];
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
const TOOL_LOOP_DEFAULTS = DEFAULT_CONFIG.toolLoopDefaults;
const TEMPLATE_PROMPT_PROFILE_DEFAULTS = DEFAULT_CONFIG.templatePromptProfileDefaults;
const COVERAGE_INDEX_DEFAULTS = DEFAULT_CONFIG.coverageIndexDefaults;
const DEFAULT_ENABLED_TOOL_NAMES = TOOL_LOOP_DEFAULTS.enabledToolNames;
const EMPTY_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cacheHitTokens: 0,
  cacheMissTokens: 0
};
const MARK_NO_UPDATE_TOOL_NAME = "mark_no_update";
const READ_REPORT_EXCERPT_TOOL_NAME = "read_report_excerpt";
const UPSERT_REPORT_SECTION_TOOL_NAME = "upsert_report_section";
const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const FORMAL_REPORT_FILE_NAME_PREFIX = "[报告]";
const NO_TOOL_PROTOCOL_ERROR_MESSAGE =
  "tool loop 协议错误：无工具调用时必须返回 NO_UPDATE，或先通过写工具成功写入报告。";
const TOOL_CORRECTION_FORMAT_EXAMPLES =
  TOOL_LOOP_DEFAULTS.recoverableToolErrorHints.tool_schema_invalid_arguments;
const NO_TOOL_PROTOCOL_CORRECTION_MESSAGE =
  "上一轮没有调用任何工具，也没有成功写入报告，最终文本不是精确的 NO_UPDATE。\n" +
  "如果本窗口没有可写入的新信息，必须精确返回 NO_UPDATE；如果有可写入内容，必须先调用写工具写入正式报告。\n" +
  TOOL_CORRECTION_FORMAT_EXAMPLES;
const BATCH_OUTCOME_CORRECTION_PREFIX = "上一轮尚未为本批次所有选中模板提供处理结果";
const WRITE_FILE_EXISTING_REPORT_MESSAGE =
  "已有报告不能用 write_file 直接覆盖；请先用 grep 定位关键词或字段，再用 read_file 的 offset/limit 读取命中附近上下文，最后用 edit_file 或 multi_edit 精确修改。";
const UPSERT_EXISTING_REPORT_MESSAGE =
  "已有报告不能直接更新字段；请先用 read_report_excerpt 按卡片名和字段名读取目标字段块，再用 upsert_report_section 替换同一字段。";
const OVERSIZED_REPORT_READ_MESSAGE =
  "已选旧报告过大，不能直接整读。请先用 grep 定位关键词或字段，再用 read_file 的 offset/limit 分页读取需要修改的上下文。";
const OVERSIZED_REPORT_READ_HINT =
  "不要整读旧报告；先用 grep 定位关键词或字段，再按 offset + limit 分页读取需要修改的片段，确认 old_string 唯一后用 edit_file 或 multi_edit 修改。";
const WRITE_FILE_LOSSY_REWRITE_MESSAGE =
  "不能覆盖丢失既有内容，需要使用 edit_file/multi_edit 或包含完整旧内容。";
const REPORT_CONTENT_INTERNAL_METADATA_MESSAGE = "报告正文不得包含内部运行路径或流程性元数据。";
const REPORT_CONTENT_INTERNAL_METADATA_HINT =
  "请把资料来源、参考范围等公开元数据改写为窗口编号/章节范围、章节名或原文范围；不要写 runs/job、assets/books、本机绝对路径、AppData 项目路径或后续窗口等流程性措辞。";
const REPORT_CONTENT_WINDOW_FILE_IDENTIFIER_MESSAGE =
  "报告正文不得包含运行窗口文件名或内部窗口标识。";
const REPORT_CONTENT_WINDOW_FILE_IDENTIFIER_HINT =
  "请把 window-0001 等运行窗口文件名改写为“窗口 1（第1-2章）”、章节范围、章节名或原文范围；不要把运行窗口文件名写入最终 Markdown。";
const REPORT_CONTENT_DRAFT_OR_TEMPLATE_STATUS_MESSAGE = "报告正文不得包含模板或草案状态。";
const REPORT_CONTENT_DRAFT_OR_TEMPLATE_STATUS_HINT =
  "请把“状态：草案”或“状态：模板”改为“状态：原文已复核”“状态：已抽取”等非草案状态，或删除该状态行。";
const REPORT_CONTENT_INTERNAL_METADATA_PATTERNS: ReadonlyArray<{
  label: string;
  pattern: RegExp;
}> = [
  { label: "runs/job", pattern: /\bruns[\\/]+job-[^`)\]\s]*/iu },
  { label: "runs/<jobId>/windows", pattern: /\bruns[\\/]+[^\\/`)\]\s]+[\\/]+windows\b/iu },
  { label: "assets/books", pattern: /\bassets[\\/]+books[\\/]/iu },
  { label: "Windows 绝对路径", pattern: /[A-Za-z]:[\\/]/u },
  { label: "AppData 项目路径", pattern: /AppData[\\/]+Roaming[\\/]+@novel-extractor/iu },
  { label: "后续窗口", pattern: /后续窗口/u }
];
const REPORT_CONTENT_WINDOW_FILE_IDENTIFIER_PATTERN = /\bwindow-\d{4}\b/iu;
const REPORT_CONTENT_DRAFT_OR_TEMPLATE_STATUS_PATTERN = /状态：\s*(?:草案|模板)/u;
const stagedReportLocksByKey = new Map<string, Promise<void>>();

interface BashSandbox {
  env: NodeJS.ProcessEnv;
  parentRoot: string;
  reportsRoot: string;
}

export type ReportInventoryItem = {
  outputFileName: string;
  exists: boolean;
  source: "selected_template";
};

type WindowCoverageTarget = {
  template: TemplateDto;
  target: ReportCoverageTarget;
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
  legacyRulesSemanticHashByTemplateId?: Map<string, string>;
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
  pauseRequested: boolean;
  cancelRequested: boolean;
  deleteRequested: boolean;
}

interface RuntimeChatClient {
  chatCompletion(input: {
    messages: ChatCompletionMessage[];
    tools: ToolDefinition[];
    beforeCandidateAttempt?: () => void | Promise<void>;
    onRequestPrepared?: (snapshot: PreparedChatCompletionRequest) => void | Promise<void>;
    onTokenPlanWait?: (delayMs: number) => void | Promise<void>;
    waitForTokenPlan?: (delayMs: number) => Promise<void>;
  }): Promise<ChatCompletionResult>;
  currentCandidate(): ModelFallbackCandidate;
  contextWindowTokens(): number | undefined;
  resolveTokenPlanRetryDelay(error: unknown): Promise<number | undefined>;
}

interface SensitiveWindowChapterProbe {
  chapterIndex: number;
  identifier: string;
  text: string;
  title: string;
}

interface SensitiveWindowRecoveryResult {
  claimProbeUsage(): TokenUsage;
  manifestWindow: RuntimeWindowManifestWindow;
  remainingContextChapterCount: number;
  remainingSubmittedChapterCount: number;
  skippedChapterIdentifiers: string[];
  windowText: string;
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

function formatToolValidationErrors(errors: readonly { path: string; message: string }[]): string {
  return errors.map((error) => `${error.path} ${error.message}`).join("; ");
}

function toPromptDate(timestamp: string): string {
  return timestamp.match(/^\d{4}-\d{2}-\d{2}/u)?.[0] ?? timestamp;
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

function toFormalReportFileName(templateFileName: string): string {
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

function createRulesSemanticHash(templates: readonly TemplateDto[]): string {
  return sha256Json({
    toolLoopSystemInstruction: TOOL_LOOP_DEFAULTS.systemInstruction,
    toolLoopWindowInstructionLines: TOOL_LOOP_DEFAULTS.windowInstructionLines,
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

const STAGED_MERGE_TOOL_SCHEMA_CHARS = Math.max(
  ...Object.values(DEFAULT_CONFIG.stagedCardFlowDefaults.stageToolNames.merge).map((names) =>
    Array.from(
      JSON.stringify(
        getEnabledToolDefinitions([...names], STAGED_CARD_TOOL_SCHEMA_OPTIONS).map(toLlmToolDefinition)
      )
    ).length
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
  return job.flowVersion ?? LEGACY_DIRECT_FLOW_VERSION;
}

function createStagedRulesSemanticHash(baseHash: string): string {
  return sha256Json({
    baseHash,
    flowVersion: STAGED_CARD_FLOW_VERSION,
    stagePromptRules: STAGED_CARD_COVERAGE_HASH_COMPATIBILITY_PROMPT_CONTRACT,
    stagedCardFlowDefaults: STAGED_CARD_COVERAGE_HASH_COMPATIBILITY_DEFAULTS
  });
}

function createRulesSemanticHashForFlow(input: {
  createBaseHash: (templates: readonly TemplateDto[], flowVersion?: ExtractionFlowVersion) => string;
  flowVersion: ExtractionFlowVersion;
  templates: readonly TemplateDto[];
}): string {
  const baseHash = input.createBaseHash(input.templates, input.flowVersion);
  return input.flowVersion === STAGED_CARD_FLOW_VERSION
    ? createStagedRulesSemanticHash(baseHash)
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

function renderSensitiveChapterProbeText(title: string, content: string): string {
  return content.length > 0 ? `# ${title}\n\n${content}` : `# ${title}`;
}

function parseWindowChaptersForSensitiveProbe(input: {
  manifestWindow: RuntimeWindowManifestWindow;
  windowText: string;
}): SensitiveWindowChapterProbe[] {
  const chapters = parseChapters(input.windowText);
  const expectedTitles = input.manifestWindow.contextChapterTitles;
  const titlesMatch =
    chapters.length === expectedTitles.length &&
    chapters.every((chapter, index) => chapter.title === expectedTitles[index]);
  if (!titlesMatch) {
    throw new Error(
      `窗口 ${input.manifestWindow.windowId} 逐章探测前解析结果与窗口清单不一致，无法安全隔离敏感章节。`
    );
  }

  return chapters.map((chapter) => ({
    chapterIndex: chapter.index,
    identifier: toSensitiveChapterIdentifier(chapter.title),
    text: renderSensitiveChapterProbeText(chapter.title, chapter.content),
    title: chapter.title
  }));
}

function toFilteredChapterRange(titles: readonly string[]): string {
  if (titles.length === 0) {
    return "无";
  }
  return titles.map(toSensitiveChapterIdentifier).join(",");
}

function createSensitiveFilteredWindow(input: {
  chapters: readonly SensitiveWindowChapterProbe[];
  manifestWindow: RuntimeWindowManifestWindow;
  sensitiveChapterIndexes: ReadonlySet<number>;
}): Omit<SensitiveWindowRecoveryResult, "claimProbeUsage"> {
  const remainingChapters = input.chapters.filter(
    (chapter) => !input.sensitiveChapterIndexes.has(chapter.chapterIndex)
  );
  const skippedChapters = input.chapters.filter((chapter) =>
    input.sensitiveChapterIndexes.has(chapter.chapterIndex)
  );
  const skippedTitleSet = new Set(skippedChapters.map((chapter) => chapter.title));
  const remainingSubmittedChapterTitles = input.manifestWindow.submittedChapterTitles.filter(
    (title) => !skippedTitleSet.has(title)
  );
  const windowText = remainingChapters.map((chapter) => chapter.text).join("\n\n");
  const filteredHash = createHash("sha256").update(windowText).digest("hex");
  const extension = path.posix.extname(input.manifestWindow.fileName) || ".txt";
  const baseName = path.posix.basename(input.manifestWindow.fileName, extension);
  const fileName = `${baseName}.sensitive-filtered-${filteredHash.slice(0, 12)}${extension}`;
  const normalizedTextPath = input.manifestWindow.textPath.replace(/\\/gu, "/");
  const textPath = path.posix.join(path.posix.dirname(normalizedTextPath), fileName);

  return {
    manifestWindow: {
      ...input.manifestWindow,
      fileName,
      textPath,
      windowHash: filteredHash,
      contextChapterRange: toFilteredChapterRange(remainingChapters.map((chapter) => chapter.title)),
      submittedChapterRange: toFilteredChapterRange(remainingSubmittedChapterTitles),
      contextChapterTitles: remainingChapters.map((chapter) => chapter.title),
      submittedChapterTitles: remainingSubmittedChapterTitles,
      characterCount: windowText.length
    },
    remainingContextChapterCount: remainingChapters.length,
    remainingSubmittedChapterCount: remainingSubmittedChapterTitles.length,
    skippedChapterIdentifiers: skippedChapters.map((chapter) => chapter.identifier),
    windowText
  };
}

function createAllSensitiveNoUpdateResult(
  templates: readonly TemplateDto[],
  usage: TokenUsage
): { content: string; outcomes: BatchOutcome[]; usage: TokenUsage } {
  const tracker = createBatchOutcomeTracker(
    templates.map((template) => ({
      templateId: template.id,
      templateName: template.name,
      outputFileName: template.fileName
    }))
  );
  tracker.recordBatchNoUpdate("当前窗口的提交章节均因输入敏感被跳过");
  return {
    content: "NO_UPDATE",
    outcomes: tracker.outcomes(),
    usage
  };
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

function isCoveredWithLegacyFlowFallback(input: {
  coverageIndex: ReportCoverageIndexStore;
  legacyRulesSemanticHash?: string;
  target: ReportCoverageTarget;
}): boolean {
  if (input.coverageIndex.isCovered(input.target)) {
    return true;
  }
  if (
    !input.legacyRulesSemanticHash ||
    input.legacyRulesSemanticHash === input.target.rulesSemanticHash
  ) {
    return false;
  }
  return input.coverageIndex.isCovered({
    ...input.target,
    rulesSemanticHash: input.legacyRulesSemanticHash
  });
}

function buildTemplatePromptProfiles(templates: readonly TemplateDto[]): TemplatePromptProfile[] {
  return templates.map((template) =>
    buildTemplatePromptProfile({
      defaults: TEMPLATE_PROMPT_PROFILE_DEFAULTS,
      template: {
        id: template.id,
        name: template.name,
        fileName: template.fileName,
        body: template.body
      },
      templateHash: createTemplatePromptHash(template)
    })
  );
}

function buildStableSystemPrompt(input: {
  toolLoopInstruction: string;
  windowInstructionLines: readonly string[];
}): string {
  return [
    input.toolLoopInstruction,
    "",
    "## 窗口处理规则",
    "请根据当前窗口文本和选中模板抽取信息，并使用文件工具写入或更新正式模板 Markdown。",
    ...input.windowInstructionLines
  ].join("\n");
}

function buildWindowUserPrompt(input: {
  artifacts: WindowRunArtifacts;
  currentDate: string;
  manifestWindow: RuntimeWindowManifestWindow;
  reportInventory: readonly ReportInventoryItem[];
  templatePromptProfiles: readonly TemplatePromptProfile[];
  totalWindowCount: number;
  windowText: string;
}): string {
  const { artifacts, currentDate, manifestWindow, reportInventory, templatePromptProfiles, totalWindowCount, windowText } = input;
  const windowNumber = manifestWindow.index + 1;
  const templateSection = renderTemplatePromptProfileCards(templatePromptProfiles, reportInventory);
  const reportInventorySection = renderReportInventoryPromptSection(reportInventory);

  return [
    `小说：${artifacts.book.displayName}`,
    `书籍 ID：${artifacts.book.id}`,
    "规则与模板要求已内嵌在本请求；不要读取运行级规则快照文件。",
    `当前运行日期：${currentDate}`,
    `窗口序号：${windowNumber}/${totalWindowCount}`,
    `上下文章节范围：${manifestWindow.contextChapterRange}`,
    `提交章节范围：${manifestWindow.submittedChapterRange}`,
    `上下文章节标题：${manifestWindow.contextChapterTitles.join("、")}`,
    `提交章节标题：${manifestWindow.submittedChapterTitles.join("、")}`,
    "",
    reportInventorySection,
    "",
    "## 选中模板 Prompt Profile",
    templateSection,
    "",
    "## 当前窗口文本",
    windowText.trim()
  ].join("\n");
}

function renderReportInventoryPromptSection(reportInventory: readonly ReportInventoryItem[]): string {
  const existingReportFileNames = reportInventory
    .filter((item) => item.exists)
    .map((item) => item.outputFileName);
  const missingReportFileNames = reportInventory
    .filter((item) => !item.exists)
    .map((item) => item.outputFileName);

  return [
    "宿主已基于本批次选中模板和 reports 目录提供报告清单，清单只包含本批次允许触达的报告文件。",
    `已有报告：${existingReportFileNames.length > 0 ? existingReportFileNames.join("、") : "无"}`,
    `待创建报告：${missingReportFileNames.length > 0 ? missingReportFileNames.join("、") : "无"}`,
    "不要再调用搜索、目录或 shell 类工具查找这些报告是否存在；报告清单已经给出。需要修改已有报告时，用 grep 在已知报告内定位关键词或字段。",
    "已有报告先用 grep 在已知报告内定位关键词或字段，再用 read_file 的 offset/limit 读取命中附近上下文，最后用 edit_file 或 multi_edit 做精确替换。",
    "待创建报告有可写入内容时，直接用 write_file 创建完整且合规的报告正文。",
    "不要调用 read_report_excerpt 或 upsert_report_section。"
  ].join("\n");
}

function renderTemplatePromptProfileCards(
  templatePromptProfiles: readonly TemplatePromptProfile[],
  reportInventory: readonly ReportInventoryItem[]
): string {
  const reportStatusByOutputFileName = new Map(
    reportInventory.map((item) => [item.outputFileName, item.exists ? "已存在" : "待创建"])
  );

  return templatePromptProfiles
    .map((profile) =>
      renderTemplatePromptProfileCardWithReportStatus(
        profile,
        reportStatusByOutputFileName.get(profile.outputFileName) ?? "未知"
      )
    )
    .join("\n\n");
}

function renderTemplatePromptProfileCardWithReportStatus(
  profile: TemplatePromptProfile,
  reportStatus: string
): string {
  const lines = renderTemplatePromptProfileCard(profile).split("\n");
  const outputFileNameLineIndex = lines.findIndex((line) => line === `- outputFileName: ${profile.outputFileName}`);
  if (outputFileNameLineIndex >= 0) {
    lines.splice(outputFileNameLineIndex + 1, 0, `- reportStatus: ${reportStatus}`);
  }

  return lines.join("\n");
}

function toReportDisplayName(fileName: string): string {
  return path.basename(fileName, path.extname(fileName));
}

function toReportsRoot(artifacts: WindowRunArtifacts): string {
  return path.join(artifacts.project.rootPath, "assets", "books", artifacts.book.id, "reports");
}

async function createBashSandbox(reportsRoot: string, projectRoot: string): Promise<BashSandbox> {
  const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-bash-sandbox-"));
  const sandboxReportsRoot = path.join(parentRoot, "reports");
  await fs.mkdir(sandboxReportsRoot, { recursive: true });
  await copyRegularTreeWithinReports({
    fromRoot: reportsRoot,
    relativePath: "",
    toRoot: sandboxReportsRoot,
    unsafeEntryBehavior: "skip"
  });
  return {
    env: await createBashSandboxEnv(process.env, [projectRoot, reportsRoot, os.homedir()], parentRoot),
    parentRoot,
    reportsRoot: sandboxReportsRoot
  };
}

async function removeBashSandbox(sandbox: BashSandbox): Promise<void> {
  await fs.rm(sandbox.parentRoot, { force: true, recursive: true });
}

async function createBashSandboxEnv(
  sourceEnv: NodeJS.ProcessEnv,
  blockedRoots: readonly string[],
  sandboxParentRoot: string
): Promise<NodeJS.ProcessEnv> {
  const blockedValues = await normalizedBlockedPathValues(blockedRoots);
  const env: NodeJS.ProcessEnv = {};
  const passthroughKeys = new Set([
    "COMSPEC",
    "ComSpec",
    "NUMBER_OF_PROCESSORS",
    "OS",
    "PATHEXT",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "PROCESSOR_LEVEL",
    "PROCESSOR_REVISION",
    "PSModulePath",
    "Path",
    "PATH",
    "SystemDrive",
    "SYSTEMDRIVE",
    "SystemRoot",
    "SYSTEMROOT",
    "windir",
    "WINDIR"
  ]);

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (!passthroughKeys.has(key) || value === undefined || containsBlockedPath(value, blockedValues)) {
      continue;
    }
    env[key] = value;
  }

  const sandboxHome = path.join(sandboxParentRoot, "home");
  const sandboxTemp = path.join(sandboxParentRoot, "tmp");
  const sandboxAppData = path.join(sandboxParentRoot, "appdata");
  const sandboxLocalAppData = path.join(sandboxParentRoot, "localappdata");
  await fs.mkdir(sandboxHome, { recursive: true });
  await fs.mkdir(sandboxTemp, { recursive: true });
  await fs.mkdir(sandboxAppData, { recursive: true });
  await fs.mkdir(sandboxLocalAppData, { recursive: true });
  env.HOME = sandboxHome;
  env.USERPROFILE = sandboxHome;
  env.HOMEDRIVE = path.parse(sandboxHome).root.replace(/[\\/]$/u, "");
  env.HOMEPATH = path.relative(path.parse(sandboxHome).root, sandboxHome);
  env.TEMP = sandboxTemp;
  env.TMP = sandboxTemp;
  env.TMPDIR = sandboxTemp;
  env.APPDATA = sandboxAppData;
  env.LOCALAPPDATA = sandboxLocalAppData;

  return env;
}

async function normalizedBlockedPathValues(paths: readonly string[]): Promise<readonly string[]> {
  const out = new Set<string>();
  for (const item of paths) {
    for (const candidate of [item, await realpathOrOriginal(item)]) {
      const normalized = normalizeEnvPathComparable(candidate);
      if (normalized !== "") {
        out.add(normalized);
      }
    }
  }
  return [...out];
}

async function realpathOrOriginal(item: string): Promise<string> {
  try {
    return await fs.realpath(item);
  } catch {
    return item;
  }
}

function containsBlockedPath(value: string, blockedValues: readonly string[]): boolean {
  const normalized = normalizeEnvPathComparable(value);
  return blockedValues.some((blockedValue) => normalized.includes(blockedValue));
}

function normalizeEnvPathComparable(value: string): string {
  const normalized = value.replace(/\\/gu, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

interface BashReportSyncResult {
  persistedReportFileNames: string[];
  recoverableError?: ToolExecutionError;
  sandboxRefreshReportFileNames: string[];
}

async function syncBashSandboxReportsToReal(input: {
  allowedOutputFileNames: ReadonlySet<string>;
  onReportPersisted(reportFileName: string): Promise<void> | void;
  queriedReportFileNames: ReadonlySet<string>;
  reportsRoot: string;
  sandbox: BashSandbox;
  writtenReportFileNames: ReadonlySet<string>;
}): Promise<BashReportSyncResult> {
  await fs.mkdir(input.reportsRoot, { recursive: true });
  const persistedReportFileNames: string[] = [];
  const sandboxRefreshReportFileNames: string[] = [];

  for (const reportFileName of input.allowedOutputFileNames) {
    const sandboxReportPath = toSafeReportFilePathForExistenceCheck(input.sandbox.reportsRoot, reportFileName);
    const realReportPath = toSafeReportFilePathForExistenceCheck(input.reportsRoot, reportFileName);
    if (!sandboxReportPath || !realReportPath) {
      continue;
    }

    const sandboxState = await regularFileSyncState(sandboxReportPath);
    const realState = await regularFileSyncState(realReportPath);
    if (sandboxState.kind === "other") {
      if (realState.kind === "file") {
        sandboxRefreshReportFileNames.push(reportFileName);
      }
      return {
        persistedReportFileNames,
        sandboxRefreshReportFileNames,
        recoverableError: new ToolExecutionError("bash 生成的选中报告不是普通文件，已拒绝同步。", "UNSAFE_PATH")
      };
    }

    if (sandboxState.kind === "missing") {
      if (realState.kind === "file") {
        sandboxRefreshReportFileNames.push(reportFileName);
        return {
          persistedReportFileNames,
          sandboxRefreshReportFileNames,
          recoverableError: new ToolExecutionError("bash 不能删除既有选中报告；请使用 edit_file/multi_edit 修改内容。", "INVALID_ARGUMENTS")
        };
      }
      continue;
    }

    if (realState.kind === "other") {
      sandboxRefreshReportFileNames.push(reportFileName);
      return {
        persistedReportFileNames,
        sandboxRefreshReportFileNames,
        recoverableError: new ToolExecutionError(`拒绝覆盖 reports 中的非普通文件: ${reportFileName}`, "UNSAFE_PATH")
      };
    }

    if (realState.kind === "file") {
      const [sandboxContent, realContent] = await Promise.all([
        fs.readFile(sandboxReportPath),
        fs.readFile(realReportPath)
      ]);
      if (sandboxContent.equals(realContent)) {
        continue;
      }
      if (!input.queriedReportFileNames.has(reportFileName) && !input.writtenReportFileNames.has(reportFileName)) {
        sandboxRefreshReportFileNames.push(reportFileName);
        return {
          persistedReportFileNames,
          sandboxRefreshReportFileNames,
          recoverableError: new ToolExecutionError(WRITE_FILE_EXISTING_REPORT_MESSAGE, "INVALID_ARGUMENTS")
        };
      }
    }

    await fs.mkdir(path.dirname(realReportPath), { recursive: true });
    await assertNoSymlinkTarget(realReportPath);
    await fs.copyFile(sandboxReportPath, realReportPath);
    await input.onReportPersisted(reportFileName);
    persistedReportFileNames.push(reportFileName);
    sandboxRefreshReportFileNames.push(reportFileName);
  }

  return { persistedReportFileNames, sandboxRefreshReportFileNames };
}

async function regularFileSyncState(filePath: string): Promise<{ kind: "file" | "missing" | "other" }> {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isFile() ? { kind: "file" } : { kind: "other" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    throw error;
  }
}

async function syncRealReportsToBashSandbox(
  reportsRoot: string,
  sandbox: BashSandbox,
  reportFileNames: readonly string[]
): Promise<void> {
  await fs.mkdir(sandbox.reportsRoot, { recursive: true });
  for (const reportFileName of reportFileNames) {
    await syncRealReportToBashSandbox(reportsRoot, sandbox, reportFileName, "skip");
  }
}

async function syncRealReportToBashSandbox(
  reportsRoot: string,
  sandbox: BashSandbox,
  reportFileName: string,
  unsafeEntryBehavior: "skip" | "throw" = "throw"
): Promise<void> {
  await fs.mkdir(sandbox.reportsRoot, { recursive: true });
  const sourcePath = resolvePathWithinReportsRoot(reportsRoot, reportFileName);
  const targetPath = resolvePathWithinReportsRoot(sandbox.reportsRoot, reportFileName);
  const stat = await fs.lstat(sourcePath);
  if (stat.isSymbolicLink()) {
    if (unsafeEntryBehavior === "skip") {
      await fs.rm(targetPath, { force: true, recursive: true });
      return;
    }
    throw new Error(`拒绝同步 bash sandbox 中的符号链接: ${reportFileName}`);
  }
  if (!stat.isFile()) {
    if (unsafeEntryBehavior === "skip") {
      await fs.rm(targetPath, { force: true, recursive: true });
      return;
    }
    throw new Error(`拒绝同步 bash sandbox 中的非普通文件: ${reportFileName}`);
  }
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await assertNoSymlinkTarget(targetPath);
  await fs.copyFile(sourcePath, targetPath);
}

async function copyRegularTreeWithinReports(input: {
  fromRoot: string;
  relativePath: string;
  toRoot: string;
  unsafeEntryBehavior?: "skip" | "throw";
}): Promise<void> {
  const unsafeEntryBehavior = input.unsafeEntryBehavior ?? "throw";
  const sourcePath = resolvePathWithinReportsRoot(input.fromRoot, input.relativePath);
  const targetPath = resolvePathWithinReportsRoot(input.toRoot, input.relativePath);
  const stat = await fs.lstat(sourcePath);
  if (stat.isSymbolicLink()) {
    if (unsafeEntryBehavior === "skip") {
      return;
    }
    throw new Error(`拒绝同步 bash sandbox 中的符号链接: ${input.relativePath || "."}`);
  }
  if (stat.isDirectory()) {
    await assertNoSymlinkTarget(targetPath);
    await fs.mkdir(targetPath, { recursive: true });
    const entries = await fs.readdir(sourcePath, { withFileTypes: true });
    for (const entry of entries) {
      await copyRegularTreeWithinReports({
        fromRoot: input.fromRoot,
        relativePath: path.join(input.relativePath, entry.name),
        toRoot: input.toRoot,
        unsafeEntryBehavior
      });
    }
    return;
  }
  if (!stat.isFile()) {
    if (unsafeEntryBehavior === "skip") {
      return;
    }
    throw new Error(`拒绝同步 bash sandbox 中的非普通文件: ${input.relativePath}`);
  }
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await assertNoSymlinkTarget(targetPath);
  await fs.copyFile(sourcePath, targetPath);
}

function resolvePathWithinReportsRoot(root: string, relativePath: string): string {
  const resolvedRoot = path.resolve(root);
  const resolvedPath = path.resolve(resolvedRoot, relativePath);
  const rootRelativePath = path.relative(resolvedRoot, resolvedPath);
  if (rootRelativePath.startsWith("..") || path.isAbsolute(rootRelativePath)) {
    throw new Error(`拒绝同步 reports 根目录外的路径: ${relativePath}`);
  }
  return resolvedPath;
}

async function assertNoSymlinkTarget(targetPath: string): Promise<void> {
  try {
    const targetStat = await fs.lstat(targetPath);
    if (targetStat.isSymbolicLink()) {
      throw new Error(`拒绝覆盖符号链接目标: ${targetPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
}

export async function cleanupBashSandboxAfterWindow(input: {
  bashJobManager: Pick<BashJobManager, "closeWithGrace">;
  bashSandbox: BashSandbox;
  removeSandbox?: (sandbox: BashSandbox) => Promise<void>;
  syncReportsToReal?: (sandbox: BashSandbox) => Promise<void>;
  taskLogger?: TaskTextLogger;
  windowError?: unknown;
}): Promise<void> {
  const syncReportsToReal = input.syncReportsToReal ?? (async () => {});
  const removeSandboxFn = input.removeSandbox ?? removeBashSandbox;
  const teardownResult = await input.bashJobManager.closeWithGrace(1000);
  if (teardownResult.hasTimedOut()) {
    await appendBashTeardownWarning(input.taskLogger, teardownResult);
  }

  try {
    await syncReportsToReal(input.bashSandbox);
  } catch (error) {
    if (input.windowError === undefined) {
      throw error;
    }
    await appendBashCleanupWarning(input.taskLogger, "sandbox 报告同步失败", error);
  }

  try {
    await removeSandboxFn(input.bashSandbox);
  } catch (error) {
    await appendBashCleanupWarning(input.taskLogger, "sandbox 清理失败", error);
  }
}

async function appendBashTeardownWarning(
  taskLogger: TaskTextLogger | undefined,
  result: BashTeardownResult
): Promise<void> {
  await taskLogger?.append(["警告", "bash"], {
    类型: "后台任务关闭超时",
    原因: result.cause,
    未完成任务: result.timedOut
  });
}

async function appendBashCleanupWarning(
  taskLogger: TaskTextLogger | undefined,
  type: string,
  error: unknown
): Promise<void> {
  await taskLogger?.append(["警告", "bash"], {
    类型: type,
    错误: error instanceof Error ? error.message : String(error)
  });
}

function toSafeErrorMessage(error: unknown, secrets: readonly string[] = []): string {
  return redactSecrets(error instanceof Error ? error.message : "窗口执行失败", secrets);
}

function compactDiagnosticText(value: string, maxLength = 1_000): string {
  const compact = value.replace(/\s+/gu, " ").trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 3)}...` : compact;
}

function createLlmFailureDiagnosticLogValue(error: unknown): Record<string, unknown> {
  const defaults = DEFAULT_CONFIG.llmFailurePolicyDefaults;
  const classification = classifyLlmFailure(error, defaults);
  const diagnostic: Record<string, unknown> = {
    错误名称: error instanceof Error ? error.name : typeof error,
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
  if (typeof value === "string") {
    return redactSecrets(value, secrets);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, secrets));
  }

  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactJsonValue(item, secrets)])
    );
  }

  return value;
}

function redactWritableToolArguments(name: string, args: unknown, secrets: readonly string[]): unknown {
  if (!isPlainRecord(args)) {
    return args;
  }

  if (name === "write_file" && typeof args.content === "string") {
    return {
      ...args,
      content: redactSecrets(args.content, secrets)
    };
  }

  if (name === "edit_file" && typeof args.new_string === "string") {
    return {
      ...args,
      new_string: redactSecrets(args.new_string, secrets)
    };
  }

  if (name === UPSERT_REPORT_SECTION_TOOL_NAME) {
    const redactedArgs = {
      ...args,
      ...(typeof args.content === "string" ? { content: redactSecrets(args.content, secrets) } : {})
    };

    if (Array.isArray(args.updates)) {
      return {
        ...redactedArgs,
        updates: args.updates.map((update) => {
          if (!isPlainRecord(update) || typeof update.content !== "string") {
            return update;
          }

          return {
            ...update,
            content: redactSecrets(update.content, secrets)
          };
        })
      };
    }

    return redactedArgs;
  }

  if (name === "multi_edit" && Array.isArray(args.edits)) {
    return {
      ...args,
      edits: args.edits.map((edit) => {
        if (!isPlainRecord(edit) || typeof edit.new_string !== "string") {
          return edit;
        }

        return {
          ...edit,
          new_string: redactSecrets(edit.new_string, secrets)
        };
      })
    };
  }

  return args;
}

function toToolCallArguments(value: unknown): ToolCallArguments {
  if (typeof value === "string") {
    const parsedObject = parseJsonObjectString(value);
    return parsedObject ?? value;
  }

  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    Array.isArray(value)
  ) {
    return value;
  }

  if (isPlainRecord(value)) {
    return value;
  }

  return String(value);
}

function parseJsonObjectString(value: string): Record<string, unknown> | undefined {
  return parseConcatenatedJsonObjectString(value);
}

function normalizeToolCalls(toolCalls: ToolCall[], roundIndex: number): ChatCompletionRequestToolCall[] {
  return toolCalls.map((toolCall, index) => ({
    id: toolCall.id || `tool-call-${roundIndex + 1}-${index + 1}`,
    name: toolCall.name,
    arguments: toToolCallArguments(toolCall.arguments)
  }));
}

function stringifyToolResult(result: unknown, secrets: readonly string[]): string {
  if (typeof result === "string") {
    return redactSecrets(result, secrets);
  }

  return redactSecrets(JSON.stringify(result) ?? "null", secrets);
}

function redactUpsertExistingContentForModel(result: unknown): unknown {
  if (typeof result !== "string") {
    return result;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result) as unknown;
  } catch {
    return result;
  }

  if (!isPlainRecord(parsed) || !Array.isArray(parsed.operations)) {
    return result;
  }

  const redacted = {
    ...parsed,
    operations: parsed.operations.map((operation) => {
      if (!isPlainRecord(operation) || typeof operation.existingContent !== "string") {
        return operation;
      }

      const { existingContent, ...rest } = operation;
      return {
        ...rest,
        existingContentRedacted: true,
        existingContentLength: existingContent.length
      };
    })
  };

  return JSON.stringify(redacted);
}

function projectToolResultForModel(toolName: string, result: unknown): unknown {
  if (toolName !== UPSERT_REPORT_SECTION_TOOL_NAME) {
    return result;
  }

  return redactUpsertExistingContentForModel(result);
}

function getToolPathArgument(args: unknown): string | undefined {
  if (!isPlainRecord(args) || typeof args.path !== "string") {
    return undefined;
  }

  return args.path;
}

function toPlainToolArgumentRecord(args: unknown): Record<string, unknown> | undefined {
  if (isPlainRecord(args)) {
    return args;
  }

  if (typeof args === "string") {
    return parseJsonObjectString(args);
  }

  return undefined;
}

function getWriteFileContentArgument(args: unknown): string | undefined {
  if (!isPlainRecord(args) || typeof args.content !== "string") {
    return undefined;
  }

  return args.content;
}

function isReportWriteTool(name: string): boolean {
  return name === "write_file" || name === "edit_file" || name === "multi_edit" || name === UPSERT_REPORT_SECTION_TOOL_NAME;
}

function reportWriteToolChanged(toolName: string, toolResult: unknown): boolean {
  if (toolName !== UPSERT_REPORT_SECTION_TOOL_NAME) {
    return true;
  }
  if (typeof toolResult !== "string") {
    return true;
  }

  try {
    const parsed = JSON.parse(toolResult) as unknown;
    return !isPlainRecord(parsed) || parsed.changed !== false;
  } catch {
    return true;
  }
}

function isBashToolFamily(name: string): boolean {
  return name === "bash" || name === "bash_output" || name === "wait" || name === "kill_shell";
}

function getWritableReportContentFragments(toolCall: ChatCompletionRequestToolCall): string[] {
  if (!isPlainRecord(toolCall.arguments)) {
    return [];
  }

  if (toolCall.name === "write_file") {
    return typeof toolCall.arguments.content === "string" ? [toolCall.arguments.content] : [];
  }

  if (toolCall.name === "edit_file") {
    return typeof toolCall.arguments.new_string === "string" ? [toolCall.arguments.new_string] : [];
  }

  if (toolCall.name === UPSERT_REPORT_SECTION_TOOL_NAME) {
    return getUpsertReportSectionContentFragments(toolCall.arguments);
  }

  if (toolCall.name !== "multi_edit" || !Array.isArray(toolCall.arguments.edits)) {
    return [];
  }

  return toolCall.arguments.edits.flatMap((edit) =>
    isPlainRecord(edit) && typeof edit.new_string === "string" ? [edit.new_string] : []
  );
}

function getUpsertReportSectionContentFragments(args: Record<string, unknown>): string[] {
  const fragments = typeof args.content === "string" ? [args.content] : [];
  if (!Array.isArray(args.updates)) {
    return fragments;
  }

  return fragments.concat(args.updates.flatMap((update) =>
    isPlainRecord(update) && typeof update.content === "string" ? [update.content] : []
  ));
}

function findInternalReportContentMetadata(contentFragments: readonly string[]): string | undefined {
  for (const content of contentFragments) {
    const matchedPattern = REPORT_CONTENT_INTERNAL_METADATA_PATTERNS.find(({ pattern }) => pattern.test(content));
    if (matchedPattern) {
      return matchedPattern.label;
    }
  }

  return undefined;
}

function includesReportContentPattern(contentFragments: readonly string[], pattern: RegExp): boolean {
  return contentFragments.some((content) => pattern.test(content));
}

function normalizeComparableToolPath(inputPath: string): string {
  return inputPath.replace(/\\/g, "/").replace(/^(?:\.\/)+/u, "");
}

function normalizeScopeComparableToolPath(inputPath: string): string {
  const comparablePath = normalizeComparableToolPath(inputPath);
  const normalizedPath = path.posix.normalize(comparablePath);
  return normalizedPath === "." ? "." : normalizedPath.replace(/^(?:\/)+/u, "");
}

function toProjectRelativeReportsRootPath(artifacts: WindowRunArtifacts): string {
  return `assets/books/${artifacts.book.id}/reports`;
}

function toProjectRelativeReportPath(artifacts: WindowRunArtifacts, reportFileName: string): string {
  return `${toProjectRelativeReportsRootPath(artifacts)}/${reportFileName.replace(/\\/g, "/")}`;
}

function toDirectReportsAliasFileName(comparablePath: string): string | undefined {
  const reportsAliasPrefix = "reports/";
  if (!comparablePath.startsWith(reportsAliasPrefix)) {
    return undefined;
  }

  const reportFileName = comparablePath.slice(reportsAliasPrefix.length);
  return reportFileName && !reportFileName.includes("/") ? reportFileName : undefined;
}

function toCurrentBookReportFileName(inputPath: string, artifacts: WindowRunArtifacts): string | undefined {
  const normalizedPath = normalizeComparableToolPath(inputPath);
  const reportsPrefix = `${toProjectRelativeReportsRootPath(artifacts)}/`;

  if (normalizedPath === "." || normalizedPath === "reports") {
    return undefined;
  }

  if (normalizedPath.startsWith(reportsPrefix)) {
    const reportFileName = normalizedPath.slice(reportsPrefix.length);
    return reportFileName && !reportFileName.includes("/") ? reportFileName : undefined;
  }

  const reportsAliasFileName = toDirectReportsAliasFileName(normalizedPath);
  if (reportsAliasFileName) {
    return reportsAliasFileName;
  }

  return normalizedPath && !normalizedPath.includes("/") ? normalizedPath : undefined;
}

function toAllowedWriteToolOutputFileName(input: {
  allowedOutputFileNames: ReadonlySet<string>;
  artifacts: WindowRunArtifacts;
  pathArgument: string;
  secrets: readonly string[];
}): string {
  if (containsKnownSecret(input.pathArgument, input.secrets)) {
    return input.pathArgument;
  }

  const comparablePath = normalizeComparableToolPath(input.pathArgument);
  if (input.allowedOutputFileNames.has(comparablePath)) {
    return comparablePath;
  }

  const reportsPrefix = `${toProjectRelativeReportsRootPath(input.artifacts)}/`;
  if (comparablePath.startsWith(reportsPrefix)) {
    const outputFileName = comparablePath.slice(reportsPrefix.length);
    return input.allowedOutputFileNames.has(outputFileName) ? outputFileName : input.pathArgument;
  }

  const reportsAliasFileName = toDirectReportsAliasFileName(comparablePath);
  if (reportsAliasFileName && input.allowedOutputFileNames.has(reportsAliasFileName)) {
    return reportsAliasFileName;
  }

  if (input.allowedOutputFileNames.size !== 1) {
    return input.pathArgument;
  }

  const currentBookReportFileName = toCurrentBookReportFileName(input.pathArgument, input.artifacts);
  if (
    currentBookReportFileName === undefined ||
    toSafeReportFilePathForExistenceCheck("reports", currentBookReportFileName) === undefined
  ) {
    return input.pathArgument;
  }

  return input.allowedOutputFileNames.values().next().value ?? input.pathArgument;
}

function normalizeWriteToolExecutionArguments(input: {
  allowedOutputFileNames: ReadonlySet<string>;
  artifacts: WindowRunArtifacts;
  secrets: readonly string[];
  toolCall: ChatCompletionRequestToolCall;
}): unknown {
  if (!isReportWriteTool(input.toolCall.name) && input.toolCall.name !== MARK_NO_UPDATE_TOOL_NAME) {
    return input.toolCall.arguments;
  }

  if (
    input.toolCall.name === UPSERT_REPORT_SECTION_TOOL_NAME &&
    isPlainRecord(input.toolCall.arguments) &&
    typeof input.toolCall.arguments.outputFileName === "string"
  ) {
    return {
      ...input.toolCall.arguments,
      outputFileName: toAllowedWriteToolOutputFileName({
        allowedOutputFileNames: input.allowedOutputFileNames,
        artifacts: input.artifacts,
        pathArgument: input.toolCall.arguments.outputFileName,
        secrets: input.secrets
      })
    };
  }

  if (!isPlainRecord(input.toolCall.arguments) || typeof input.toolCall.arguments.path !== "string") {
    return input.toolCall.arguments;
  }

  return {
    ...input.toolCall.arguments,
    path: toAllowedWriteToolOutputFileName({
      allowedOutputFileNames: input.allowedOutputFileNames,
      artifacts: input.artifacts,
      pathArgument: input.toolCall.arguments.path,
      secrets: input.secrets
    })
  };
}

function normalizeReadToolExecutionArguments(input: {
  allowedOutputFileNames: ReadonlySet<string>;
  artifacts: WindowRunArtifacts;
  manifestWindow: RuntimeWindowManifestWindow;
  toolCall: ChatCompletionRequestToolCall;
}): unknown {
  if (!isDesktopReadScopeTool(input.toolCall.name)) {
    return input.toolCall.arguments;
  }

  if (!isPlainRecord(input.toolCall.arguments)) {
    return input.toolCall.arguments;
  }

  if (input.toolCall.name === "glob") {
    return normalizeGlobToolExecutionArguments(input);
  }

  if (input.toolCall.name === "ls" && input.toolCall.arguments.path === undefined) {
    return {
      ...input.toolCall.arguments,
      path: toProjectRelativeReportsRootPath(input.artifacts)
    };
  }

  if (typeof input.toolCall.arguments.path !== "string") {
    return input.toolCall.arguments;
  }

  const comparablePath = normalizeComparableToolPath(input.toolCall.arguments.path);
  if (comparablePath === input.manifestWindow.fileName) {
    return {
      ...input.toolCall.arguments,
      path: input.manifestWindow.textPath
    };
  }

  if (comparablePath === "reports" || ((input.toolCall.name === "grep" || input.toolCall.name === "ls") && comparablePath === ".")) {
    return {
      ...input.toolCall.arguments,
      path: toProjectRelativeReportsRootPath(input.artifacts)
    };
  }

  const reportsAliasFileName = toDirectReportsAliasFileName(comparablePath);
  if (reportsAliasFileName && input.allowedOutputFileNames.has(reportsAliasFileName)) {
    return {
      ...input.toolCall.arguments,
      path: toProjectRelativeReportPath(input.artifacts, reportsAliasFileName)
    };
  }

  for (const outputFileName of input.allowedOutputFileNames) {
    if (comparablePath === normalizeComparableToolPath(outputFileName)) {
      return {
        ...input.toolCall.arguments,
        path: toProjectRelativeReportPath(input.artifacts, outputFileName)
      };
    }
  }

  return input.toolCall.arguments;
}

function normalizeGlobToolExecutionArguments(input: {
  allowedOutputFileNames: ReadonlySet<string>;
  artifacts: WindowRunArtifacts;
  manifestWindow: RuntimeWindowManifestWindow;
  toolCall: ChatCompletionRequestToolCall;
}): unknown {
  if (!isPlainRecord(input.toolCall.arguments) || typeof input.toolCall.arguments.pattern !== "string") {
    return input.toolCall.arguments;
  }

  const pattern = normalizeComparableToolPath(input.toolCall.arguments.pattern);
  if (pattern === "." || pattern === "reports") {
    return {
      ...input.toolCall.arguments,
      pattern: `${toProjectRelativeReportsRootPath(input.artifacts)}/*`
    };
  }

  const reportsAliasPrefix = "reports/";
  if (pattern.startsWith(reportsAliasPrefix)) {
    return {
      ...input.toolCall.arguments,
      pattern: `${toProjectRelativeReportsRootPath(input.artifacts)}/${pattern.slice(reportsAliasPrefix.length)}`
    };
  }

  for (const outputFileName of input.allowedOutputFileNames) {
    if (pattern === normalizeComparableToolPath(outputFileName)) {
      return {
        ...input.toolCall.arguments,
        pattern: toProjectRelativeReportPath(input.artifacts, outputFileName)
      };
    }
  }

  if (!pattern.includes("/")) {
    return {
      ...input.toolCall.arguments,
      pattern: `${toProjectRelativeReportsRootPath(input.artifacts)}/${pattern}`
    };
  }

  return input.toolCall.arguments;
}

function isDesktopReadScopeTool(name: string): boolean {
  return name === "read_file" || name === "grep" || name === "glob" || name === "ls";
}

function assertReadToolExecutionScope(input: {
  allowedOutputFileNames: ReadonlySet<string>;
  artifacts: WindowRunArtifacts;
  executionArguments: unknown;
  manifestWindow: RuntimeWindowManifestWindow;
  toolName: string;
}): void {
  if (!isDesktopReadScopeTool(input.toolName)) {
    return;
  }

  const scopePathArgument = getReadScopePathArgument(input.toolName, input.executionArguments);
  if (scopePathArgument === undefined) {
    return;
  }

  const comparablePath = normalizeScopeComparableToolPath(scopePathArgument);
  const reportsRootPath = normalizeScopeComparableToolPath(toProjectRelativeReportsRootPath(input.artifacts));
  const allowedFilePaths = new Set<string>([normalizeScopeComparableToolPath(input.manifestWindow.textPath)]);

  for (const outputFileName of input.allowedOutputFileNames) {
    allowedFilePaths.add(normalizeScopeComparableToolPath(toProjectRelativeReportPath(input.artifacts, outputFileName)));
  }

  if (input.toolName === "glob" && comparablePath.startsWith(`${reportsRootPath}/`)) {
    return;
  }

  if (allowedFilePaths.has(comparablePath) || comparablePath === reportsRootPath) {
    return;
  }

  throw new ToolExecutionError(READ_TOOL_SCOPE_DENIED_MESSAGE, "UNSAFE_PATH");
}

function getReadScopePathArgument(toolName: string, executionArguments: unknown): string | undefined {
  const args = toPlainToolArgumentRecord(executionArguments);
  if (args === undefined) {
    return undefined;
  }

  if (toolName === "glob") {
    return typeof args.pattern === "string" ? args.pattern : undefined;
  }

  if (toolName === "grep" && args.path === undefined) {
    return ".";
  }

  if (toolName === "ls" && args.path === undefined) {
    return ".";
  }

  return getToolPathArgument(args);
}

function getReadScopeSecretCheckArguments(toolName: string, executionArguments: unknown): string[] {
  const args = toPlainToolArgumentRecord(executionArguments);
  if (args === undefined) {
    return [];
  }

  if (toolName === "grep") {
    return [args.path, args.pattern].filter((value): value is string => typeof value === "string");
  }

  const targetArgument = getReadScopePathArgument(toolName, args);
  return targetArgument === undefined ? [] : [targetArgument];
}

function getRecoverableToolErrorTargetArgument(toolName: string, executionArguments: unknown): string | undefined {
  return isDesktopReadScopeTool(toolName)
    ? getReadScopePathArgument(toolName, executionArguments)
    : getReportTargetArgument(toolName, executionArguments);
}

function assertBashToolExecutionScope(input: {
  executionArguments: unknown;
  toolName: string;
}): void {
  if (input.toolName !== "bash") {
    return;
  }

  const args = toPlainToolArgumentRecord(input.executionArguments);
  if (args === undefined || typeof args.command !== "string") {
    return;
  }

  const command = normalizeComparableToolPath(args.command);
  const hasPathTraversal = /(?:^|[\/\s"'`])\.\.(?:[\/\s"'`]|$)/u.test(command);
  const hasWindowsAbsolutePath = /[A-Za-z]:\//u.test(command);
  const hasPosixAbsolutePath = bashCommandReferencesPosixAbsolutePath(command);
  const hasProjectRelativeRoot = bashCommandReferencesProjectRelativeRoot(command);

  if (hasPathTraversal || hasWindowsAbsolutePath || hasPosixAbsolutePath || hasProjectRelativeRoot) {
    throw new ToolExecutionError(BASH_TOOL_SCOPE_DENIED_MESSAGE, "UNSAFE_PATH");
  }
}

function bashCommandReferencesPosixAbsolutePath(command: string): boolean {
  return command
    .split(/[\s"'`|;&<>()[\]{}]+/u)
    .some((token) => token.startsWith("/"));
}

function bashCommandReferencesProjectRelativeRoot(command: string): boolean {
  const forbiddenRoots = new Set(["apps", "assets", "config", "docs", "e2e", "packages", "rules", "runs"]);
  return command
    .split(/[\s"'`|;&<>()[\]{}]+/u)
    .map((token) => token.replace(/^(?:\.\/)+/u, ""))
    .some((token) => {
      const [root] = token.split("/", 1);
      return forbiddenRoots.has(root.toLowerCase());
    });
}

function containsKnownSecret(value: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => secret.length > 0 && value.includes(secret));
}

function toQueriedReportFileName(inputPath: string, artifacts: WindowRunArtifacts): string | undefined {
  return toCurrentBookReportFileName(inputPath, artifacts);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function fileIsRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function getToolOutputFileNameArgument(args: unknown): string | undefined {
  if (!isPlainRecord(args) || typeof args.outputFileName !== "string") {
    return undefined;
  }

  return args.outputFileName;
}

function getReadReportExcerptFieldArguments(args: unknown): string[] {
  if (!isPlainRecord(args) || !Array.isArray(args.queries)) {
    return [];
  }

  return args.queries.flatMap((query) => {
    if (!isPlainRecord(query) || typeof query.cardName !== "string" || !Array.isArray(query.fields)) {
      return [];
    }

    return [query.cardName, ...query.fields.filter((field): field is string => typeof field === "string")];
  });
}

function getReportTargetArgument(toolName: string, args: unknown): string | undefined {
  return toolName === UPSERT_REPORT_SECTION_TOOL_NAME
    ? getToolOutputFileNameArgument(args)
    : getToolPathArgument(args);
}

function collectReadReportFieldKeys(args: unknown): string[] {
  const outputFileName = getToolOutputFileNameArgument(args);
  if (!outputFileName || !isPlainRecord(args) || !Array.isArray(args.queries)) {
    return [];
  }

  return args.queries.flatMap((query) => {
    if (!isPlainRecord(query) || typeof query.cardName !== "string" || !Array.isArray(query.fields)) {
      return [];
    }

    const cardName = query.cardName;
    return query.fields.flatMap((field) =>
      typeof field === "string" ? [createReportFieldKey(outputFileName, cardName, field)] : []
    );
  });
}

function collectUpsertReportFieldKeys(args: unknown): string[] {
  const outputFileName = getToolOutputFileNameArgument(args);
  if (!outputFileName || !isPlainRecord(args) || !Array.isArray(args.updates)) {
    return [];
  }

  return args.updates.flatMap((update) => {
    if (!isPlainRecord(update) || typeof update.cardName !== "string" || typeof update.fieldName !== "string") {
      return [];
    }

    return [createReportFieldKey(outputFileName, update.cardName, update.fieldName)];
  });
}

function collectReplaceUpsertReportFieldKeys(args: unknown): string[] {
  const outputFileName = getToolOutputFileNameArgument(args);
  if (!outputFileName || !isPlainRecord(args) || !Array.isArray(args.updates)) {
    return [];
  }

  return args.updates.flatMap((update) => {
    if (!isPlainRecord(update) || typeof update.cardName !== "string" || typeof update.fieldName !== "string") {
      return [];
    }
    if (update.operation !== undefined && update.operation !== "replace_field") {
      return [];
    }

    return [createReportFieldKey(outputFileName, update.cardName, update.fieldName)];
  });
}

function createReportFieldKey(outputFileName: string, cardName: string, fieldName: string): string {
  return [
    normalizeReportFieldKeyPart(outputFileName),
    normalizeReportFieldKeyPart(cardName),
    normalizeReportFieldKeyPart(fieldName)
  ].join("\u0000");
}

function normalizeReportFieldKeyPart(value: string): string {
  return value.trim().normalize("NFC");
}

function describeReportFieldKey(key: string): string {
  return key.split("\u0000").join("/");
}

async function createReportInventory(input: {
  reportsRoot: string;
  templates: readonly TemplateDto[];
}): Promise<ReportInventoryItem[]> {
  const inventory: ReportInventoryItem[] = [];
  for (const template of input.templates) {
    const targetReportPath = toSafeReportFilePathForExistenceCheck(input.reportsRoot, template.fileName);
    inventory.push({
      outputFileName: template.fileName,
      exists: targetReportPath !== undefined && (await fileIsRegularFile(targetReportPath)),
      source: "selected_template"
    });
  }
  return inventory;
}

function toSafeReportFilePathForExistenceCheck(
  reportsRoot: string,
  reportFileName: string
): string | undefined {
  const normalized = reportFileName.normalize("NFC");
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    /[\0/\\]/u.test(normalized) ||
    /^[A-Za-z]:/u.test(normalized) ||
    path.win32.isAbsolute(normalized) ||
    path.posix.isAbsolute(normalized)
  ) {
    return undefined;
  }

  return path.join(reportsRoot, normalized);
}

async function validateToolCallBeforeExecution(input: {
  allowedOutputFileNames: ReadonlySet<string>;
  artifacts: WindowRunArtifacts;
  enabledToolNameSet: ReadonlySet<string>;
  queriedReportFileNames: ReadonlySet<string>;
  reportsRoot: string;
  secrets: readonly string[];
  toolCall: ChatCompletionRequestToolCall;
  writtenReportFileNames: ReadonlySet<string>;
}): Promise<void> {
  const { toolCall } = input;

  if (!input.enabledToolNameSet.has(toolCall.name)) {
    throw new Error(`Tool is not enabled: ${toolCall.name}`);
  }

  if (toolCall.name === MARK_NO_UPDATE_TOOL_NAME) {
    const pathArgument = getToolPathArgument(toolCall.arguments);
    if (pathArgument === undefined) {
      return;
    }

    if (containsKnownSecret(pathArgument, input.secrets)) {
      throw new Error(`工具 ${toolCall.name} 的 path 包含已知 secret，已拒绝执行。`);
    }

    if (!input.allowedOutputFileNames.has(pathArgument)) {
      throw new Error(
        `工具 ${toolCall.name} 的 path 必须属于本轮选中模板 outputFileName：${redactSecrets(pathArgument, input.secrets)}`
      );
    }
    return;
  }

  if (toolCall.name === READ_REPORT_EXCERPT_TOOL_NAME) {
    const args = toPlainToolArgumentRecord(toolCall.arguments);
    const outputFileName = getToolOutputFileNameArgument(args);
    const secretArguments = [
      outputFileName,
      ...getReadReportExcerptFieldArguments(args),
      ...(Array.isArray(args?.keywords) ? args.keywords : [])
    ].filter((value): value is string => typeof value === "string");
    if (secretArguments.some((argument) => containsKnownSecret(argument, input.secrets))) {
      throw new Error(`读工具 ${toolCall.name} 的参数包含已知 secret，已拒绝执行。`);
    }
    if (outputFileName !== undefined && !input.allowedOutputFileNames.has(outputFileName)) {
      throw new Error(
        `工具 ${toolCall.name} 的 outputFileName 必须属于本轮选中模板 outputFileName：${redactSecrets(outputFileName, input.secrets)}`
      );
    }
    return;
  }

  if (isDesktopReadScopeTool(toolCall.name)) {
    const secretArgument = getReadScopeSecretCheckArguments(toolCall.name, toolCall.arguments).find((argument) =>
      containsKnownSecret(argument, input.secrets)
    );
    if (secretArgument !== undefined) {
      throw new Error(`读工具 ${toolCall.name} 的 path 包含已知 secret，已拒绝执行。`);
    }
    return;
  }

  if (!isReportWriteTool(toolCall.name)) {
    return;
  }

  const pathArgument = getReportTargetArgument(toolCall.name, toolCall.arguments);
  if (pathArgument === undefined) {
    return;
  }
  const targetLabel = toolCall.name === UPSERT_REPORT_SECTION_TOOL_NAME ? "outputFileName" : "path";

  if (containsKnownSecret(pathArgument, input.secrets)) {
    throw new Error(`写工具 ${toolCall.name} 的 ${targetLabel} 包含已知 secret，已拒绝执行。`);
  }

  if (!input.allowedOutputFileNames.has(pathArgument)) {
    throw new Error(
      `写工具 ${toolCall.name} 的 ${targetLabel} 必须属于本轮选中模板 outputFileName：${redactSecrets(pathArgument, input.secrets)}`
    );
  }

  if (toolCall.name !== "edit_file" && toolCall.name !== "multi_edit") {
    return;
  }

  const targetReportPath = path.join(input.reportsRoot, pathArgument);
  if (
    (await fileExists(targetReportPath)) &&
    !input.queriedReportFileNames.has(pathArgument) &&
    !input.writtenReportFileNames.has(pathArgument)
  ) {
    throw new Error(
      `写工具 ${toolCall.name} 不能在未定位和读取上下文时直接修改既有报告；请先用 grep 定位关键词或字段，再用 read_file 的 offset/limit 读取命中附近上下文，最后用 edit_file 或 multi_edit 精确修改：${redactSecrets(pathArgument, input.secrets)}`
    );
  }
}

function recordReportQuery(input: {
  artifacts: WindowRunArtifacts;
  allowedOutputFileNames: ReadonlySet<string>;
  queriedReportFieldKeys: Set<string>;
  queriedReportFileNames: Set<string>;
  toolCall: ChatCompletionRequestToolCall;
  toolResult: unknown;
}): void {
  if (input.toolCall.name === READ_REPORT_EXCERPT_TOOL_NAME) {
    const outputFileName = getToolOutputFileNameArgument(input.toolCall.arguments);
    if (outputFileName !== undefined && input.allowedOutputFileNames.has(outputFileName)) {
      for (const fieldKey of collectReadReportFieldKeys(input.toolCall.arguments)) {
        input.queriedReportFieldKeys.add(fieldKey);
      }
    }
    return;
  }

  if (input.toolCall.name !== "read_file" && input.toolCall.name !== "grep") {
    return;
  }

  const pathArgument = getReportTargetArgument(input.toolCall.name, input.toolCall.arguments);
  if (pathArgument === undefined) {
    return;
  }

  const reportFileName = toQueriedReportFileName(pathArgument, input.artifacts);
  if (reportFileName && input.allowedOutputFileNames.has(reportFileName)) {
    input.queriedReportFileNames.add(reportFileName);
  }

  if (input.toolCall.name !== "grep" || typeof input.toolResult !== "string") {
    return;
  }

  for (const matchPath of extractGrepResultPaths(input.toolResult)) {
    const matchReportFileName = toQueriedReportFileName(matchPath, input.artifacts);
    if (matchReportFileName && input.allowedOutputFileNames.has(matchReportFileName)) {
      input.queriedReportFileNames.add(matchReportFileName);
    }
  }
}

function extractGrepResultPaths(toolResult: string): string[] {
  return toolResult
    .split(/\r?\n/u)
    .flatMap((line) => {
      const match = /^(.+?):\d+:/u.exec(line);
      return match ? [match[1]] : [];
    });
}

function recordSuccessfulReportWrite(input: {
  artifacts: WindowRunArtifacts;
  allowedOutputFileNames: ReadonlySet<string>;
  writtenReportFileNames: Set<string>;
  toolCall: ChatCompletionRequestToolCall;
}): void {
  const pathArgument = getReportTargetArgument(input.toolCall.name, input.toolCall.arguments);
  if (pathArgument === undefined) {
    return;
  }

  const reportFileName = toQueriedReportFileName(pathArgument, input.artifacts);
  if (reportFileName && input.allowedOutputFileNames.has(reportFileName)) {
    input.writtenReportFileNames.add(reportFileName);
  }
}

function classifyToolErrorForRuntime(name: string, error: unknown): ToolErrorClassification {
  return classifyToolExecutionError({
    toolName: name,
    error,
    hints: TOOL_LOOP_DEFAULTS.recoverableToolErrorHints
  });
}

function toRecoverableToolErrorResult(input: {
  classification: ToolErrorClassification;
  code?: string;
  executionArguments: unknown;
  error: ToolExecutionError;
  hint?: string;
  output?: string;
  path?: string;
  secrets: readonly string[];
  toolName: string;
}): Record<string, unknown> {
  const pathArgument = input.path ?? getRecoverableToolErrorTargetArgument(input.toolName, input.executionArguments);
  const hint = mergeRecoverableToolHints(input.hint, input.classification.hint);
  const output = input.output ?? input.error.output;

  return {
    error: {
      code: input.code ?? input.error.code,
      message: redactSecrets(input.error.message, input.secrets)
    },
    classification: input.classification.category,
    reason: input.classification.reason,
    ...(output !== undefined ? { output: redactSecrets(output, input.secrets) } : {}),
    ...(hint ? { hint: redactSecrets(hint, input.secrets) } : {}),
    ...(pathArgument ? { path: redactSecrets(pathArgument, input.secrets) } : {})
  };
}

function mergeRecoverableToolHints(primary: string | undefined, fallback: string | undefined): string | undefined {
  const primaryHint = primary?.trim();
  const fallbackHint = fallback?.trim();
  if (!primaryHint) {
    return fallbackHint;
  }
  if (!fallbackHint || primaryHint.includes(fallbackHint)) {
    return primaryHint;
  }
  return `${primaryHint}${primaryHint.endsWith("。") ? "" : "。"}${fallbackHint}`;
}

const TOOL_EXECUTION_ERROR_CODES = new Set<string>([
  "UNKNOWN_TOOL",
  "INVALID_ARGUMENTS",
  "UNSAFE_PATH",
  "NOT_FOUND",
  "IO_ERROR",
  "CARD_NOT_FOUND",
  "FIELD_NOT_FOUND",
  "FIELD_AMBIGUOUS",
  "INVALID_FIELD_CONTENT",
  "INVALID_CARD_CONTENT"
]);

function toToolExecutionErrorCode(code: unknown): ToolExecutionError["code"] {
  return typeof code === "string" && TOOL_EXECUTION_ERROR_CODES.has(code)
    ? (code as ToolExecutionError["code"])
    : "INVALID_ARGUMENTS";
}

function getToolResultErrorCode(toolResult: Record<string, unknown>): string | undefined {
  const error = isPlainRecord(toolResult.error) ? toolResult.error : {};
  return typeof error.code === "string" ? error.code : undefined;
}

function toRecoverableToolResultError(toolResult: Record<string, unknown>): ToolExecutionError {
  const error = isPlainRecord(toolResult.error) ? toolResult.error : {};
  const message = typeof error.message === "string" ? error.message : "可恢复工具错误";
  const output = typeof toolResult.output === "string" ? toolResult.output : undefined;
  const classificationCode = typeof toolResult.classificationCode === "string" ? toolResult.classificationCode : error.code;
  return new ToolExecutionError(message, toToolExecutionErrorCode(classificationCode), output);
}

function toClassifiedPreExecutionRecoverableToolResult(input: {
  classification: ToolErrorClassification;
  error: ToolExecutionError;
  executionArguments: unknown;
  preExecutionResult: Record<string, unknown>;
  secrets: readonly string[];
  toolName: string;
}): Record<string, unknown> {
  return toRecoverableToolErrorResult({
    classification: input.classification,
    executionArguments: input.executionArguments,
    error: input.error,
    code: getToolResultErrorCode(input.preExecutionResult),
    ...(typeof input.preExecutionResult.hint === "string" ? { hint: input.preExecutionResult.hint } : {}),
    ...(typeof input.preExecutionResult.output === "string" ? { output: input.preExecutionResult.output } : {}),
    ...(typeof input.preExecutionResult.path === "string" ? { path: input.preExecutionResult.path } : {}),
    secrets: input.secrets,
    toolName: input.toolName
  });
}

function guardRepeatedRecoverableToolError(input: {
  counts: Map<string, number>;
  error: ToolExecutionError;
  executionArguments: unknown;
  maxRepeatedRecoverableToolErrors: number;
  secrets: readonly string[];
  toolName: string;
}): void {
  const pathArgument = getRecoverableToolErrorTargetArgument(input.toolName, input.executionArguments);
  const fingerprint = fingerprintRecoverableToolError({
    toolName: input.toolName,
    error: input.error,
    path: pathArgument
  });
  const nextCount = (input.counts.get(fingerprint) ?? 0) + 1;
  input.counts.set(fingerprint, nextCount);

  if (nextCount > input.maxRepeatedRecoverableToolErrors) {
    throw new Error(
      `同一工具错误重复超过 ${input.maxRepeatedRecoverableToolErrors} 次：${redactSecrets(input.error.message, input.secrets)}`
    );
  }
}

function incrementToolLoopRoundReason(
  counts: Map<ToolLoopRoundReason, number>,
  reason: ToolLoopRoundReason | undefined
): void {
  if (!reason) {
    return;
  }
  counts.set(reason, (counts.get(reason) ?? 0) + 1);
}

function toToolLoopRoundReasonLogFields(
  reason: ToolLoopRoundReason | undefined
): { 继续原因: string; 继续原因标签: ToolLoopRoundReason; 继续原因文本: string } | Record<string, never> {
  return reason
    ? {
        继续原因标签: reason,
        继续原因: TOOL_LOOP_ROUND_REASON_LABELS[reason],
        继续原因文本: `继续原因：${TOOL_LOOP_ROUND_REASON_LABELS[reason]}`
      }
    : {};
}

function toToolLoopReasonCountRecord(
  counts: ReadonlyMap<ToolLoopRoundReason, number>
): Partial<Record<ToolLoopRoundReason, number>> {
  const out: Partial<Record<ToolLoopRoundReason, number>> = {};
  for (const reason of Object.keys(TOOL_LOOP_ROUND_REASON_LABELS) as ToolLoopRoundReason[]) {
    const count = counts.get(reason);
    if (count && count > 0) {
      out[reason] = count;
    }
  }
  return out;
}

function createToolNotEnabledRecoverableResult(input: {
  enabledToolNameSet: ReadonlySet<string>;
  secrets: readonly string[];
  toolCall: ChatCompletionRequestToolCall;
}): Record<string, unknown> | undefined {
  if (input.enabledToolNameSet.has(input.toolCall.name)) {
    return undefined;
  }

  return {
    error: {
      code: "UNKNOWN_TOOL",
      message: redactSecrets(`Tool is not enabled: ${input.toolCall.name}`, input.secrets)
    }
  };
}

const REPORT_INVENTORY_ALREADY_PROVIDED_CODE = "REPORT_INVENTORY_ALREADY_PROVIDED";
const REPORT_INVENTORY_ALREADY_PROVIDED_MESSAGE =
  "报告清单已提供；请直接根据清单判断已有报告和待创建报告，不要再调用搜索、目录或 shell 类工具查找报告是否存在。";

export function interceptReportDiscoveryToolCall(input: {
  args: unknown;
  reportDirectoryPaths?: readonly string[];
  reportInventory: readonly ReportInventoryItem[];
  toolName: string;
}): Record<string, unknown> | undefined {
  if (!isReportDiscoveryToolCall(input)) {
    return undefined;
  }

  return {
    code: REPORT_INVENTORY_ALREADY_PROVIDED_CODE,
    classificationCode: "UNSAFE_PATH",
    error: {
      code: REPORT_INVENTORY_ALREADY_PROVIDED_CODE,
      message: REPORT_INVENTORY_ALREADY_PROVIDED_MESSAGE
    }
  };
}

function isReportDiscoveryToolCall(input: {
  args: unknown;
  reportDirectoryPaths?: readonly string[];
  reportInventory: readonly ReportInventoryItem[];
  toolName: string;
}): boolean {
  const args = toPlainToolArgumentRecord(input.args);
  if (args === undefined) {
    return false;
  }

  if (input.toolName === "glob") {
    return typeof args.pattern === "string" && isReportDiscoveryGlobPattern(args.pattern, input);
  }

  if (input.toolName === "ls") {
    return typeof args.path === "string" && isReportDirectoryTarget(args.path, input.reportDirectoryPaths);
  }

  if (input.toolName === "bash") {
    return typeof args.command === "string" && isReportDiscoveryBashCommand(args.command, input);
  }

  return false;
}

function isReportDiscoveryGlobPattern(
  pattern: string,
  input: {
    reportDirectoryPaths?: readonly string[];
    reportInventory: readonly ReportInventoryItem[];
  }
): boolean {
  const comparablePattern = normalizeReportDiscoveryComparablePath(pattern);
  if (isKnownReportOutputTarget(comparablePattern, input.reportInventory)) {
    return true;
  }

  if (!isReportsMarkdownGlob(comparablePattern)) {
    return false;
  }

  return (
    comparablePattern.startsWith("reports/") ||
    (input.reportDirectoryPaths ?? []).some((directoryPath) =>
      comparablePattern.startsWith(`${normalizeComparableToolPath(directoryPath)}/`)
    )
  );
}

function isReportDiscoveryBashCommand(
  command: string,
  input: {
    reportDirectoryPaths?: readonly string[];
    reportInventory: readonly ReportInventoryItem[];
  }
): boolean {
  const comparableCommand = normalizeReportDiscoveryComparablePath(command);
  if (!/\b(?:cat|dir|fd|find|gc|gci|get-childitem|get-content|grep|ls|rg|select-string|type|wc)\b/u.test(comparableCommand)) {
    return false;
  }

  return (
    commandMentionsKnownReportOutput(comparableCommand, input.reportInventory) ||
    isCurrentReportDirectoryBashDiscoveryCommand(comparableCommand) ||
    /\breports(?:\/|\b)/iu.test(comparableCommand) ||
    (input.reportDirectoryPaths ?? []).some((directoryPath) =>
      comparableCommand.includes(normalizeReportDiscoveryComparablePath(directoryPath))
    )
  );
}

function isCurrentReportDirectoryBashDiscoveryCommand(command: string): boolean {
  if (/^(?:dir|gci|get-childitem|ls)(?:\s+(?:-[\w-]+|\.))*$/u.test(command)) {
    return true;
  }

  if (/^(?:fd|find|grep|rg|select-string)\b/u.test(command) && /(?:\*\.md|\.md\b)/u.test(command)) {
    return true;
  }

  return /^wc\b/u.test(command) && /(?:\*\.md|\.md\b)/u.test(command);
}

function commandMentionsKnownReportOutput(
  command: string,
  reportInventory: readonly ReportInventoryItem[]
): boolean {
  return reportInventory.some(({ outputFileName }) =>
    command.includes(normalizeReportDiscoveryComparablePath(outputFileName))
  );
}

function isReportsMarkdownGlob(pattern: string): boolean {
  return /(?:^|\/)reports\/(?:\*\*\/)?\*\.md$/iu.test(pattern);
}

function isKnownReportOutputTarget(
  target: string,
  reportInventory: readonly ReportInventoryItem[]
): boolean {
  const comparableTarget = normalizeReportDiscoveryComparablePath(target);
  return reportInventory.some(({ outputFileName }) => {
    const comparableOutputFileName = normalizeReportDiscoveryComparablePath(outputFileName);
    return comparableTarget === comparableOutputFileName || comparableTarget.endsWith(`/${comparableOutputFileName}`);
  });
}

function isReportDirectoryTarget(
  target: string,
  reportDirectoryPaths: readonly string[] | undefined
): boolean {
  const comparableTarget = normalizeReportDiscoveryComparablePath(target);
  if (comparableTarget === "reports" || comparableTarget.endsWith("/reports")) {
    return true;
  }

  return (reportDirectoryPaths ?? []).some(
    (directoryPath) => comparableTarget === normalizeReportDiscoveryComparablePath(directoryPath)
  );
}

function normalizeReportDiscoveryComparablePath(value: string): string {
  return normalizeComparableToolPath(value).replace(/\/+$/u, "").toLowerCase();
}

async function createExistingReportWriteRecoverableResult(input: {
  queriedReportFieldKeys: ReadonlySet<string>;
  queriedReportFileNames: ReadonlySet<string>;
  reportsRoot: string;
  secrets: readonly string[];
  toolCall: ChatCompletionRequestToolCall;
  writtenReportFileNames: ReadonlySet<string>;
}): Promise<Record<string, unknown> | undefined> {
  if (input.toolCall.name !== "write_file" && input.toolCall.name !== UPSERT_REPORT_SECTION_TOOL_NAME) {
    return undefined;
  }

  const pathArgument = getReportTargetArgument(input.toolCall.name, input.toolCall.arguments);
  if (pathArgument === undefined) {
    return undefined;
  }

  const targetReportPath = toSafeReportFilePathForExistenceCheck(input.reportsRoot, pathArgument);
  if (!targetReportPath || !(await fileIsRegularFile(targetReportPath))) {
    return undefined;
  }

  if (input.toolCall.name === UPSERT_REPORT_SECTION_TOOL_NAME) {
    const missingFieldKeys = collectReplaceUpsertReportFieldKeys(input.toolCall.arguments).filter(
      (fieldKey) => !input.queriedReportFieldKeys.has(fieldKey)
    );
    if (missingFieldKeys.length > 0) {
      return {
        error: {
          code: "INVALID_ARGUMENTS",
          message: redactSecrets(UPSERT_EXISTING_REPORT_MESSAGE, input.secrets)
        },
        missingFields: missingFieldKeys.map((fieldKey) => redactSecrets(describeReportFieldKey(fieldKey), input.secrets)),
        path: redactSecrets(pathArgument, input.secrets)
      };
    }

    return undefined;
  }

  if (!input.queriedReportFileNames.has(pathArgument) && !input.writtenReportFileNames.has(pathArgument)) {
    return {
      error: {
        code: "INVALID_ARGUMENTS",
        message: redactSecrets(WRITE_FILE_EXISTING_REPORT_MESSAGE, input.secrets)
      },
      path: redactSecrets(pathArgument, input.secrets)
    };
  }

  const writeContent = getWriteFileContentArgument(input.toolCall.arguments);
  const existingContent = await fs.readFile(targetReportPath, "utf8");
  const normalizedWriteContent = writeContent === undefined ? "" : `${writeContent.trimEnd()}\n`;
  const containsExistingContent =
    normalizedWriteContent.includes(existingContent) ||
    normalizedWriteContent.replace(/\r\n/gu, "\n").includes(existingContent.replace(/\r\n/gu, "\n"));
  if (writeContent === undefined || !containsExistingContent) {
    return {
      error: {
        code: "INVALID_ARGUMENTS",
        message: redactSecrets(WRITE_FILE_LOSSY_REWRITE_MESSAGE, input.secrets)
      },
      path: redactSecrets(pathArgument, input.secrets)
    };
  }

  return undefined;
}

async function createOversizedSelectedReportReadRecoverableResult(input: {
  allowedOutputFileNames: ReadonlySet<string>;
  artifacts: WindowRunArtifacts;
  executionArguments: unknown;
  reportsRoot: string;
  secrets: readonly string[];
  toolCall: ChatCompletionRequestToolCall;
}): Promise<Record<string, unknown> | undefined> {
  if (input.toolCall.name !== "read_file") {
    return undefined;
  }

  const pathArgument = getToolPathArgument(input.executionArguments);
  if (pathArgument === undefined) {
    return undefined;
  }

  const reportFileName = toQueriedReportFileName(pathArgument, input.artifacts);
  if (reportFileName === undefined || !input.allowedOutputFileNames.has(reportFileName)) {
    return undefined;
  }

  const targetReportPath = toSafeReportFilePathForExistenceCheck(input.reportsRoot, reportFileName);
  if (targetReportPath === undefined) {
    return undefined;
  }

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(targetReportPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  if (!stat.isFile() || stat.size <= DEFAULT_MAX_READ_BYTES) {
    return undefined;
  }

  return {
    error: {
      code: "INVALID_ARGUMENTS",
      message: redactSecrets(OVERSIZED_REPORT_READ_MESSAGE, input.secrets)
    },
    hint: redactSecrets(OVERSIZED_REPORT_READ_HINT, input.secrets),
    path: redactSecrets(reportFileName, input.secrets)
  };
}

function createInternalReportContentMetadataRecoverableResult(input: {
  secrets: readonly string[];
  toolCall: ChatCompletionRequestToolCall;
}): Record<string, unknown> | undefined {
  if (!isReportWriteTool(input.toolCall.name)) {
    return undefined;
  }

  const contentFragments = getWritableReportContentFragments(input.toolCall);
  const unsafeMetadata = findInternalReportContentMetadata(contentFragments);
  if (!unsafeMetadata) {
    return undefined;
  }

  const pathArgument = getReportTargetArgument(input.toolCall.name, input.toolCall.arguments);

  return {
    error: {
      code: "INVALID_ARGUMENTS",
      message: redactSecrets(
        `${REPORT_CONTENT_INTERNAL_METADATA_MESSAGE} 检测到：${unsafeMetadata}`,
        input.secrets
      )
    },
    hint: redactSecrets(REPORT_CONTENT_INTERNAL_METADATA_HINT, input.secrets),
    ...(pathArgument ? { path: redactSecrets(pathArgument, input.secrets) } : {})
  };
}

function createWindowFileIdentifierRecoverableResult(input: {
  secrets: readonly string[];
  toolCall: ChatCompletionRequestToolCall;
}): Record<string, unknown> | undefined {
  if (!isReportWriteTool(input.toolCall.name)) {
    return undefined;
  }

  if (
    !includesReportContentPattern(
      getWritableReportContentFragments(input.toolCall),
      REPORT_CONTENT_WINDOW_FILE_IDENTIFIER_PATTERN
    )
  ) {
    return undefined;
  }

  const pathArgument = getReportTargetArgument(input.toolCall.name, input.toolCall.arguments);

  return {
    error: {
      code: "INVALID_ARGUMENTS",
      message: redactSecrets(REPORT_CONTENT_WINDOW_FILE_IDENTIFIER_MESSAGE, input.secrets)
    },
    hint: redactSecrets(REPORT_CONTENT_WINDOW_FILE_IDENTIFIER_HINT, input.secrets),
    ...(pathArgument ? { path: redactSecrets(pathArgument, input.secrets) } : {})
  };
}

function createDraftOrTemplateStatusRecoverableResult(input: {
  secrets: readonly string[];
  toolCall: ChatCompletionRequestToolCall;
}): Record<string, unknown> | undefined {
  if (!isReportWriteTool(input.toolCall.name)) {
    return undefined;
  }

  if (
    !includesReportContentPattern(
      getWritableReportContentFragments(input.toolCall),
      REPORT_CONTENT_DRAFT_OR_TEMPLATE_STATUS_PATTERN
    )
  ) {
    return undefined;
  }

  const pathArgument = getReportTargetArgument(input.toolCall.name, input.toolCall.arguments);

  return {
    error: {
      code: "INVALID_ARGUMENTS",
      message: redactSecrets(REPORT_CONTENT_DRAFT_OR_TEMPLATE_STATUS_MESSAGE, input.secrets)
    },
    hint: redactSecrets(REPORT_CONTENT_DRAFT_OR_TEMPLATE_STATUS_HINT, input.secrets),
    ...(pathArgument ? { path: redactSecrets(pathArgument, input.secrets) } : {})
  };
}

function shouldRecordSuccessfulReportQuery(input: {
  returnedRecoverableToolError: boolean;
  toolCall: ChatCompletionRequestToolCall;
}): boolean {
  return (
    !input.returnedRecoverableToolError &&
    (input.toolCall.name === "read_file" || input.toolCall.name === "grep" || input.toolCall.name === READ_REPORT_EXCERPT_TOOL_NAME)
  );
}

function createBatchOutcomeCorrectionMessage(tracker: BatchOutcomeTracker): string {
  const missingOutputs = tracker.missingOutputFileNames().join("、");
  return [
    `上一轮尚未为本批次所有选中模板提供处理结果，缺少 outputFileName：${missingOutputs}。`,
    "下一轮只处理上述缺失 outputFileName；已完成处理结果的输出文件不要继续读取、编辑或重写。",
    "请对每个缺失 outputFileName 处理：待创建报告用 write_file 写入完整正文；已有报告先 grep 定位关键词或字段，再用 read_file 的 offset/limit 读取命中附近上下文，最后用 edit_file 或 multi_edit 精确修改；没有当前窗口明确证据时调用 mark_no_update。",
    "如果缺失模板没有当前窗口明确证据，立即调用 mark_no_update；不要为了无新增模板继续查询或修改其他报告。",
    "如果本批所有模板都没有可写入的新信息，最终文本必须严格返回 NO_UPDATE。",
    TOOL_CORRECTION_FORMAT_EXAMPLES
  ].join("\n");
}

function replaceBatchOutcomeCorrectionMessage(
  messages: ChatCompletionMessage[],
  correctionMessage: string
): void {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.startsWith(BATCH_OUTCOME_CORRECTION_PREFIX)
    ) {
      messages.splice(index, 1);
    }
  }

  messages.push({
    role: "user",
    content: correctionMessage
  });
}

function maxAutoFallbackSwitches(candidateCount: number): number {
  const rounds = DEFAULT_CONFIG.llmFailurePolicyDefaults.maxAutoFallbackRoundsPerWindow;

  return Math.max(0, candidateCount * Math.max(0, Math.floor(rounds)));
}

function formatModelCandidate(candidate: ModelFallbackCandidate): string {
  return `${candidate.providerDisplayName} / ${candidate.modelDisplayName}`;
}

export function createWindowRunService(options: WindowRunServiceOptions): WindowRunService {
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  type TokenPlanWaitRuntimeState = {
    activeWaiterCount: number;
    completedElapsedMs: number;
    startedAtMs?: number;
  };
  const tokenPlanWaitStateByJobId = new Map<string, TokenPlanWaitRuntimeState>();
  const enabledToolNames = options.enabledToolNames ?? DEFAULT_ENABLED_TOOL_NAMES;
  const enabledToolNameSet = new Set<string>(enabledToolNames);
  const toolDefinitions = getEnabledToolDefinitions(
    [...enabledToolNames],
    STAGED_CARD_TOOL_SCHEMA_OPTIONS
  ).map(toLlmToolDefinition);
  const toolInputSchemasByName = new Map(toolDefinitions.map((tool) => [tool.name, tool.inputSchema]));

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
    if (
      request.toolNames.length !== configuredToolNames.length ||
      request.toolNames.some((name, index) => name !== configuredToolNames[index])
    ) {
      throw new Error(
        `staged ${request.stage} stage received a tool list outside the configured whitelist`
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
    batch: TemplateBatchRuntimeBatch;
    batchLogger: TaskTextLogger;
    chatClient: RuntimeChatClient;
    contextBudget: StagedContextBudget;
    flowVersion: ExtractionFlowVersion;
    job: WindowRunJobInput;
    onTokenPlanWaitLog?(input: {
      error: Error;
      nextRetryDelayMs: number;
    }): Promise<void> | void;
    windowId: string;
    windowLabel: string;
    waitForRequestRetry?(delayMs: number): Promise<void>;
  }): {
    getUsage(): TokenUsage;
    model: StagedCardPipelineInput["model"];
  } {
    let usage = { ...EMPTY_USAGE };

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
      getUsage() {
        return { ...usage };
      },
      model: {
        async complete(request): Promise<StagedCardPipelineModelResponse> {
          const toolDefinitions = getStagedToolDefinitions(request);
          const requestCandidate = input.chatClient.currentCandidate();
          const secrets = await getReportRedactionSecrets(requestCandidate.providerConfigId);
          input.batchLogger.setSecrets(secrets);
          let completion: ChatCompletionResult;
          while (true) {
            try {
              completion = await input.chatClient.chatCompletion({
                messages: request.context.messages,
                tools: toolDefinitions,
                beforeCandidateAttempt: () => {
                  const currentBudget = resolveStagedContextBudget(input.chatClient.contextWindowTokens());
                  const toolSchemaChars = toolDefinitions.length === 0
                    ? 0
                    : Array.from(JSON.stringify(toolDefinitions)).length;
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
                  : { 字段批次ID: request.context.manifest.batchId }),
                上下文字符数: request.context.manifest.inputChars,
                ...createLlmFailureDiagnosticLogValue(error)
              });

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
              if (tokenPlanRetryDelayMs === undefined) {
                throw error;
              }

              await appendTokenPlanWaitLog(tokenPlanRetryDelayMs, request);
              await waitForTokenPlanReset(
                input.job.id,
                tokenPlanRetryDelayMs,
                input.waitForRequestRetry
              );
            }
          }
          const usageDelta = mapUsage(completion.normalizedUsage);
          usage = addUsage(usage, usageDelta);
          await input.batchLogger.append(["大模型返回"], {
            阶段: request.stage,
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
            : { 字段批次ID: decision.context.batchId }),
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

  async function executeWindowToolLoop(input: {
    artifacts: WindowRunArtifacts;
    batchIndex: number;
    batchMaxTemplatesPerCall: number;
    batchTotal: number;
    chatClient: RuntimeChatClient;
    job: WindowRunJobInput;
    manifestWindow: RuntimeWindowManifestWindow;
    taskLogger?: TaskTextLogger;
    totalWindowCount: number;
    toolLoopRoundReasonCounts: Map<ToolLoopRoundReason, number>;
    onRequestRetry?(input: { error: unknown; nextRetryDelayMs: number }): Promise<void> | void;
    waitForRequestRetry?(delayMs: number): Promise<void>;
    windowText: string;
  }): Promise<{ content: string; outcomes: BatchOutcome[]; usage: TokenUsage }> {
    const reportsRoot = toReportsRoot(input.artifacts);
    await fs.mkdir(reportsRoot, { recursive: true });

    let secrets = await getReportRedactionSecrets(input.chatClient.currentCandidate().providerConfigId);
    input.taskLogger?.setSecrets(secrets);
    const allowedOutputFileNames = new Set(input.artifacts.templates.map((template) => template.fileName));
    const outcomeTracker = createBatchOutcomeTracker(
      input.artifacts.templates.map((template) => ({
        templateId: template.id,
        templateName: template.name,
        outputFileName: template.fileName
      }))
    );
    const reportInventory = await createReportInventory({
      reportsRoot,
      templates: input.artifacts.templates
    });
    const templatePromptProfiles = buildTemplatePromptProfiles(input.artifacts.templates);
    const queriedReportFieldKeys = new Set<string>();
    const queriedReportFileNames = new Set<string>();
    const writtenReportFileNames = new Set<string>();
    const bashJobManager = new BashJobManager();
    const bashSessionId = `${input.job.id}:${input.manifestWindow.windowId}:batch-${input.batchIndex + 1}`;
    const bashSandbox = await createBashSandbox(reportsRoot, input.artifacts.project.rootPath);
    const messages: ChatCompletionMessage[] = [
      {
        role: "system",
        content: buildStableSystemPrompt({
          toolLoopInstruction: TOOL_LOOP_DEFAULTS.systemInstruction,
          windowInstructionLines: TOOL_LOOP_DEFAULTS.windowInstructionLines
        })
      },
      {
        role: "user",
        content: buildWindowUserPrompt({
          artifacts: input.artifacts,
          currentDate: toPromptDate(options.clock.now()),
          manifestWindow: input.manifestWindow,
          reportInventory,
          templatePromptProfiles,
          totalWindowCount: input.totalWindowCount,
          windowText: input.windowText
        })
      }
    ];
    let usage = { ...EMPTY_USAGE };
    let currentRoundIndex: number | undefined;
    let caughtWindowError: unknown;
    const recoverableToolErrorCounts = new Map<string, number>();
    const maxRepeatedRecoverableToolErrors = TOOL_LOOP_DEFAULTS.maxRepeatedRecoverableToolErrors;

    const persistBashSandboxReportChanges = async (): Promise<Record<string, unknown> | undefined> => {
      const syncResult = await syncBashSandboxReportsToReal({
        allowedOutputFileNames,
        onReportPersisted: async (reportFileName) => {
          await registerTemplateOutputReport({
            artifacts: input.artifacts,
            reportFileName
          });
          writtenReportFileNames.add(reportFileName);
          outcomeTracker.recordWritten(reportFileName);
        },
        queriedReportFileNames,
        reportsRoot,
        sandbox: bashSandbox,
        writtenReportFileNames
      });

      if (syncResult.sandboxRefreshReportFileNames.length > 0) {
        await syncRealReportsToBashSandbox(reportsRoot, bashSandbox, syncResult.sandboxRefreshReportFileNames);
      }

      if (syncResult.recoverableError === undefined) {
        return undefined;
      }

      const classification = classifyToolErrorForRuntime("bash", syncResult.recoverableError);
      guardRepeatedRecoverableToolError({
        counts: recoverableToolErrorCounts,
        error: syncResult.recoverableError,
        executionArguments: {},
        maxRepeatedRecoverableToolErrors,
        secrets,
        toolName: "bash"
      });
      return toRecoverableToolErrorResult({
        classification,
        executionArguments: {},
        error: syncResult.recoverableError,
        secrets,
        toolName: "bash"
      });
    };

    try {
      await input.taskLogger?.append(["上下文", "窗口"], {
        正在处理: `窗口 ${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
        窗口序号: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
        窗口文件: input.manifestWindow.textPath,
        章节范围: input.manifestWindow.submittedChapterRange,
        上下文章节范围: input.manifestWindow.contextChapterRange,
        规则快照: input.artifacts.rulesSnapshotPath,
        报告目录: path.relative(input.artifacts.project.rootPath, reportsRoot) || reportsRoot,
        批次: `${input.batchIndex + 1}/${input.batchTotal}`,
        分批策略: `按模板数量分批：每批最多 ${input.batchMaxTemplatesPerCall} 个模板`,
        模板: input.artifacts.templates.map((template) => ({
          模板ID: template.id,
          模板名称: template.name,
          输出文件: template.fileName
        })),
        模板Prompt压缩: templatePromptProfiles.map((profile) => ({
          模板ID: profile.templateId,
          模板名称: profile.templateName,
          输出文件: profile.outputFileName,
          模板Hash: profile.templateHash,
          压缩版本: profile.compressionVersion,
          原始字符数: profile.originalChars,
          卡片字符数: profile.profileChars,
          压缩率: Number(profile.compressionRatio.toFixed(4)),
          是否回退: profile.fallback,
          回退原因: profile.fallbackReason
        }))
      });

      for (let roundIndex = 0; ; roundIndex += 1) {
        currentRoundIndex = roundIndex + 1;
        const backgroundJobNote = bashJobManager.drainCompletedNoteForSession(bashSessionId);
        if (backgroundJobNote !== "") {
          const bashReportSyncError = await persistBashSandboxReportChanges();
          messages.push({
            role: "user",
            content:
              bashReportSyncError === undefined
                ? backgroundJobNote
                : `${backgroundJobNote}\n\nbash report sync result:\n${stringifyToolResult(bashReportSyncError, secrets)}`
          });
        }

        const requestCandidate = input.chatClient.currentCandidate();
        secrets = await getReportRedactionSecrets(requestCandidate.providerConfigId);
        input.taskLogger?.setSecrets(secrets);

        await input.taskLogger?.append(
          ["大模型请求", "Prompt"],
          serializeModelRequestForTaskLog({
            value: {
              供应商: requestCandidate.providerDisplayName,
              模型: requestCandidate.modelId,
              窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
              批次: `${input.batchIndex + 1}/${input.batchTotal}`,
              轮次: currentRoundIndex,
              messages
            },
            windowFileName: input.manifestWindow.fileName,
            windowText: input.windowText
          })
        );
        let completion: ChatCompletionResult;
        while (true) {
          try {
            completion = await input.chatClient.chatCompletion({
              messages,
              tools: toolDefinitions,
              onTokenPlanWait: async (nextRetryDelayMs) => {
                const error = new Error("MiniMax Token Plan 额度已用尽，等待额度窗口重置");
                await input.taskLogger?.append(["错误", "批次重试"], {
                  批次ID: `batch-${String(input.batchIndex + 1).padStart(4, "0")}`,
                  窗口ID: input.manifestWindow.windowId,
                  窗口序号: input.manifestWindow.index + 1,
                  窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
                  批次: `${input.batchIndex + 1}/${input.batchTotal}`,
                  轮次: currentRoundIndex,
                  错误: error.message,
                  下次重试延迟毫秒: nextRetryDelayMs,
                  上下文消息数: messages.length
                });
                await input.onRequestRetry?.({ error, nextRetryDelayMs });
              },
              onRequestPrepared: async (snapshot) => {
                const preparedCandidate = input.chatClient.currentCandidate();
                await input.taskLogger?.append(
                  ["大模型请求", "ProviderBody"],
                  serializeModelRequestForTaskLog({
                    value: {
                      供应商: preparedCandidate.providerDisplayName,
                      模型: preparedCandidate.modelId,
                      协议: snapshot.apiFormat,
                      请求URL: snapshot.url,
                      窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
                      批次: `${input.batchIndex + 1}/${input.batchTotal}`,
                      轮次: currentRoundIndex,
                      providerBody: snapshot.body
                    },
                    windowFileName: input.manifestWindow.fileName,
                    windowText: input.windowText
                  })
                );
              },
              waitForTokenPlan: (delayMs) =>
                waitForTokenPlanReset(input.job.id, delayMs, input.waitForRequestRetry)
            });
            break;
          } catch (error) {
            if (
              !(error instanceof OpenAiCompatibleRequestError) ||
              isNonRetryableContextLimitFailure(error, DEFAULT_CONFIG.llmFailurePolicyDefaults) ||
              isSensitiveInputFailure(error, DEFAULT_CONFIG.llmFailurePolicyDefaults)
            ) {
              throw error;
            }

            const tokenPlanRetryDelayMs =
              await input.chatClient.resolveTokenPlanRetryDelay(error);
            const retryDelayMs =
              tokenPlanRetryDelayMs ??
              options.templateBatchFailureRetryIntervalMs ??
              DEFAULT_CONFIG.extractionRuleDefaults.templateBatching.failureRetryIntervalMs;
            await input.taskLogger?.append(["错误", "批次重试"], {
              批次ID: `batch-${String(input.batchIndex + 1).padStart(4, "0")}`,
              窗口ID: input.manifestWindow.windowId,
              窗口序号: input.manifestWindow.index + 1,
              窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
              批次: `${input.batchIndex + 1}/${input.batchTotal}`,
              轮次: currentRoundIndex,
              错误: toSafeErrorMessage(error, secrets),
              下次重试延迟毫秒: retryDelayMs,
              上下文消息数: messages.length
            });
            await input.onRequestRetry?.({ error, nextRetryDelayMs: retryDelayMs });
            if (tokenPlanRetryDelayMs !== undefined) {
              await waitForTokenPlanReset(
                input.job.id,
                tokenPlanRetryDelayMs,
                input.waitForRequestRetry
              );
            } else if (input.waitForRequestRetry) {
              await input.waitForRequestRetry(retryDelayMs);
            } else {
              await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
            }
          }
        }
        const usageDelta = mapUsage(completion.normalizedUsage);
        usage = addUsage(usage, usageDelta);

        await input.taskLogger?.append(["大模型返回"], {
          轮次: currentRoundIndex,
          正文: redactSecrets(completion.content, secrets),
          工具调用: redactJsonValue(completion.toolCalls, secrets),
          Token使用: usageDelta
        });

        if (completion.toolCalls.length === 0) {
          const completionText = completion.content.trim();
          if (completionText === "NO_UPDATE" && outcomeTracker.outcomes().length === 0) {
            outcomeTracker.recordBatchNoUpdate("NO_UPDATE");
          }

          if (!outcomeTracker.isComplete()) {
            const correctionMessage =
              outcomeTracker.outcomes().length === 0 && completionText !== "NO_UPDATE"
                ? NO_TOOL_PROTOCOL_CORRECTION_MESSAGE
                : createBatchOutcomeCorrectionMessage(outcomeTracker);
            const retryReason =
              correctionMessage === NO_TOOL_PROTOCOL_CORRECTION_MESSAGE
                ? undefined
                : "missing_template_outcome";
            incrementToolLoopRoundReason(input.toolLoopRoundReasonCounts, retryReason);
            await input.taskLogger?.append(["上下文", "重试"], {
              原因: correctionMessage,
              ...toToolLoopRoundReasonLogFields(retryReason)
            });
            messages.push({
              role: "assistant",
              content: redactSecrets(completion.content, secrets)
            });
            if (correctionMessage === NO_TOOL_PROTOCOL_CORRECTION_MESSAGE) {
              messages.push({
                role: "user",
                content: correctionMessage
              });
            } else {
              replaceBatchOutcomeCorrectionMessage(messages, correctionMessage);
            }
            continue;
          }

          await input.taskLogger?.append(["上下文", "批次结果"], {
            窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
            批次: `${input.batchIndex + 1}/${input.batchTotal}`,
            处理结果: outcomeTracker.outcomes()
          });
          return {
            content: redactSecrets(completion.content, secrets),
            outcomes: outcomeTracker.outcomes(),
            usage
          };
        }

        const toolCalls = normalizeToolCalls(completion.toolCalls, roundIndex).map((toolCall) => {
          const inputSchema = toolInputSchemasByName.get(toolCall.name);
          const schemaNormalizedArguments = toToolCallArguments(
            normalizeToolArgumentsForSchema(inputSchema, toolCall.arguments)
          );
          const normalizedReadExecutionArguments = normalizeReadToolExecutionArguments({
            allowedOutputFileNames,
            artifacts: input.artifacts,
            manifestWindow: input.manifestWindow,
            toolCall: {
              ...toolCall,
              arguments: schemaNormalizedArguments
            }
          });
          const executionSourceArguments = normalizeWriteToolExecutionArguments({
            allowedOutputFileNames,
            artifacts: input.artifacts,
            secrets,
            toolCall: {
              ...toolCall,
              arguments: toToolCallArguments(normalizedReadExecutionArguments)
            }
          });
          const normalizesOutputPath = isReportWriteTool(toolCall.name) || toolCall.name === MARK_NO_UPDATE_TOOL_NAME;
          const executionArguments = redactWritableToolArguments(toolCall.name, executionSourceArguments, secrets);
          const replaySourceArguments = redactWritableToolArguments(
            toolCall.name,
            normalizesOutputPath ? executionSourceArguments : toolCall.arguments,
            secrets
          );
          const replayArguments = redactJsonValue(replaySourceArguments, secrets);

          return {
            ...toolCall,
            arguments: normalizesOutputPath ? toToolCallArguments(executionSourceArguments) : toolCall.arguments,
            executionArguments,
            replayArguments: toToolCallArguments(replayArguments)
          };
        });

        messages.push({
          role: "assistant",
          content: redactSecrets(completion.content, secrets),
          toolCalls: toolCalls.map((toolCall) => ({
            id: toolCall.id,
            name: toolCall.name,
            arguments: toolCall.replayArguments
          }))
        });

        for (const toolCall of toolCalls) {
          await input.taskLogger?.append(["工具调用", toolCall.name], {
            轮次: currentRoundIndex,
            工具调用ID: toolCall.id,
            模型原始输入: toolCall.replayArguments,
            实际执行输入: redactJsonValue(toolCall.executionArguments, secrets)
          });

          const toolNotEnabledRecoverableToolResult = createToolNotEnabledRecoverableResult({
            enabledToolNameSet,
            secrets,
            toolCall
          });
          const reportDiscoveryRecoverableToolResult =
            toolNotEnabledRecoverableToolResult === undefined
              ? interceptReportDiscoveryToolCall({
                  args: toolCall.executionArguments,
                  reportDirectoryPaths: [toProjectRelativeReportsRootPath(input.artifacts), "reports"],
                  reportInventory,
                  toolName: toolCall.name
                })
              : undefined;
          if (!toolNotEnabledRecoverableToolResult && !reportDiscoveryRecoverableToolResult) {
            await validateToolCallBeforeExecution({
              allowedOutputFileNames,
              artifacts: input.artifacts,
              enabledToolNameSet,
              queriedReportFileNames,
              reportsRoot,
              secrets,
              toolCall,
              writtenReportFileNames
            });
          }

          let toolResult: unknown;
          let returnedRecoverableToolError = false;
          let toolLoopRoundReason: ToolLoopRoundReason | undefined;
          const preExecutionRecoverableToolResult =
            toolNotEnabledRecoverableToolResult ??
            reportDiscoveryRecoverableToolResult ??
            createInternalReportContentMetadataRecoverableResult({
              secrets,
              toolCall
            }) ??
            createWindowFileIdentifierRecoverableResult({
              secrets,
              toolCall
            }) ??
            createDraftOrTemplateStatusRecoverableResult({
              secrets,
              toolCall
            }) ??
            (await createOversizedSelectedReportReadRecoverableResult({
              allowedOutputFileNames,
              artifacts: input.artifacts,
              executionArguments: toolCall.executionArguments,
              reportsRoot,
              secrets,
              toolCall
            })) ??
            (await createExistingReportWriteRecoverableResult({
              queriedReportFieldKeys,
              queriedReportFileNames,
              reportsRoot,
              secrets,
              toolCall,
              writtenReportFileNames
            }));
          if (preExecutionRecoverableToolResult) {
            const preExecutionRecoverableToolError = toRecoverableToolResultError(preExecutionRecoverableToolResult);
            const classification = classifyToolErrorForRuntime(toolCall.name, preExecutionRecoverableToolError);
            toolLoopRoundReason = classifyToolLoopRoundReason({
              allowedOutputFileNames,
              classification,
              error: preExecutionRecoverableToolError,
              executionArguments: toolCall.executionArguments,
              toolName: toolCall.name
            });
            incrementToolLoopRoundReason(input.toolLoopRoundReasonCounts, toolLoopRoundReason);
            guardRepeatedRecoverableToolError({
              counts: recoverableToolErrorCounts,
              error: preExecutionRecoverableToolError,
              executionArguments: toolCall.executionArguments,
              maxRepeatedRecoverableToolErrors,
              secrets,
              toolName: toolCall.name
            });
            returnedRecoverableToolError = true;
            toolResult = toClassifiedPreExecutionRecoverableToolResult({
              classification,
              error: preExecutionRecoverableToolError,
              executionArguments: toolCall.executionArguments,
              preExecutionResult: preExecutionRecoverableToolResult,
              secrets,
              toolName: toolCall.name
            });
          } else {
            try {
              assertReadToolExecutionScope({
                allowedOutputFileNames,
                artifacts: input.artifacts,
                executionArguments: toolCall.executionArguments,
                manifestWindow: input.manifestWindow,
                toolName: toolCall.name
              });
              assertBashToolExecutionScope({
                executionArguments: toolCall.executionArguments,
                toolName: toolCall.name
              });
              const inputSchema = toolInputSchemasByName.get(toolCall.name);
              const validationErrors = validateToolArguments(inputSchema, toolCall.executionArguments);
              if (validationErrors.length > 0) {
                throw new ToolExecutionError(
                  `invalid args: ${formatToolValidationErrors(validationErrors)}`,
                  "INVALID_ARGUMENTS"
                );
              }
              toolResult = await executeBuiltinFileTool(toolCall.name, toolCall.executionArguments, {
                projectRoot: isBashToolFamily(toolCall.name) ? bashSandbox.reportsRoot : input.artifacts.project.rootPath,
                reportsRoot: isBashToolFamily(toolCall.name) ? bashSandbox.reportsRoot : reportsRoot,
                allowedReportFileNames: [...allowedOutputFileNames],
                readAliasRoots: [
                  {
                    token: input.manifestWindow.textPath,
                    root: path.join(input.artifacts.project.rootPath, input.manifestWindow.textPath)
                  },
                  {
                    token: input.manifestWindow.fileName,
                    root: path.join(input.artifacts.project.rootPath, input.manifestWindow.textPath)
                  }
                ],
                jobManager: bashJobManager,
                sessionId: bashSessionId,
                env: isBashToolFamily(toolCall.name) ? bashSandbox.env : undefined
              });
              if (isBashToolFamily(toolCall.name)) {
                const bashReportSyncError = await persistBashSandboxReportChanges();
                if (bashReportSyncError !== undefined) {
                  returnedRecoverableToolError = true;
                  toolResult = {
                    output: toolResult,
                    report_sync: bashReportSyncError
                  };
                }
              }
            } catch (error) {
              const classification = classifyToolErrorForRuntime(toolCall.name, error);
              if (!classification.recoverableByModel || !(error instanceof ToolExecutionError)) {
                throw error;
              }

              toolLoopRoundReason = classifyToolLoopRoundReason({
                allowedOutputFileNames,
                classification,
                error,
                executionArguments: toolCall.executionArguments,
                toolName: toolCall.name
              });
              incrementToolLoopRoundReason(input.toolLoopRoundReasonCounts, toolLoopRoundReason);
              guardRepeatedRecoverableToolError({
                counts: recoverableToolErrorCounts,
                error,
                executionArguments: toolCall.executionArguments,
                maxRepeatedRecoverableToolErrors,
                secrets,
                toolName: toolCall.name
              });

              returnedRecoverableToolError = true;
              const recoverableToolResult = toRecoverableToolErrorResult({
                classification,
                executionArguments: toolCall.executionArguments,
                error,
                secrets,
                toolName: toolCall.name
              });
              if (isBashToolFamily(toolCall.name)) {
                const bashReportSyncError = await persistBashSandboxReportChanges();
                toolResult =
                  bashReportSyncError === undefined
                    ? recoverableToolResult
                    : {
                        ...(isPlainRecord(recoverableToolResult)
                          ? recoverableToolResult
                          : { error: recoverableToolResult }),
                        report_sync: bashReportSyncError
                      };
              } else {
                toolResult = recoverableToolResult;
              }
            }
          }

          const visibleToolResult = projectToolResultForModel(toolCall.name, toolResult);
          await input.taskLogger?.append(["工具返回", toolCall.name], {
            轮次: currentRoundIndex,
            工具调用ID: toolCall.id,
            实际执行输入: redactJsonValue(toolCall.executionArguments, secrets),
            是否可恢复错误: returnedRecoverableToolError,
            ...toToolLoopRoundReasonLogFields(toolLoopRoundReason),
            返回内容: replaceWindowTextReferencesForTaskLog({
              value: visibleToolResult,
              windowFileName: input.manifestWindow.fileName,
              windowText: input.windowText
            })
          });
          if (shouldRecordSuccessfulReportQuery({ returnedRecoverableToolError, toolCall })) {
            recordReportQuery({
              allowedOutputFileNames,
              artifacts: input.artifacts,
              queriedReportFieldKeys,
              queriedReportFileNames,
              toolCall,
              toolResult
            });
          }

          if (
            isReportWriteTool(toolCall.name) &&
            !returnedRecoverableToolError &&
            reportWriteToolChanged(toolCall.name, toolResult)
          ) {
            const reportFileName = getReportTargetArgument(toolCall.name, toolCall.arguments);
            if (reportFileName === undefined) {
              throw new Error(`写工具 ${toolCall.name} 未提供报告目标`);
            }

            await registerTemplateOutputReport({
              artifacts: input.artifacts,
              reportFileName
            });
            recordSuccessfulReportWrite({
              allowedOutputFileNames,
              artifacts: input.artifacts,
              writtenReportFileNames,
              toolCall
            });
            outcomeTracker.recordWritten(reportFileName);
            await syncRealReportToBashSandbox(reportsRoot, bashSandbox, reportFileName);
          }

          if (toolCall.name === MARK_NO_UPDATE_TOOL_NAME && !returnedRecoverableToolError) {
            const noUpdatePath = getToolPathArgument(toolCall.arguments);
            const noUpdateReason =
              isPlainRecord(toolCall.arguments) && typeof toolCall.arguments.reason === "string"
                ? toolCall.arguments.reason
                : undefined;
            if (noUpdatePath === undefined || noUpdateReason === undefined) {
              throw new Error(`工具 ${toolCall.name} 未提供无更新 path/reason`);
            }

            outcomeTracker.recordNoUpdate(noUpdatePath, noUpdateReason);
          }

          messages.push({
            role: "tool",
            toolCallId: toolCall.id,
            name: toolCall.name,
            content: stringifyToolResult(visibleToolResult, secrets)
          });
        }

        if (
          !outcomeTracker.isComplete() &&
          outcomeTracker.outcomes().length > 0
        ) {
          const correctionMessage = createBatchOutcomeCorrectionMessage(outcomeTracker);
          const retryReason: ToolLoopRoundReason = "missing_template_outcome";
          incrementToolLoopRoundReason(input.toolLoopRoundReasonCounts, retryReason);
          await input.taskLogger?.append(["上下文", "重试"], {
            原因: correctionMessage,
            ...toToolLoopRoundReasonLogFields(retryReason)
          });
          replaceBatchOutcomeCorrectionMessage(messages, correctionMessage);
        }
      }
    } catch (error) {
      caughtWindowError = error;
      await input.taskLogger?.append(["错误", "窗口"], {
        ...(currentRoundIndex ? { 轮次: currentRoundIndex } : {}),
        错误: toSafeErrorMessage(error, secrets),
        Token使用: usage
      });
      throw error;
    } finally {
      await cleanupBashSandboxAfterWindow({
        bashJobManager,
        bashSandbox,
        taskLogger: input.taskLogger,
        windowError: caughtWindowError
      });
    }
  }

  async function createRuntimeChatClient(input: {
    batchId?: string;
    job: WindowRunJobInput;
    taskLogger?: TaskTextLogger;
  }): Promise<RuntimeChatClient> {
    const { job } = input;
    const providerConfigs = await options.providerStore.listProviderConfigs();
    const registry = createProviderRegistry({
      presets: getProviderPresets(),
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
    const fallbackPlan =
      job.input.modelSelectionMode === "auto"
        ? createModelFallbackPlan(
            providerConfigs.map((providerConfig) => ({
              id: providerConfig.id,
              displayName: providerConfig.displayName,
              enabled: providerConfig.enabled,
              hasApiKey: Boolean(providerConfig.apiKeyRef),
              models: providerConfig.models
            })),
            job.input.providerConfigId
          )
        : undefined;
    const initialCandidate = fallbackPlan?.current() ?? explicitCandidate();
    let currentCandidate = initialCandidate;
    let client = createClientForCandidate(currentCandidate);
    const maxSwitches = maxAutoFallbackSwitches(fallbackPlan?.candidateCount() ?? 0);

    function currentTokenPlanWaitContext(): MiniMaxTokenPlanWaitContext {
      const { provider } = registry.resolveModelRef(
        `${currentCandidate.providerConfigId}/${currentCandidate.modelId}`
      );
      return {
        apiKeyRef: provider.apiKeyRef,
        baseUrl: provider.baseUrl,
        modelId: currentCandidate.modelId,
        presetId: provider.presetId,
        providerConfigId: currentCandidate.providerConfigId
      };
    }

    function createClientForCandidate(candidate: ModelFallbackCandidate): OpenAiCompatibleClient {
      const { provider } = registry.resolveModelRef(`${candidate.providerConfigId}/${candidate.modelId}`);

      return new OpenAiCompatibleClient(provider, llmCredentialStore, {
        fetch: options.fetch
      });
    }

    return {
      currentCandidate() {
        return currentCandidate;
      },
      contextWindowTokens() {
        const { provider } = registry.resolveModelRef(
          `${currentCandidate.providerConfigId}/${currentCandidate.modelId}`
        );
        return provider.models.find((model) => model.id === currentCandidate.modelId)?.contextWindow;
      },
      async resolveTokenPlanRetryDelay(error) {
        return options.tokenPlanWaitGate?.recordFailure(
          currentTokenPlanWaitContext(),
          error
        );
      },
      async chatCompletion(chatInput) {
        let switchCount = 0;
        for (;;) {
          const tokenPlanWaitDelayMs = options.tokenPlanWaitGate?.getRemainingDelayMs(
            currentTokenPlanWaitContext()
          );
          if (tokenPlanWaitDelayMs !== undefined) {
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
            return await client.chatCompletion({
              providerId: currentCandidate.providerConfigId,
              modelId: currentCandidate.modelId,
              messages: chatInput.messages,
              tools: chatInput.tools,
              onRequestPrepared: chatInput.onRequestPrepared
            });
          } catch (error) {
            const classification = classifyLlmFailure(error, DEFAULT_CONFIG.llmFailurePolicyDefaults);
            if (
              job.input.modelSelectionMode !== "auto" ||
              fallbackPlan === undefined ||
              fallbackPlan.candidateCount() === 0 ||
              !classification.switchable ||
              switchCount >= maxSwitches
            ) {
              throw error;
            }

            const previousCandidate = currentCandidate;
            currentCandidate = fallbackPlan.advance() ?? previousCandidate;
            client = createClientForCandidate(currentCandidate);
            switchCount += 1;
            await input.taskLogger?.append(["上下文", "模型切换"], {
              ...(input.batchId ? { 批次ID: input.batchId } : {}),
              原因: classification.reason,
              从: formatModelCandidate(previousCandidate),
              到: formatModelCandidate(currentCandidate)
            });
            await options.onModelCandidateChanged?.({
              jobId: job.id,
              candidate: currentCandidate
            });
          }
        }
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
          templates: [template]
        })
      ])
    );
    const legacyRulesSemanticHashByTemplateId =
      flowVersion === STAGED_CARD_FLOW_VERSION
        ? new Map(
            input.artifacts.templates.map((template) => [
              template.id,
              createRulesSemanticHashForFlow({
                createBaseHash: createRulesHash,
                flowVersion: LEGACY_DIRECT_FLOW_VERSION,
                templates: [template]
              })
            ])
          )
        : undefined;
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
            isCoveredWithLegacyFlowFallback({
              coverageIndex: globalCoverageIndex,
              legacyRulesSemanticHash: legacyRulesSemanticHashByTemplateId?.get(template.id),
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
      legacyRulesSemanticHashByTemplateId,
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
    legacyRulesSemanticHashByTemplateId?: Map<string, string>;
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
            isCoveredWithLegacyFlowFallback({
              coverageIndex: input.globalCoverageIndex,
              legacyRulesSemanticHash: input.legacyRulesSemanticHashByTemplateId?.get(template.id),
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
      legacyRulesSemanticHashByTemplateId: input.legacyRulesSemanticHashByTemplateId,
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
    outcome: BatchOutcome;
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
    job: WindowRunJobInput;
    runPipelines(): Promise<void>;
    totalTemplateTargetCount: number;
  }): {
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
    let state: ParallelTemplateBatchRuntimeState | undefined;
    let activeJobId: string | null = null;
    let fatalAbortError: TemplateBatchPipelineAbortError | null = null;
    let activeWindowCount = 0;
    let inWindowRetryWaitCount = 0;
    const controlWaiters = new Set<() => void>();
    const retrySleepWaiters = new Set<() => void>();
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
        failureReason: source.failureReason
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
      await options.onRuntimeState(toRuntimeState(state));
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
      fatalAbortError ??= new TemplateBatchPipelineAbortError(toSafeErrorMessage(error), "fatal_config");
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

    async function finishTerminal(status: "completed" | "cancelled" | "deleted" | "failed", message?: string): Promise<void> {
      if (!state) {
        return;
      }
      state.status = status;
      state.failureReason = message;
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
          completedTemplateTargetCount: 0,
          skippedTemplateTargetCount: 0,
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
          await finishTerminal("completed");
          return { ok: true, state: cloneCurrentState()! };
        } catch (error) {
          if (error instanceof TemplateBatchPipelineAbortError) {
            if (error.code === "cancelled") {
              await finishTerminal("cancelled");
              return { ok: true, state: cloneCurrentState()! };
            }
            if (error.code === "deleted") {
              await finishTerminal("deleted");
              return { ok: true, state: cloneCurrentState()! };
            }
            const message = error.message || "Job failed";
            await finishTerminal("failed", message);
            return { ok: false, error: { code: "job_failed", message } };
          }

          const message = error instanceof Error ? error.message : "Job failed";
          fatalAbortError ??= new TemplateBatchPipelineAbortError(message, "fatal_config");
          wakeAllWaiters();
          await finishTerminal("failed", message);
          return { ok: false, error: { code: "job_failed", message } };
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
        state.completedTemplateTargetCount += progress.completedTemplateTargetCount;
        state.skippedTemplateTargetCount += progress.skippedTemplateTargetCount;
        state.executedTemplateTargetCount += progress.executedTemplateTargetCount;
        state.executedWindowElapsedMs += Math.max(0, progress.executedWindowElapsedMs ?? 0);
        state.usage = addUsage(state.usage, progress.usage);
        await saveState();
        await emit("job.window.completed", {
          jobId: input.job.id,
          completedTemplateTargetCount: progress.completedTemplateTargetCount,
          skippedTemplateTargetCount: progress.skippedTemplateTargetCount,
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

  function createLlmAdapter(input: {
    artifacts: WindowRunArtifacts;
    chatClient: RuntimeChatClient;
    context: WindowRunJobContext;
    job: WindowRunJobInput;
    totalWindowCount: number;
  }): JobLlmClient {
    return {
      async completeWindow({ window }) {
        const manifestWindow = getWindowMetadata(window);
        let secrets: string[] = [];
        const toolLoopRoundReasonCounts = new Map<ToolLoopRoundReason, number>();
        let wroteToolLoopRoundReasonSummary = false;

        const appendToolLoopRoundReasonSummary = async (): Promise<void> => {
          if (wroteToolLoopRoundReasonSummary) {
            return;
          }
          await options.taskLogger?.append(["上下文", "多轮原因汇总"], {
            窗口: `${manifestWindow.index + 1}/${input.totalWindowCount}`,
            原因计数: toToolLoopReasonCountRecord(toolLoopRoundReasonCounts)
          });
          wroteToolLoopRoundReasonSummary = true;
        };

        try {
          secrets = await getReportRedactionSecrets(input.chatClient.currentCandidate().providerConfigId);
          const coveragePlan = input.context.coveragePlanByWindowId.get(manifestWindow.windowId);
          if (!coveragePlan) {
            throw new Error(`Missing coverage plan for window ${manifestWindow.windowId}`);
          }

          if (coveragePlan.templatesToProcess.length === 0) {
            await options.taskLogger?.append(["上下文", "覆盖索引跳过窗口"], {
              窗口: `${manifestWindow.index + 1}/${input.totalWindowCount}`,
              窗口文件: manifestWindow.fileName
            });
            await appendToolLoopRoundReasonSummary();
            return {
              content: "skipped_covered",
              usage: { ...EMPTY_USAGE },
              fee: NO_TOOL_FEE,
              toolCalls: [],
              skipped: true
            };
          }

          const windowText = await readWindowText(input.artifacts.project, manifestWindow);
          const maxTemplatesPerCall = input.job.input.templateBatchSize;
          const templateBatches = planTemplateBatches({
            templates: coveragePlan.templatesToProcess,
            maxTemplatesPerCall
          });
          const templatesByOutputFileName = new Map(
            coveragePlan.templatesToProcess.map((template) => [template.fileName, template])
          );
          const contentParts: string[] = [];
          let usage = { ...EMPTY_USAGE };
          let coverageRecordCount = 0;

          for (const [templateBatchIndex, templateBatch] of templateBatches.entries()) {
            const result = await executeWindowToolLoop({
              artifacts: {
                ...input.artifacts,
                templates: templateBatch.templates
              },
              batchIndex: templateBatchIndex,
              batchMaxTemplatesPerCall: maxTemplatesPerCall,
              batchTotal: templateBatches.length,
              chatClient: input.chatClient,
              job: input.job,
              manifestWindow,
              taskLogger: options.taskLogger,
              totalWindowCount: input.totalWindowCount,
              toolLoopRoundReasonCounts,
              windowText
            });
            usage = addUsage(usage, result.usage);
            contentParts.push(result.content);

            for (const outcome of result.outcomes) {
              if (outcome.status !== "written" && outcome.status !== "no_update") {
                continue;
              }

              const template = templatesByOutputFileName.get(outcome.outputFileName);
              const rulesSemanticHash = template
                ? input.context.rulesSemanticHashByTemplateId.get(template.id)
                : undefined;
              if (!template) {
                continue;
              }
              if (!rulesSemanticHash) {
                throw new Error(`Missing rules semantic hash for template ${template.id}`);
              }

              input.context.globalCoverageIndex.recordCovered({
                ...createCoverageTarget({
                  artifacts: input.artifacts,
                  manifestWindow,
                  rulesSemanticHash,
                  template
                }),
                status: outcome.status,
                updatedAt: options.clock.now()
              });
              coverageRecordCount += 1;
            }
          }

          await appendToolLoopRoundReasonSummary();
          if (coverageRecordCount > 0) {
            await input.context.globalCoverageIndex.save();
            await options.taskLogger?.append(["上下文", "覆盖索引更新"], {
              索引路径: COVERAGE_INDEX_DEFAULTS.relativePath,
              窗口: `${manifestWindow.index + 1}/${input.totalWindowCount}`,
              新增或更新记录数: coverageRecordCount
            });
          }

          return {
            content: redactSecrets(contentParts.join("\n"), secrets),
            usage,
            fee: NO_TOOL_FEE,
            toolCalls: []
          };
        } catch (error) {
          try {
            await appendToolLoopRoundReasonSummary();
          } catch {
            // Preserve the original window failure; summary logging is diagnostic only on failure paths.
          }
          throw new Error(
            `窗口 ${manifestWindow.index + 1}/${input.totalWindowCount}（${manifestWindow.fileName}）执行失败：${toSafeErrorMessage(error, secrets)}`
          );
        }
      }
    };
  }

  async function runManifestWindowTemplateBatch(input: {
    artifacts: WindowRunArtifacts;
    batch: TemplateBatchRuntimeBatch;
    batchContext: BatchWindowRunJobContext;
    batchLogger: TaskTextLogger;
    batchTotal: number;
    chatClient: RuntimeChatClient;
    job: WindowRunJobInput;
    manifestWindow: RuntimeWindowManifestWindow;
    onRequestRetry(input: { error: unknown; nextRetryDelayMs: number }): Promise<void> | void;
    recoverSensitiveWindow(input: {
      batchId: string;
      batchLogger: TaskTextLogger;
      chatClient: RuntimeChatClient;
      manifestWindow: RuntimeWindowManifestWindow;
      totalWindowCount: number;
      waitForRequestRetry(delayMs: number): Promise<void>;
      windowText: string;
    }): Promise<SensitiveWindowRecoveryResult>;
    totalWindowCount: number;
    waitForRequestRetry(delayMs: number): Promise<void>;
  }): Promise<TemplateBatchPipelineProcessResult> {
    let secrets: string[] = [];
    const toolLoopRoundReasonCounts = new Map<ToolLoopRoundReason, number>();
    let wroteToolLoopRoundReasonSummary = false;

    const appendToolLoopRoundReasonSummary = async (): Promise<void> => {
      if (wroteToolLoopRoundReasonSummary) {
        return;
      }
      await input.batchLogger.append(["上下文", "多轮原因汇总"], {
        批次ID: input.batch.batchId,
        窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
        原因计数: toToolLoopReasonCountRecord(toolLoopRoundReasonCounts)
      });
      wroteToolLoopRoundReasonSummary = true;
    };

    try {
      secrets = await getReportRedactionSecrets(input.chatClient.currentCandidate().providerConfigId);
      const coveragePlan = input.batchContext.coveragePlanByWindowId.get(input.manifestWindow.windowId);
      if (!coveragePlan) {
        throw new Error(`Missing coverage plan for window ${input.manifestWindow.windowId}`);
      }

      if (coveragePlan.templatesToProcess.length === 0) {
        await input.batchLogger.append(["上下文", "覆盖索引跳过窗口"], {
          批次ID: input.batch.batchId,
          窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
          窗口文件: input.manifestWindow.fileName
        });
        await appendToolLoopRoundReasonSummary();
        return {
          completedTemplateTargetCount: input.batch.templates.length,
          skippedTemplateTargetCount: input.batch.templates.length,
          executedTemplateTargetCount: 0,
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
      const windowText = await readWindowText(input.artifacts.project, input.manifestWindow);
      const templatesByOutputFileName = new Map(
        coveragePlan.templatesToProcess.map((template) => [template.fileName, template])
      );
      const executeWindow = (
        manifestWindow: RuntimeWindowManifestWindow,
        effectiveWindowText: string
      ) =>
        executeWindowToolLoop({
          artifacts: {
            ...input.artifacts,
            templates: coveragePlan.templatesToProcess
          },
          batchIndex: input.batch.batchIndex,
          batchMaxTemplatesPerCall: input.job.input.templateBatchSize,
          batchTotal: input.batchTotal,
          chatClient: input.chatClient,
          job: input.job,
          manifestWindow,
          taskLogger: input.batchLogger,
          totalWindowCount: input.totalWindowCount,
          toolLoopRoundReasonCounts,
          onRequestRetry: input.onRequestRetry,
          waitForRequestRetry: input.waitForRequestRetry,
          windowText: effectiveWindowText
        });
      let skippedSensitiveWindow = false;
      let result: { content: string; outcomes: BatchOutcome[]; usage: TokenUsage };
      try {
        result = await executeWindow(input.manifestWindow, windowText);
      } catch (error) {
        if (!isSensitiveInputFailure(error, DEFAULT_CONFIG.llmFailurePolicyDefaults)) {
          throw error;
        }

        const sensitiveCandidate = input.chatClient.currentCandidate();
        await input.batchLogger.append(["错误", "输入敏感窗口触发"], {
          批次ID: input.batch.batchId,
          窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
          原章节范围: input.manifestWindow.submittedChapterRange,
          供应商: sensitiveCandidate.providerDisplayName,
          模型: sensitiveCandidate.modelId,
          ...createLlmFailureDiagnosticLogValue(error)
        });

        const recovery = await input.recoverSensitiveWindow({
          batchId: input.batch.batchId,
          batchLogger: input.batchLogger,
          chatClient: input.chatClient,
          manifestWindow: input.manifestWindow,
          totalWindowCount: input.totalWindowCount,
          waitForRequestRetry: input.waitForRequestRetry,
          windowText
        });
        await input.batchLogger.append(["上下文", "输入敏感章节跳过"], {
          批次ID: input.batch.batchId,
          窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
          原章节范围: input.manifestWindow.submittedChapterRange,
          跳过章节编号: recovery.skippedChapterIdentifiers,
          剩余提交章节数: recovery.remainingSubmittedChapterCount,
          重试章节范围: recovery.manifestWindow.submittedChapterRange,
          过滤后窗口文件: recovery.remainingSubmittedChapterCount > 0
            ? recovery.manifestWindow.textPath
            : "无（提交章节已全部跳过）"
        });

        if (recovery.remainingSubmittedChapterCount === 0) {
          skippedSensitiveWindow = true;
          result = createAllSensitiveNoUpdateResult(
            coveragePlan.templatesToProcess,
            recovery.claimProbeUsage()
          );
        } else {
          let recoveredResult: { content: string; outcomes: BatchOutcome[]; usage: TokenUsage };
          const retryCandidate = input.chatClient.currentCandidate();
          await input.batchLogger.append(["上下文", "输入敏感过滤后重试"], {
            批次ID: input.batch.batchId,
            窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
            原章节范围: input.manifestWindow.submittedChapterRange,
            跳过章节编号: recovery.skippedChapterIdentifiers,
            重试章节范围: recovery.manifestWindow.submittedChapterRange,
            剩余提交章节数: recovery.remainingSubmittedChapterCount,
            供应商: retryCandidate.providerDisplayName,
            模型: retryCandidate.modelId
          });
          try {
            recoveredResult = await executeWindow(recovery.manifestWindow, recovery.windowText);
          } catch (retryError) {
            const failedRetryCandidate = input.chatClient.currentCandidate();
            await input.batchLogger.append(["错误", "输入敏感过滤后重试失败"], {
              批次ID: input.batch.batchId,
              窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
              原章节范围: input.manifestWindow.submittedChapterRange,
              跳过章节编号: recovery.skippedChapterIdentifiers,
              重试章节范围: recovery.manifestWindow.submittedChapterRange,
              供应商: failedRetryCandidate.providerDisplayName,
              模型: failedRetryCandidate.modelId,
              ...createLlmFailureDiagnosticLogValue(retryError)
            });
            if (isSensitiveInputFailure(retryError, DEFAULT_CONFIG.llmFailurePolicyDefaults)) {
              throw new Error(
                `窗口已跳过输入敏感章节 ${recovery.skippedChapterIdentifiers.join("、")}，过滤后重试仍被供应商判定为输入敏感。`
              );
            }
            throw retryError;
          }
          const successfulRetryCandidate = input.chatClient.currentCandidate();
          await input.batchLogger.append(["上下文", "输入敏感过滤后重试结果"], {
            批次ID: input.batch.batchId,
            窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
            跳过章节编号: recovery.skippedChapterIdentifiers,
            重试章节范围: recovery.manifestWindow.submittedChapterRange,
            结果: "成功",
            供应商: successfulRetryCandidate.providerDisplayName,
            模型: successfulRetryCandidate.modelId,
            输入Token: recoveredResult.usage.inputTokens,
            输出Token: recoveredResult.usage.outputTokens,
            总Token: recoveredResult.usage.totalTokens
          });
          result = {
            ...recoveredResult,
            usage: addUsage(recoveredResult.usage, recovery.claimProbeUsage())
          };
        }
      }
      let coverageRecordCount = 0;

      for (const outcome of result.outcomes) {
        if (!templatesByOutputFileName.has(outcome.outputFileName)) {
          continue;
        }
        if (
          await recordBatchCoverageOutcome({
            artifacts: input.artifacts,
            batchContext: input.batchContext,
            batchLogger: input.batchLogger,
            manifestWindow: input.manifestWindow,
            outcome
          })
        ) {
          coverageRecordCount += 1;
        }
      }

      await appendToolLoopRoundReasonSummary();
      if (coverageRecordCount > 0) {
        await input.batchContext.globalCoverageIndex.save();
        await input.batchContext.batchCoverageIndex.save();
        await input.batchLogger.append(["上下文", "覆盖索引更新"], {
          批次ID: input.batch.batchId,
          全局索引路径: COVERAGE_INDEX_DEFAULTS.relativePath,
          批次索引路径: input.batchContext.batchCoverageRelativePath,
          窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
          新增或更新记录数: coverageRecordCount
        });
      }

      const progress = {
        completedTemplateTargetCount: input.batch.templates.length,
        skippedTemplateTargetCount: skippedSensitiveWindow
          ? input.batch.templates.length
          : input.batch.templates.length - coveragePlan.templatesToProcess.length,
        executedTemplateTargetCount: skippedSensitiveWindow
          ? 0
          : coveragePlan.templatesToProcess.length,
        usage: result.usage
      };
      await options.taskLogger?.append(
        ["简要流程", "执行成功"],
        createBatchBriefLogValue({
          batch: input.batch,
          manifestWindow: input.manifestWindow,
          templates: coveragePlan.templatesToProcess,
          totalWindowCount: input.totalWindowCount
        })
      );
      return progress;
    } catch (error) {
      try {
        await appendToolLoopRoundReasonSummary();
      } catch {
        // Preserve the original window failure; summary logging is diagnostic only on failure paths.
      }
      if (error instanceof TemplateBatchPipelineAbortError) {
        throw error;
      }
      if (error instanceof OpenAiCompatibleRequestError) {
        if (isNonRetryableContextLimitFailure(error, DEFAULT_CONFIG.llmFailurePolicyDefaults)) {
          throw new Error(`上下文超限，无法继续当前窗口：${toSafeErrorMessage(error, secrets)}`);
        }
        throw error;
      }
      throw new Error(
        `窗口 ${input.manifestWindow.index + 1}/${input.totalWindowCount}（${input.manifestWindow.fileName}），批次 ${input.batch.batchId} 执行失败：${toSafeErrorMessage(error, secrets)}`
      );
    }
  }

  async function runStagedManifestWindowTemplateBatch(input: {
    artifacts: WindowRunArtifacts;
    batch: TemplateBatchRuntimeBatch;
    batchContext: BatchWindowRunJobContext;
    batchLogger: TaskTextLogger;
    chatClient: RuntimeChatClient;
    job: WindowRunJobInput;
    manifestWindow: RuntimeWindowManifestWindow;
    recordFailedUsage(usage: TokenUsage): Promise<void>;
    recoverSensitiveWindow(input: {
      batchId: string;
      batchLogger: TaskTextLogger;
      chatClient: RuntimeChatClient;
      manifestWindow: RuntimeWindowManifestWindow;
      totalWindowCount: number;
      waitForRequestRetry(delayMs: number): Promise<void>;
      windowText: string;
    }): Promise<SensitiveWindowRecoveryResult>;
    shouldAbort(): unknown;
    totalWindowCount: number;
    waitForRequestRetry(delayMs: number): Promise<void>;
    waitForRunPermission(): Promise<void>;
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
    let usage = { ...EMPTY_USAGE };
    let coverageRecordCount = 0;
    let sensitiveSkippedTemplateCount = 0;
    let activeModelAdapter: ReturnType<typeof createStagedRuntimeModelAdapter> | undefined;

    try {
      for (const template of coveragePlan.templatesToProcess) {
        await input.waitForRunPermission();
        const abort = input.shouldAbort();
        if (abort) {
          throw abort;
        }

      const promptProfile = buildTemplatePromptProfile({
        defaults: TEMPLATE_PROMPT_PROFILE_DEFAULTS,
        template: {
          id: template.id,
          name: template.name,
          fileName: template.fileName,
          body: template.body
        },
        templateHash: createTemplatePromptHash(template)
      });
      const reportPath = path.join(reportRelativeRoot, template.fileName);
      const reportRelativePath = path.relative(input.artifacts.project.rootPath, reportPath).replace(/\\/gu, "/");
      const rulesSemanticHash = input.batchContext.rulesSemanticHashByTemplateId.get(template.id);
      if (!rulesSemanticHash) {
        throw new Error(`Missing rules semantic hash for staged template ${template.id}`);
      }
      const modelAdapter = createStagedRuntimeModelAdapter({
        batch: input.batch,
        batchLogger: input.batchLogger,
        chatClient: input.chatClient,
        contextBudget,
        flowVersion: STAGED_CARD_FLOW_VERSION,
        job: input.job,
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
        windowId: input.manifestWindow.windowId,
        windowLabel: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
        waitForRequestRetry: input.waitForRequestRetry
      });
      activeModelAdapter = modelAdapter;
      let rawWindowSensitiveAttempt = 1;
      let didRegisterReport = false;
      const reportLockKey = `${input.artifacts.book.id}\u001f${template.fileName}`;
      const pipelineInput: StagedCardPipelineInput = {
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
          promptProfile: renderTemplatePromptProfileCard(promptProfile),
          mergeRules: promptProfile.body,
          boundaryProfile: resolveStagedBoundaryProfile(template.fileName)
        },
        reportRelativePath,
        defaults: DEFAULT_CONFIG.stagedCardFlowDefaults,
        rulesSemanticHash,
        model: modelAdapter.model,
        sensitiveInput: createStagedSensitiveInputRuntimeHandling({
          batchLogger: input.batchLogger,
          chatClient: input.chatClient,
          resolveAttempt: (manifest) => manifest.containsRawNovelText ? rawWindowSensitiveAttempt : 1
        }),
        contextWindowTokens: contextBudget.contextWindowTokens,
        estimatedCharsPerToken: contextBudget.estimatedCharsPerToken,
        toolSchemaChars: STAGED_MERGE_TOOL_SCHEMA_CHARS,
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
        waitForRunPermission: input.waitForRunPermission,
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
          const tags = ["工具参数错误", event.toolName] as const;
          const value = {
            候选卡片ID: event.candidateId,
            合并模式: event.mergeMode,
            ...(event.batchId === undefined ? {} : { 字段批次ID: event.batchId }),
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
            // Candidate extraction is report-independent and can proceed in parallel
            // for different templates. Once its reusable artifact is persisted, the
            // report/index transaction runs under one shared formal-report lock.
            await extractStagedCardArtifact(effectiveInput);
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

        const recovery = await input.recoverSensitiveWindow({
          batchId: input.batch.batchId,
          batchLogger: input.batchLogger,
          chatClient: input.chatClient,
          manifestWindow: input.manifestWindow,
          totalWindowCount: input.totalWindowCount,
          waitForRequestRetry: input.waitForRequestRetry,
          windowText: rawNovelText
        });
        usage = addUsage(usage, recovery.claimProbeUsage());
        await input.batchLogger.append(["上下文", "输入敏感章节跳过"], {
          批次ID: input.batch.batchId,
          窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
          原章节范围: input.manifestWindow.submittedChapterRange,
          跳过章节编号: recovery.skippedChapterIdentifiers,
          剩余提交章节数: recovery.remainingSubmittedChapterCount,
          重试章节范围: recovery.manifestWindow.submittedChapterRange,
          过滤后窗口文件: recovery.remainingSubmittedChapterCount > 0
            ? recovery.manifestWindow.textPath
            : "无（提交章节已全部跳过）"
        });

        if (recovery.remainingSubmittedChapterCount === 0) {
          usage = addUsage(usage, modelAdapter.getUsage());
          activeModelAdapter = undefined;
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

        rawWindowSensitiveAttempt += 1;
        const retryCandidate = input.chatClient.currentCandidate();
        await input.batchLogger.append(["上下文", "输入敏感过滤后重试"], {
          批次ID: input.batch.batchId,
          窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
          原章节范围: input.manifestWindow.submittedChapterRange,
          跳过章节编号: recovery.skippedChapterIdentifiers,
          重试章节范围: recovery.manifestWindow.submittedChapterRange,
          剩余提交章节数: recovery.remainingSubmittedChapterCount,
          供应商: retryCandidate.providerDisplayName,
          模型: retryCandidate.modelId
        });
        const recoveredInput: StagedCardPipelineInput = {
          ...pipelineInput,
          window: {
            windowId: recovery.manifestWindow.windowId,
            windowHash: recovery.manifestWindow.windowHash,
            chapterRange: recovery.manifestWindow.submittedChapterRange,
            chapterTitles: [...recovery.manifestWindow.submittedChapterTitles],
            rawNovelText: recovery.windowText
          }
        };
        try {
          result = await executePipeline(recoveredInput);
        } catch (retryError) {
          const failedRetryCandidate = input.chatClient.currentCandidate();
          await input.batchLogger.append(["错误", "输入敏感过滤后重试失败"], {
            批次ID: input.batch.batchId,
            窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
            原章节范围: input.manifestWindow.submittedChapterRange,
            跳过章节编号: recovery.skippedChapterIdentifiers,
            重试章节范围: recovery.manifestWindow.submittedChapterRange,
            供应商: failedRetryCandidate.providerDisplayName,
            模型: failedRetryCandidate.modelId,
            ...createLlmFailureDiagnosticLogValue(retryError)
          });
          throw retryError;
        }
        const successfulRetryCandidate = input.chatClient.currentCandidate();
        const recoveredUsage = modelAdapter.getUsage();
        await input.batchLogger.append(["上下文", "输入敏感过滤后重试结果"], {
          批次ID: input.batch.batchId,
          窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
          跳过章节编号: recovery.skippedChapterIdentifiers,
          重试章节范围: recovery.manifestWindow.submittedChapterRange,
          结果: "成功",
          供应商: successfulRetryCandidate.providerDisplayName,
          模型: successfulRetryCandidate.modelId,
          输入Token: recoveredUsage.inputTokens,
          输出Token: recoveredUsage.outputTokens,
          总Token: recoveredUsage.totalTokens
        });
      }

      usage = addUsage(usage, modelAdapter.getUsage());
      activeModelAdapter = undefined;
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
      await input.batchContext.globalCoverageIndex.save();
      await input.batchContext.batchCoverageIndex.save();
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
      usage
    };
    } catch (error) {
      const failedUsage = activeModelAdapter === undefined
        ? usage
        : addUsage(usage, activeModelAdapter.getUsage());
      await input.recordFailedUsage(failedUsage);
      throw error;
    }
  }

  return {
    async runJobWindows({ artifacts, job }) {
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

      const batchArtifactsById = new Map<string, WindowRunArtifacts>();
      const batchLoggerById = new Map<string, TaskTextLogger>();
      const batchContextById = new Map<string, BatchWindowRunJobContext>();
      const batchChatClientById = new Map<string, RuntimeChatClient>();
      const batchByTemplateId = new Map<string, TemplateBatchRuntimeBatch>();
      const sensitiveRecoveryByWindowKey = new Map<string, Promise<SensitiveWindowRecoveryResult>>();

      const recoverSensitiveWindow = async (input: {
        batchId: string;
        batchLogger: TaskTextLogger;
        chatClient: RuntimeChatClient;
        manifestWindow: RuntimeWindowManifestWindow;
        totalWindowCount: number;
        waitForRequestRetry(delayMs: number): Promise<void>;
        windowText: string;
      }): Promise<SensitiveWindowRecoveryResult> => {
        const cacheKey = `${input.manifestWindow.windowId}:${input.manifestWindow.windowHash}`;
        const cached = sensitiveRecoveryByWindowKey.get(cacheKey);
        if (cached) {
          await input.batchLogger.append(["上下文", "输入敏感逐章探测复用"], {
            批次ID: input.batchId,
            窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
            原章节范围: input.manifestWindow.submittedChapterRange,
            复用状态: "等待同一窗口正在进行的逐章探测"
          });
          try {
            return await cached;
          } catch (error) {
            await input.batchLogger.append(["错误", "输入敏感逐章探测复用失败"], {
              批次ID: input.batchId,
              窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
              原章节范围: input.manifestWindow.submittedChapterRange,
              ...createLlmFailureDiagnosticLogValue(error)
            });
            throw error;
          }
        }

        const recoveryPromise = (async (): Promise<SensitiveWindowRecoveryResult> => {
          const chapters = parseWindowChaptersForSensitiveProbe({
            manifestWindow: input.manifestWindow,
            windowText: input.windowText
          });
          const initialCandidate = input.chatClient.currentCandidate();
          await input.batchLogger.append(["上下文", "输入敏感逐章探测"], {
            批次ID: input.batchId,
            窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
            原章节范围: input.manifestWindow.submittedChapterRange,
            探测章节数: chapters.length,
            供应商: initialCandidate.providerDisplayName,
            模型: initialCandidate.modelId,
            探测方式: "每章仅发送一条 user 消息，不带系统提示、模板、相邻章节和工具"
          });

          const sensitiveChapterIndexes = new Set<number>();
          let probeUsage = { ...EMPTY_USAGE };
          for (const [probeIndex, chapter] of chapters.entries()) {
            const candidateBeforeRequest = input.chatClient.currentCandidate();
            const probeProgress = `${probeIndex + 1}/${chapters.length}`;
            await input.batchLogger.append(["上下文", "输入敏感逐章探测请求"], {
              批次ID: input.batchId,
              窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
              章节编号: chapter.identifier,
              探测进度: probeProgress,
              字符数: chapter.text.length,
              供应商: candidateBeforeRequest.providerDisplayName,
              模型: candidateBeforeRequest.modelId,
              消息数: 1,
              工具数: 0
            });
            try {
              const completion = await input.chatClient.chatCompletion({
                messages: [{ role: "user", content: chapter.text }],
                tools: [],
                onRequestPrepared: async (snapshot) => {
                  const preparedCandidate = input.chatClient.currentCandidate();
                  await input.batchLogger.append(["大模型请求", "输入敏感逐章探测"], {
                    批次ID: input.batchId,
                    窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
                    章节编号: chapter.identifier,
                    探测进度: probeProgress,
                    供应商: preparedCandidate.providerDisplayName,
                    模型: preparedCandidate.modelId,
                    协议: snapshot.apiFormat,
                    请求阶段: "请求体已构造，即将发送",
                    消息数: 1,
                    工具数: 0
                  });
                },
                onTokenPlanWait: async (nextRetryDelayMs) => {
                  await input.batchLogger.append(["错误", "输入敏感逐章探测重试"], {
                    批次ID: input.batchId,
                    窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
                    章节编号: chapter.identifier,
                    探测进度: probeProgress,
                    下次重试延迟毫秒: nextRetryDelayMs
                  });
                },
                waitForTokenPlan: (delayMs) =>
                  waitForTokenPlanReset(job.id, delayMs, input.waitForRequestRetry)
              });
              const chapterUsage = mapUsage(completion.normalizedUsage);
              probeUsage = addUsage(probeUsage, chapterUsage);
              const candidateAfterRequest = input.chatClient.currentCandidate();
              await input.batchLogger.append(["上下文", "输入敏感逐章探测结果"], {
                批次ID: input.batchId,
                窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
                章节编号: chapter.identifier,
                探测进度: probeProgress,
                结果: "通过",
                供应商: candidateAfterRequest.providerDisplayName,
                模型: candidateAfterRequest.modelId,
                输入Token: chapterUsage.inputTokens,
                输出Token: chapterUsage.outputTokens,
                总Token: chapterUsage.totalTokens
              });
            } catch (error) {
              if (isSensitiveInputFailure(error, DEFAULT_CONFIG.llmFailurePolicyDefaults)) {
                sensitiveChapterIndexes.add(chapter.chapterIndex);
                const sensitiveCandidate = input.chatClient.currentCandidate();
                await input.batchLogger.append(["上下文", "输入敏感逐章探测结果"], {
                  批次ID: input.batchId,
                  窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
                  章节编号: chapter.identifier,
                  探测进度: probeProgress,
                  结果: "输入敏感",
                  供应商: sensitiveCandidate.providerDisplayName,
                  模型: sensitiveCandidate.modelId,
                  ...createLlmFailureDiagnosticLogValue(error)
                });
                continue;
              }
              const failedCandidate = input.chatClient.currentCandidate();
              await input.batchLogger.append(["错误", "输入敏感逐章探测失败"], {
                批次ID: input.batchId,
                窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
                原章节范围: input.manifestWindow.submittedChapterRange,
                章节编号: chapter.identifier,
                探测进度: probeProgress,
                供应商: failedCandidate.providerDisplayName,
                模型: failedCandidate.modelId,
                已通过章节数: probeIndex - sensitiveChapterIndexes.size,
                已定位敏感章节数: sensitiveChapterIndexes.size,
                ...createLlmFailureDiagnosticLogValue(error)
              });
              throw error;
            }
          }

          if (sensitiveChapterIndexes.size === 0) {
            await input.batchLogger.append(["错误", "输入敏感章节定位"], {
              批次ID: input.batchId,
              窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
              原章节范围: input.manifestWindow.submittedChapterRange,
              错误: "窗口整体触发输入敏感，但所有单章探测均通过，无法安全定位应跳过的章节。"
            });
            throw new Error(
              `窗口 ${input.manifestWindow.index + 1}/${input.totalWindowCount} 整体触发输入敏感，但所有单章探测均通过，无法自动隔离。`
            );
          }

          const filtered = createSensitiveFilteredWindow({
            chapters,
            manifestWindow: input.manifestWindow,
            sensitiveChapterIndexes
          });
          if (filtered.remainingSubmittedChapterCount > 0) {
            const filteredAbsolutePath = path.join(
              reportArtifacts.project.rootPath,
              filtered.manifestWindow.textPath
            );
            await fs.mkdir(path.dirname(filteredAbsolutePath), { recursive: true });
            await fs.writeFile(filteredAbsolutePath, filtered.windowText, "utf8");
          }

          await input.batchLogger.append(["上下文", "输入敏感章节定位结果"], {
            批次ID: input.batchId,
            窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
            原章节范围: input.manifestWindow.submittedChapterRange,
            跳过章节编号: filtered.skippedChapterIdentifiers,
            剩余上下文章节数: filtered.remainingContextChapterCount,
            剩余提交章节数: filtered.remainingSubmittedChapterCount,
            重试章节范围: filtered.manifestWindow.submittedChapterRange,
            过滤后窗口文件: filtered.remainingSubmittedChapterCount > 0
              ? filtered.manifestWindow.textPath
              : "无（提交章节已全部跳过）"
          });
          await options.taskLogger?.append(["简要流程", "输入敏感章节跳过"], {
            窗口: `${input.manifestWindow.index + 1}/${input.totalWindowCount}`,
            章节范围: input.manifestWindow.submittedChapterRange,
            跳过章节编号: filtered.skippedChapterIdentifiers,
            剩余提交章节数: filtered.remainingSubmittedChapterCount
          });

          let probeUsageClaimed = false;
          return {
            ...filtered,
            claimProbeUsage() {
              if (probeUsageClaimed) {
                return { ...EMPTY_USAGE };
              }
              probeUsageClaimed = true;
              return { ...probeUsage };
            }
          };
        })();
        sensitiveRecoveryByWindowKey.set(cacheKey, recoveryPromise);

        try {
          return await recoveryPromise;
        } catch (error) {
          if (sensitiveRecoveryByWindowKey.get(cacheKey) === recoveryPromise) {
            sensitiveRecoveryByWindowKey.delete(cacheKey);
          }
          throw error;
        }
      };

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
          baseFileNamePrefix: batch.batchId
        }));
        const batchCoverageRelativePath = toTemplateBatchCoverageRelativePath(job.id, batch.batchId);
        const batchContext = await createBatchWindowRunJobContext({
          artifacts: batchArtifacts,
          batchCoverageRelativePath,
          globalCoverageIndex: context.globalCoverageIndex,
          job,
          legacyRulesSemanticHashByTemplateId: context.legacyRulesSemanticHashByTemplateId,
          rulesSemanticHashByTemplateId: context.rulesSemanticHashByTemplateId,
          totalWindowCount: reportArtifacts.runtimeWindowManifest.windows.length
        });
        const batchChatClient = await createRuntimeChatClient({
          batchId: batch.batchId,
          job,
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
        : await createRuntimeChatClient({ job, taskLogger: options.taskLogger });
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

      async function bootstrapLegacyReportIndexes(input: {
        phase: "preflight" | "postflight";
      }): Promise<void> {
        const flowVersion = resolveFlowVersion(job);
        const isLegacyFlow = flowVersion === LEGACY_DIRECT_FLOW_VERSION;
        const isStagedFlow = flowVersion === STAGED_CARD_FLOW_VERSION;
        const allTargetsAreAlreadyCovered = context.coverageSummary.processedTemplateTargetCount === 0;
        const hasMixedCoveredAndPendingTargets =
          job.input.skipAlreadyExtracted &&
          context.coverageSummary.skippedTemplateTargetCount > 0 &&
          context.coverageSummary.processedTemplateTargetCount > 0;
        const shouldBootstrapLegacy =
          input.phase === "preflight" ? allTargetsAreAlreadyCovered : hasMixedCoveredAndPendingTargets;
        const shouldBootstrapStaged =
          input.phase === "preflight" &&
          job.input.skipAlreadyExtracted &&
          context.coverageSummary.skippedTemplateTargetCount > 0;

        if (
          (!isLegacyFlow || !shouldBootstrapLegacy) &&
          (!isStagedFlow || !shouldBootstrapStaged)
        ) {
          return;
        }

        let bootstrapUsage = { ...EMPTY_USAGE };
        try {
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
            const promptProfile = buildTemplatePromptProfile({
              defaults: TEMPLATE_PROMPT_PROFILE_DEFAULTS,
              template: {
                id: template.id,
                name: template.name,
                fileName: template.fileName,
                body: template.body
              },
              templateHash: createTemplatePromptHash(template)
            });
            const reportPath = path.join(toReportsRoot(batchArtifacts), template.fileName);
            const reportRelativePath = path
              .relative(batchArtifacts.project.rootPath, reportPath)
              .replace(/\\/gu, "/");
            const contextBudget = resolveStagedContextBudget(chatClient.contextWindowTokens());
            const bootstrapWindowId = `${isLegacyFlow ? "legacy" : "staged"}-index-bootstrap-${template.id}`;
            const modelAdapter = createStagedRuntimeModelAdapter({
              batch,
              batchLogger,
              chatClient,
              contextBudget,
              flowVersion,
              job,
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
              windowId: bootstrapWindowId,
              windowLabel: "旧报告索引补建",
              waitForRequestRetry: runtimeControls.waitForInWindowRetry
            });
            try {
              const result = await ensureStagedCardReportIndex({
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
                  promptProfile: renderTemplatePromptProfileCard(promptProfile),
                  mergeRules: promptProfile.body,
                  boundaryProfile: resolveStagedBoundaryProfile(template.fileName)
                },
                reportRelativePath,
                defaults: DEFAULT_CONFIG.stagedCardFlowDefaults,
                rulesSemanticHash,
                model: modelAdapter.model,
                sensitiveInput: createStagedSensitiveInputRuntimeHandling({
                  batchLogger,
                  chatClient
                }),
                contextWindowTokens: contextBudget.contextWindowTokens,
                estimatedCharsPerToken: contextBudget.estimatedCharsPerToken,
                toolSchemaChars: STAGED_MERGE_TOOL_SCHEMA_CHARS,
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
                waitForRunPermission: runtimeControls.waitForRunPermission,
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
                  ["上下文", isLegacyFlow ? "旧任务报告卡索引补建" : "迁移任务报告卡索引补建"],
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
              bootstrapUsage = addUsage(bootstrapUsage, modelAdapter.getUsage());
            }
          }
        } finally {
          await runtimeControls.recordAuxiliaryUsage(bootstrapUsage);
        }
      }

      runtimeControls = createParallelTemplateBatchRuntimeFacade({
        job,
        totalTemplateTargetCount: runtimeInput.windows.length * reportArtifacts.templates.length,
        async runPipelines() {
          await bootstrapLegacyReportIndexes({ phase: "preflight" });
          await runTemplateBatchPipelines({
            batches: templateBatches,
            windows: pipelineWindows,
            retryIntervalMs,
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
                const result =
                  resolveFlowVersion(job) === STAGED_CARD_FLOW_VERSION
                    ? await runStagedManifestWindowTemplateBatch({
                        artifacts: batchArtifacts,
                        batch,
                        batchContext,
                        batchLogger,
                        chatClient: batchChatClient,
                        job,
                        manifestWindow,
                        recordFailedUsage: runtimeControls.recordAuxiliaryUsage,
                        recoverSensitiveWindow,
                        shouldAbort: runtimeControls.shouldAbort,
                        totalWindowCount: runtimeInput.windows.length,
                        waitForRequestRetry: runtimeControls.waitForInWindowRetry,
                        waitForRunPermission: runtimeControls.waitForRunPermission
                      })
                    : await runManifestWindowTemplateBatch({
                        artifacts: batchArtifacts,
                        batch,
                        batchContext,
                        batchLogger,
                        batchTotal: templateBatches.length,
                        chatClient: batchChatClient,
                        job,
                        manifestWindow,
                        onRequestRetry({ error, nextRetryDelayMs }) {
                          return options.taskLogger?.append(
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
                        recoverSensitiveWindow,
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
                runtimeControls.endWindow();
              }
            },
            async onProgress({
              completedTemplateTargetCount,
              skippedTemplateTargetCount,
              executedTemplateTargetCount,
              executedWindowElapsedMs,
              usage
            }) {
              await runtimeControls.recordProgress({
                completedTemplateTargetCount,
                skippedTemplateTargetCount,
                executedTemplateTargetCount,
                executedWindowElapsedMs,
                usage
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
            }
          });
          await bootstrapLegacyReportIndexes({ phase: "postflight" });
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
