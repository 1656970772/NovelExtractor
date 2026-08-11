import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  StagedCardFlowDefaults,
  StagedPromptContractVersion
} from "@novel-extractor/config";
import {
  createStagedCardFile,
  type StagedCardCandidate
} from "@novel-extractor/extraction";
import type { ChatCompletionMessage, ToolChoice } from "@novel-extractor/llm";
import {
  applyWholeCardChanges,
  buildReportFieldManifest,
  executeBuiltinFileTool,
  getEnabledTools,
  hashReportContent,
  parseReportCards,
  STAGED_CARD_MATCH_TOOL_NAME,
  ToolExecutionError,
  validateToolArguments,
  type ReportCard,
  type ReportCardBoundaryProfile,
  type ReportCardChangePreparedResult,
  type ReportCardChangeExecutionScope,
  type ReportFieldBatch,
  type ReportCardFieldManifestItem
} from "@novel-extractor/tools";
import {
  createInitialStagedCardProcessingState,
  createStagedCardArtifactStore,
  getNextPendingFieldBatch,
  resumeFailedStagedCardCandidate,
  transitionStagedCardCandidate,
  type StagedCardArtifact,
  type StagedCardArtifactPaths,
  type StagedCardCandidateProcessingState,
  type StagedCardArtifactStore,
  type StagedCardFieldBatchProgress,
  type StagedCardMergeReceipt,
  type StagedCardProcessingState
} from "./stagedCardArtifacts";
import {
  assertReportCardIndexMatchesReport,
  ensureReportCardIndex,
  loadReportCardIndex,
  type EnsureReportCardIndexResult,
  type ReportCardIndex,
  type ReportCardIndexSummaryRequest,
  type ReportCardIndexSummaryResponse
} from "./reportCardIndex";
import {
  buildExtractStageContext,
  buildFieldBatchMergeStageContext,
  buildIndexStageContext,
  buildIndexSummaryReevaluationStageContext,
  buildMatchStageContext,
  buildMergeToolCorrectionStageContext,
  buildToolCallCorrectionStageContext,
  buildStructuredRepairStageContext,
  buildWholeCardMergeStageContext,
  decideMergeContextMode,
  parseStagedJsonResponse,
  type StagedContextManifest,
  type StagedFieldPromptBody,
  type StagedStageContext,
  type StagedCardStage
} from "./stagedCardPrompts";
import {
  buildExtractStageContextV2,
  buildFieldBatchMergeStageContextV2,
  buildIndexStageContextV2,
  buildIndexSummaryReevaluationStageContextV2,
  buildMatchStageContextV2,
  buildStructuredRepairStageContextV2,
  buildWholeCardMergeStageContextV2,
  type StagedJsonOutputContract
} from "./stagedCardPromptsV2";
import {
  createStagedSensitiveInputError,
  isStagedSensitiveInputError,
  resolveStagedSensitiveFailure,
  StagedSensitiveCandidateSkipError,
  StagedSensitiveInputBlockedError,
  type StagedSensitiveFailureResolution,
  type StagedSensitiveInputPolicy
} from "./stagedSensitiveRecovery";
import {
  toReportCardIndexIdentity,
  toReportCardIndexRelativePath
} from "./templateBatchArtifacts";

export type StagedCardPipelineErrorCode =
  | "STAGED_PIPELINE_ABORTED"
  | "STAGED_RESPONSE_INVALID"
  | "STAGED_RESPONSE_REPAIR_EXHAUSTED"
  | "STAGED_MATCH_TOOL_CALL_INVALID"
  | "STAGED_MERGE_TOOL_CALL_INVALID"
  | "STAGED_INTERMEDIATE_IDENTITY_CONFLICT"
  | "REPORT_CARD_INDEX_BOOTSTRAP_FAILED"
  | "REPORT_CARD_INDEX_INCONSISTENT"
  | "REPORT_WRITE_FAILED"
  | "FIELD_BATCH_RESUME_HASH_MISMATCH"
  | "STAGED_MERGE_RECEIPT_MISMATCH"
  | "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED";

export class StagedCardPipelineError extends Error {
  constructor(
    readonly code: StagedCardPipelineErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "StagedCardPipelineError";
  }
}

export interface StagedCardPipelineToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface StagedCardPipelineModelRequest {
  stage: StagedCardStage;
  context: StagedStageContext;
  toolNames: readonly string[];
  toolChoice: ToolChoice;
}

export interface StagedCardPipelineModelResponse {
  content: string;
  toolCalls?: StagedCardPipelineToolCall[];
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

/**
 * Runtime may change the active model after a provider fallback.  Keep the
 * context accounting at the pipeline boundary so every preflight uses
 * the budget of the model that will receive the next request.
 */
export interface StagedCardPipelineContextBudget {
  contextWindowTokens: number;
  estimatedCharsPerToken: number;
  /** Serialized tool-definition overhead omitted from prompt messages. */
  toolSchemaChars?: number;
}

const MODEL_CONTEXT_INPUT_SAFETY_RATIO = 0.6;

export interface StagedCardMergeToolExecutionInput {
  toolCall: StagedCardPipelineToolCall;
  scope: ReportCardChangeExecutionScope;
  /**
   * Must be forwarded to the builtin report-card tool. It durably records a
   * deterministic result before that tool replaces the formal report.
   */
  prepareReceipt(result: ReportCardChangePreparedResult): Promise<void>;
}

export interface StagedMergeToolParameterErrorEvent {
  toolName: string;
  candidateId: string;
  mergeMode: "whole_card" | "field_batch";
  batchId?: string;
  correctionRound: number;
  maxCorrectionRounds: number;
  willRetry: boolean;
  errorCode: string;
  errorMessage: string;
  parameterRules: Record<string, unknown>;
}

export interface StagedRetryExhaustedEvent {
  retryPolicy:
    | "structured_response_correction"
    | "tool_call_correction"
    | "merge_tool_correction";
  stage: Exclude<StagedCardStage, "repair">;
  attempts: number;
  candidateId?: string;
  mergeMode?: "whole_card" | "field_batch";
  batchId?: string;
  errorCode: string;
  errorMessage: string;
}

export interface StagedRetryModelFallbackSession {
  maxSwitchesPerRetrySequence: number;
  switchModel(event: StagedRetryExhaustedEvent): Promise<boolean> | boolean;
}

export interface StagedRetryModelFallback {
  createSession(): StagedRetryModelFallbackSession;
}

interface StagedRetryModelFallbackState {
  session?: StagedRetryModelFallbackSession;
  switchCount: number;
}

export interface StagedCardReportIndexChangeEvent {
  changeKind: "created" | "updated";
  status: EnsureReportCardIndexResult["status"];
  templateId: string;
  outputFileName: string;
  cardCount: number;
  summaryReevaluatedCardIds: readonly string[];
}

export interface StagedCardPipelineInput {
  promptContractVersion: StagedPromptContractVersion;
  projectRoot: string;
  jobId: string;
  bookId: string;
  window: {
    windowId: string;
    windowHash: string;
    chapterRange: string;
    chapterTitles: string[];
    rawNovelText: string;
  };
  template: {
    templateId: string;
    templateHash: string;
    outputFileName: string;
    templateFullText: string;
    promptProfile: string;
    mergeRules: string;
    boundaryProfile?: ReportCardBoundaryProfile;
  };
  reportRelativePath: string;
  defaults: StagedCardFlowDefaults;
  rulesSemanticHash?: string;
  model: {
    complete(request: StagedCardPipelineModelRequest): Promise<StagedCardPipelineModelResponse>;
  };
  sensitiveInput?: {
    isSensitiveFailure(error: unknown): boolean;
    policy?: StagedSensitiveInputPolicy;
    resolveAttempt?(manifest: StagedContextManifest): number;
    onDecision?(
      decision: Extract<StagedSensitiveFailureResolution, { kind: "sensitive" }>
    ): Promise<void> | void;
  };
  contextWindowTokens: number;
  estimatedCharsPerToken: number;
  /** Serialized tool definitions that are not part of the prompt messages. */
  toolSchemaChars?: number;
  /** Resolves the active model budget again before every request preflight. */
  resolveContextBudget?: () => StagedCardPipelineContextBudget;
  now: () => string;
  shouldAbort?: () => unknown;
  waitForRunPermission?: () => Promise<void>;
  withReportLock?: <T>(action: () => Promise<T>) => Promise<T>;
  onContextManifest?: (manifest: StagedContextManifest) => Promise<void> | void;
  onReportCardIndexChanged?: (event: StagedCardReportIndexChangeEvent) => Promise<void> | void;
  onMergeToolParameterError?: (event: StagedMergeToolParameterErrorEvent) => Promise<void> | void;
  /**
   * Generic bridge from an exhausted staged retry policy to the host's model
   * fallback mechanism. Each retry sequence owns its switch budget so a model
   * change restarts correction attempts without creating an unbounded cycle.
   */
  retryModelFallback?: StagedRetryModelFallback;
  executeMergeTool?: (input: StagedCardMergeToolExecutionInput) => Promise<string | unknown>;
  /**
   * Optional persistence boundary used by integration hosts and interruption
   * tests. Production callers normally omit it and use the project-backed
   * store created from the staged-flow defaults below.
   */
  artifactStore?: StagedCardArtifactStore;
  onReportWritten?: (input: {
    candidateId: string;
    mergeMode: "new_card" | "whole_card" | "field_batch";
    reportHash: string;
  }) => Promise<void> | void;
}

export interface ExtractStagedCardArtifactResult {
  reused: boolean;
  artifact: StagedCardArtifact;
  paths: StagedCardArtifactPaths;
}

export interface StagedCardPipelineResult {
  status: "completed";
  artifact: StagedCardArtifact;
  state: StagedCardProcessingState;
  index: ReportCardIndex;
  reportIndexConsistent: true;
  coverageOutcome: "written" | "no_update";
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
}

interface MatchResponse {
  result: "new" | "matched" | "uncertain";
  matchedCardIds: string[];
  reason: string;
}

interface MergeToolResult {
  changed: boolean;
  newReportHash: string;
  changedCardIds: string[];
  changedFieldIds: string[];
  summaries: Array<{ targetCardId: string; summary: string }>;
  cardChangeSummaries: Array<{ targetCardId: string; summary: string }>;
}

interface StructuredResponseContract {
  schema: Record<string, unknown>;
  validOutputExample?: unknown;
}

function createExtractionResponseContract(summaryMaxChars: number): StructuredResponseContract {
  return {
    schema: {
      type: "object",
      required: ["cards"],
      properties: {
        cards: {
          type: "array",
          items: {
            type: "object",
            required: ["cardName", "summary", "cardMarkdown", "evidence"],
            properties: {
              cardName: { type: "string", minLength: 1 },
              summary: { type: "string", minLength: 1, maxLength: summaryMaxChars },
              cardMarkdown: { type: "string", minLength: 1 },
              evidence: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  required: ["chapterTitle", "excerpt"],
                  properties: {
                    chapterTitle: { type: "string", minLength: 1 },
                    excerpt: { type: "string", minLength: 1 }
                  }
                }
              }
            }
          }
        }
      }
    },
    validOutputExample: {
      cards: [
        {
          cardName: "卡片名",
          summary: "当前窗口内该卡片的一句话摘要。",
          cardMarkdown: "### 卡片名\n\n- 字段：当前窗口内可确认的内容。",
          evidence: [{ chapterTitle: "第1章", excerpt: "支持该卡片内容的当前窗口证据。" }]
        }
      ]
    }
  };
}

function createSummaryResponseContract(summaryMaxChars: number): StructuredResponseContract {
  return {
    schema: {
      type: "object",
      required: ["summaries"],
      properties: {
        summaries: {
          type: "array",
          items: {
            type: "object",
            required: ["cardId", "summary"],
            properties: {
              cardId: { type: "string", minLength: 1 },
              summary: { type: "string", minLength: 1, maxLength: summaryMaxChars }
            }
          }
        }
      }
    }
  };
}

const matchToolArgumentsSchema = getEnabledTools([STAGED_CARD_MATCH_TOOL_NAME])[0]!.parameters;

class CorrectableToolCallError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CorrectableToolCallError";
  }
}

function unicodeLength(value: string): number {
  return Array.from(value).length;
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function usesV2PromptContract(input: StagedCardPipelineInput): boolean {
  switch (input.promptContractVersion) {
    case "staged-prompt-v1":
      return false;
    case "staged-prompt-v2":
      return true;
    default:
      return assertNeverPromptContractVersion(input.promptContractVersion);
  }
}

function assertNeverPromptContractVersion(value: never): never {
  throw new Error(`unsupported staged prompt contract version: ${String(value)}`);
}

function toV2JsonOutputContract(contract: StructuredResponseContract): StagedJsonOutputContract {
  return {
    kind: "json",
    schema: contract.schema,
    ...(contract.validOutputExample === undefined
      ? {}
      : { validOutputExample: contract.validOutputExample })
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function boundaryProfile(input: StagedCardPipelineInput): ReportCardBoundaryProfile {
  return (
    input.template.boundaryProfile ??
    input.defaults.cardBoundaryProfileOverrides[input.template.templateId] ??
    input.defaults.cardBoundaryProfileOverrides[input.template.outputFileName] ??
    input.defaults.defaultCardBoundaryProfile
  );
}

function rulesSemanticHash(input: StagedCardPipelineInput): string {
  const { modelInteractionMaxChars: _capacityOnly, ...semanticDefaults } = input.defaults;
  return (
    input.rulesSemanticHash ??
    hashJson({
      flowVersion: input.defaults.flowVersion,
      templateHash: input.template.templateHash,
      stagedCardFlowDefaults: semanticDefaults
    })
  );
}

function artifactKey(input: StagedCardPipelineInput) {
  return {
    jobId: input.jobId,
    windowId: input.window.windowId,
    templateId: input.template.templateId,
    outputFileName: input.template.outputFileName
  };
}

function artifactStore(input: StagedCardPipelineInput) {
  return input.artifactStore ?? createStagedCardArtifactStore({
    projectRoot: input.projectRoot,
    intermediateDirectoryName: input.defaults.intermediateDirectoryName,
    summaryMaxChars: input.defaults.summaryMaxChars
  });
}

function reportPath(input: StagedCardPipelineInput): string {
  const root = path.resolve(input.projectRoot);
  const target = path.resolve(root, input.reportRelativePath);
  if (target === root || !target.startsWith(root + path.sep)) {
    throw new StagedCardPipelineError("REPORT_WRITE_FAILED", "report path is outside the project root");
  }
  return target;
}

function reportsRoot(input: StagedCardPipelineInput): string {
  return path.dirname(reportPath(input));
}

async function readReport(input: StagedCardPipelineInput): Promise<string> {
  try {
    return await fs.readFile(reportPath(input), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temporary, content, "utf8");
    await fs.rename(temporary, filePath);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function withReportLock<T>(input: StagedCardPipelineInput, action: () => Promise<T>): Promise<T> {
  return input.withReportLock ? input.withReportLock(action) : action();
}

function stageTools(
  input: StagedCardPipelineInput,
  stage: "extract" | "index" | "match" | "merge",
  mergeMode?: "whole_card" | "field_batch"
): string[] {
  if (stage === "merge") {
    if (mergeMode === undefined) {
      throw new StagedCardPipelineError("STAGED_MERGE_TOOL_CALL_INVALID", "merge mode is required to resolve tools");
    }
    return [...input.defaults.stageToolNames.merge[mergeMode]];
  }
  return [...input.defaults.stageToolNames[stage]];
}

function decorateContext(
  input: StagedCardPipelineInput,
  context: StagedStageContext,
  extra: Partial<StagedContextManifest> = {}
): StagedStageContext {
  const configuredTools = context.manifest.stage === "repair"
    ? []
    : stageTools(input, context.manifest.stage, context.manifest.mergeMode);
  return {
    ...context,
    toolNames: configuredTools,
    manifest: {
      ...context.manifest,
      promptContractVersion: input.promptContractVersion,
      windowId: input.window.windowId,
      templateId: input.template.templateId,
      enabledTools: configuredTools,
      ...extra
    }
  };
}

function throwIfAborted(input: StagedCardPipelineInput): void {
  const abort = input.shouldAbort?.();
  if (!abort) {
    return;
  }
  if (abort instanceof Error) {
    throw abort;
  }
  throw new StagedCardPipelineError("STAGED_PIPELINE_ABORTED", "staged-card pipeline was aborted");
}

function isPipelineAbort(input: StagedCardPipelineInput, error: unknown): boolean {
  if (
    error instanceof StagedCardPipelineError &&
    error.code === "STAGED_PIPELINE_ABORTED"
  ) {
    return true;
  }
  if (error instanceof Error && /(?:abort|cancel|delete)/iu.test(`${error.name} ${error.message}`)) {
    return true;
  }
  return Boolean(input.shouldAbort?.());
}

async function requestModel(
  input: StagedCardPipelineInput,
  context: StagedStageContext,
  usage?: StagedCardPipelineResult["usage"]
): Promise<StagedCardPipelineModelResponse> {
  await input.waitForRunPermission?.();
  throwIfAborted(input);
  const preparedContext = withResolvedInteractionBudget(input, context);
  if (preparedContext.manifest.inputChars > (preparedContext.manifest.budgetChars ?? 0)) {
    throw new StagedCardPipelineError(
      "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
      `${preparedContext.manifest.stage} request exceeds the unified model interaction limit` +
        (preparedContext.manifest.templateChars === undefined
          ? ""
          : ` (templateChars=${preparedContext.manifest.templateChars}, inputChars=${preparedContext.manifest.inputChars}, budgetChars=${preparedContext.manifest.budgetChars ?? 0})`)
    );
  }
  await input.onContextManifest?.(preparedContext.manifest);
  let response: StagedCardPipelineModelResponse;
  try {
    response = await input.model.complete({
      stage: preparedContext.manifest.stage,
      context: preparedContext,
      toolNames: preparedContext.toolNames,
      toolChoice: preparedContext.toolNames.length === 0 ? "none" : "required"
    });
  } catch (error) {
    if (!input.sensitiveInput) {
      throw error;
    }
    const resolution = resolveStagedSensitiveFailure({
      error,
      manifest: preparedContext.manifest,
      isSensitiveFailure: input.sensitiveInput.isSensitiveFailure,
      ...(input.sensitiveInput.resolveAttempt === undefined
        ? {}
        : { attempt: input.sensitiveInput.resolveAttempt(preparedContext.manifest) }),
      ...(input.sensitiveInput.policy === undefined ? {} : { policy: input.sensitiveInput.policy })
    });
    if (resolution.kind === "not_sensitive") {
      throw error;
    }
    await input.sensitiveInput.onDecision?.(resolution);
    throw createStagedSensitiveInputError(resolution, error);
  }
  if (usage && response.usage) {
    usage.promptTokens += response.usage.promptTokens ?? 0;
    usage.completionTokens += response.usage.completionTokens ?? 0;
    usage.totalTokens +=
      response.usage.totalTokens ??
      (response.usage.promptTokens ?? 0) + (response.usage.completionTokens ?? 0);
  }
  // A cancellation may arrive while the provider request is in flight.  Do
  // not let that response reach a report mutation path.
  throwIfAborted(input);
  const actualOutputChars =
    unicodeLength(response.content) + unicodeLength(JSON.stringify(response.toolCalls ?? []));
  const actualInteractionChars =
    preparedContext.manifest.inputChars + interactionToolSchemaChars(input, preparedContext) + actualOutputChars;
  if (actualInteractionChars > resolvedInteractionTotalBudgetChars(input, preparedContext)) {
    throw new StagedCardPipelineError(
      "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
      `${preparedContext.manifest.stage} response exceeds the unified model interaction limit`
    );
  }
  return response;
}

function validateSingleToolCall<T>(input: {
  response: StagedCardPipelineModelResponse;
  allowedToolNames: readonly string[];
  validateArguments(toolCall: StagedCardPipelineToolCall): T;
}): T {
  const calls = input.response.toolCalls ?? [];
  if (calls.length === 0) {
    throw new CorrectableToolCallError(
      "TOOL_CALL_MISSING",
      `必须调用且只能调用一个工具：${input.allowedToolNames.join(", ")}；不能用正文代替工具调用。`
    );
  }
  if (calls.length !== 1) {
    throw new CorrectableToolCallError(
      "TOOL_CALL_COUNT_INVALID",
      `本阶段必须只调用一个工具，实际调用了 ${calls.length} 个。`
    );
  }
  const toolCall = calls[0]!;
  if (!input.allowedToolNames.includes(toolCall.name)) {
    throw new CorrectableToolCallError(
      "TOOL_NOT_ALLOWED",
      `本阶段不允许调用 ${toolCall.name}；只允许：${input.allowedToolNames.join(", ")}。`
    );
  }
  try {
    return input.validateArguments(toolCall);
  } catch (error) {
    throw new CorrectableToolCallError(
      "TOOL_ARGUMENTS_INVALID",
      error instanceof Error ? error.message : String(error),
      { cause: error }
    );
  }
}

async function trySwitchModelAfterRetryExhaustion(input: {
  pipeline: StagedCardPipelineInput;
  state: StagedRetryModelFallbackState;
  event: StagedRetryExhaustedEvent;
}): Promise<boolean> {
  const session =
    input.state.session ?? input.pipeline.retryModelFallback?.createSession();
  input.state.session = session;
  const maxSwitches = Math.max(
    0,
    Math.floor(session?.maxSwitchesPerRetrySequence ?? 0)
  );
  if (!session || input.state.switchCount >= maxSwitches) return false;
  const switched = await session.switchModel(input.event);
  if (switched) input.state.switchCount += 1;
  return switched;
}

async function requestValidatedSingleToolCallWithCorrection<T>(input: {
  pipeline: StagedCardPipelineInput;
  initialContext: StagedStageContext;
  allowedToolNames: readonly string[];
  parameterRules: Record<string, unknown>;
  validateArguments(toolCall: StagedCardPipelineToolCall): T;
  exhaustedErrorCode: StagedCardPipelineErrorCode;
  exhaustedMessage: string;
  usage?: StagedCardPipelineResult["usage"];
}): Promise<T> {
  const maxAttempts = input.pipeline.defaults.maxStructuredCorrectionRounds + 1;
  const fallbackState: StagedRetryModelFallbackState = { switchCount: 0 };
  for (;;) {
    let context = input.initialContext;
    let switchedAfterExhaustion = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const response = await requestModel(input.pipeline, context, input.usage);
      try {
        return validateSingleToolCall({
          response,
          allowedToolNames: input.allowedToolNames,
          validateArguments: input.validateArguments
        });
      } catch (error) {
        if (!(error instanceof CorrectableToolCallError)) throw error;
        if (attempt === maxAttempts) {
          switchedAfterExhaustion = await trySwitchModelAfterRetryExhaustion({
            pipeline: input.pipeline,
            state: fallbackState,
            event: {
              retryPolicy: "tool_call_correction",
              stage: input.initialContext.manifest.stage as Exclude<StagedCardStage, "repair">,
              attempts: maxAttempts,
              ...(input.initialContext.manifest.candidateId === undefined
                ? {}
                : { candidateId: input.initialContext.manifest.candidateId }),
              ...(input.initialContext.manifest.mergeMode === undefined
                ? {}
                : { mergeMode: input.initialContext.manifest.mergeMode }),
              ...(input.initialContext.manifest.batchId === undefined
                ? {}
                : { batchId: input.initialContext.manifest.batchId }),
              errorCode: error.code,
              errorMessage: error.message
            }
          });
          if (switchedAfterExhaustion) break;
          throw new StagedCardPipelineError(input.exhaustedErrorCode, input.exhaustedMessage, {
            cause: error
          });
        }
        context = decorateContext(
          input.pipeline,
          buildToolCallCorrectionStageContext({
            previousContext: context,
            assistantContent: response.content,
            toolCalls: response.toolCalls ?? [],
            errorCode: error.code,
            errorMessage: error.message,
            parameterRules: input.parameterRules,
            budgetChars: input.pipeline.defaults.modelInteractionMaxChars
          })
        );
      }
    }
    if (!switchedAfterExhaustion) break;
  }
  throw new StagedCardPipelineError(input.exhaustedErrorCode, input.exhaustedMessage);
}

async function parseStructuredWithRepair<T>(input: {
  pipeline: StagedCardPipelineInput;
  sourceStage: Exclude<StagedCardStage, "repair">;
  initialContext: StagedStageContext;
  contract: StructuredResponseContract;
  validate(value: unknown): T;
  usage?: StagedCardPipelineResult["usage"];
}): Promise<T> {
  const maxAttempts = input.pipeline.defaults.maxStructuredCorrectionRounds + 1;
  const fallbackState: StagedRetryModelFallbackState = { switchCount: 0 };
  for (;;) {
    let content = (await requestModel(input.pipeline, input.initialContext, input.usage)).content;
    let switchedAfterExhaustion = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let validationErrors: string[];
      try {
        return input.validate(parseStagedJsonResponse(content));
      } catch (error) {
        validationErrors = [error instanceof Error ? error.message : String(error)];
        if (attempt === maxAttempts) {
          switchedAfterExhaustion = await trySwitchModelAfterRetryExhaustion({
            pipeline: input.pipeline,
            state: fallbackState,
            event: {
              retryPolicy: "structured_response_correction",
              stage: input.sourceStage,
              attempts: maxAttempts,
              ...(input.initialContext.manifest.candidateId === undefined
                ? {}
                : { candidateId: input.initialContext.manifest.candidateId }),
              ...(input.initialContext.manifest.mergeMode === undefined
                ? {}
                : { mergeMode: input.initialContext.manifest.mergeMode }),
              ...(input.initialContext.manifest.batchId === undefined
                ? {}
                : { batchId: input.initialContext.manifest.batchId }),
              errorCode: "STAGED_RESPONSE_REPAIR_EXHAUSTED",
              errorMessage: validationErrors.join("; ")
            }
          });
          if (switchedAfterExhaustion) break;
          throw new StagedCardPipelineError(
            "STAGED_RESPONSE_REPAIR_EXHAUSTED",
            `${input.sourceStage} response remained invalid after structured repairs`,
            { cause: error }
          );
        }
      }
      const builtRepairContext = usesV2PromptContract(input.pipeline)
        ? buildStructuredRepairStageContextV2({
            sourceStage: input.sourceStage,
            invalidOutput: content,
            outputContract: toV2JsonOutputContract(input.contract),
            validationErrors,
            summaryTargetChars: input.pipeline.defaults.summaryTargetChars,
            budgetChars: input.pipeline.defaults.modelInteractionMaxChars
          })
        : buildStructuredRepairStageContext({
            stage: input.sourceStage,
            invalidOutput: content,
            schema: input.contract.schema,
            validOutputExample: input.contract.validOutputExample,
            validationErrors,
            summaryTargetChars: input.pipeline.defaults.summaryTargetChars,
            budgetChars: input.pipeline.defaults.modelInteractionMaxChars
          });
      const repairContext = decorateContext(input.pipeline, {
        ...builtRepairContext,
        manifest: {
          ...builtRepairContext.manifest,
          ...(input.initialContext.manifest.candidateId === undefined
            ? {}
            : { candidateId: input.initialContext.manifest.candidateId }),
          ...(input.initialContext.manifest.mergeMode === undefined
            ? {}
            : { mergeMode: input.initialContext.manifest.mergeMode }),
          ...(input.initialContext.manifest.batchId === undefined
            ? {}
            : { batchId: input.initialContext.manifest.batchId })
        }
      });
      content = (await requestModel(input.pipeline, repairContext, input.usage)).content;
    }
    if (!switchedAfterExhaustion) break;
  }
  throw new StagedCardPipelineError("STAGED_RESPONSE_INVALID", "unreachable structured response state");
}

function validateExtractionDrafts(value: unknown): unknown[] {
  if (!isRecord(value) || !Array.isArray(value.cards)) {
    throw new Error("extraction response must contain a cards array");
  }
  return value.cards;
}

function validateSummaries(
  value: unknown,
  expected: readonly ReportCardIndexSummaryRequest[],
  maxChars: number
): ReportCardIndexSummaryResponse[] {
  if (!isRecord(value) || !Array.isArray(value.summaries)) {
    throw new Error("index response must contain a summaries array");
  }
  const expectedIds = new Set(expected.map((request) => request.cardId));
  const seen = new Set<string>();
  const errors: string[] = [];
  const summaries: ReportCardIndexSummaryResponse[] = [];
  value.summaries.forEach((item, index) => {
    if (!isRecord(item)) {
      errors.push(`summaries[${index}] must be an object`);
      return;
    }

    const cardId = typeof item.cardId === "string" ? item.cardId.trim() : "";
    const summary = typeof item.summary === "string" ? item.summary.trim() : "";
    if (cardId.length === 0) {
      errors.push(`summaries[${index}].cardId must be a non-empty string`);
      return;
    }
    if (!expectedIds.has(cardId)) {
      errors.push(`summary has an unknown cardId: ${cardId}`);
      return;
    }
    if (seen.has(cardId)) {
      errors.push(`summary repeats cardId ${cardId}; every requested cardId must appear exactly once`);
      return;
    }
    seen.add(cardId);

    if (summary.length === 0) {
      errors.push(`summary for ${cardId} must be a non-empty string`);
      return;
    }
    const summaryChars = unicodeLength(summary);
    if (summaryChars > maxChars) {
      errors.push(`summary for ${cardId} has ${summaryChars} Unicode characters; maximum is ${maxChars}`);
      return;
    }
    summaries.push({ cardId, summary });
  });

  const missingCardIds = [...expectedIds].filter((cardId) => !seen.has(cardId));
  if (missingCardIds.length > 0) {
    errors.push(`missing requested cardIds: ${missingCardIds.join(", ")}`);
  }
  if (errors.length > 0) {
    throw new Error(`index response validation failed: ${errors.join("; ")}`);
  }
  return summaries;
}

function validateMatch(value: unknown, index: ReportCardIndex): MatchResponse {
  if (!isRecord(value) || !Array.isArray(value.matchedCardIds)) {
    throw new Error("match response is malformed");
  }
  const result = value.result;
  if (result !== "new" && result !== "matched" && result !== "uncertain") {
    throw new Error("match result is invalid");
  }
  const matchedCardIds = value.matchedCardIds.map((cardId) => requiredString(cardId, "matchedCardId"));
  if (new Set(matchedCardIds).size !== matchedCardIds.length) {
    throw new Error("matchedCardIds must be unique");
  }
  const knownIds = new Set(index.cards.map((card) => card.cardId));
  if (!matchedCardIds.every((cardId) => knownIds.has(cardId))) {
    throw new Error("match response references an unknown card ID");
  }
  if ((result === "new") !== (matchedCardIds.length === 0)) {
    throw new Error("new and existing match shapes are inconsistent");
  }
  return { result, matchedCardIds, reason: requiredString(value.reason, "match.reason") };
}

function parseToolResult(value: unknown): MergeToolResult {
  const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
  if (!isRecord(parsed)) {
    throw new Error("merge tool returned a non-object result");
  }
  const summariesValue = Array.isArray(parsed.summaries)
    ? parsed.summaries
    : Array.isArray(parsed.cardChangeSummaries)
      ? parsed.cardChangeSummaries
      : [];
  const summaries = summariesValue.map((item) => {
    if (!isRecord(item)) {
      throw new Error("merge summary is invalid");
    }
    return {
      targetCardId: requiredString(item.targetCardId, "targetCardId"),
      summary: requiredString(item.summary, "summary")
    };
  });
  return {
    changed: parsed.changed === true,
    newReportHash: requiredString(parsed.newReportHash, "newReportHash"),
    changedCardIds: Array.isArray(parsed.changedCardIds)
      ? parsed.changedCardIds.map((item) => requiredString(item, "changedCardId"))
      : [],
    changedFieldIds: Array.isArray(parsed.changedFieldIds)
      ? parsed.changedFieldIds.map((item) => requiredString(item, "changedFieldId"))
      : [],
    summaries,
    cardChangeSummaries: summaries
  };
}

function nonNegativeFinite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function resolveModelContextBudget(input: StagedCardPipelineInput): StagedCardPipelineContextBudget {
  const resolved = input.resolveContextBudget?.();
  return {
    contextWindowTokens: nonNegativeFinite(resolved?.contextWindowTokens, input.contextWindowTokens),
    estimatedCharsPerToken: nonNegativeFinite(resolved?.estimatedCharsPerToken, input.estimatedCharsPerToken),
    toolSchemaChars: nonNegativeFinite(
      resolved?.toolSchemaChars,
      nonNegativeFinite(input.toolSchemaChars, 0)
    )
  };
}

export function calculateStagedModelInputBudgetChars(input: {
  defaults: StagedCardFlowDefaults;
  contextBudget: StagedCardPipelineContextBudget;
  estimatedOutputChars?: number;
  toolSchemaChars?: number;
}): number {
  const estimatedOutputChars = nonNegativeFinite(input.estimatedOutputChars, 0);
  const toolSchemaChars = nonNegativeFinite(
    input.toolSchemaChars,
    nonNegativeFinite(input.contextBudget.toolSchemaChars, 0)
  );
  return Math.min(
    Math.max(0, input.defaults.modelInteractionMaxChars - estimatedOutputChars - toolSchemaChars),
    Math.max(
      0,
      Math.floor(
        input.contextBudget.contextWindowTokens *
          input.contextBudget.estimatedCharsPerToken *
          MODEL_CONTEXT_INPUT_SAFETY_RATIO
      ) - estimatedOutputChars - toolSchemaChars
    )
  );
}

function contextBudgetChars(
  input: StagedCardPipelineInput,
  context: StagedStageContext,
  budget = resolveModelContextBudget(input)
): number {
  return calculateStagedModelInputBudgetChars({
    defaults: input.defaults,
    contextBudget: budget,
    estimatedOutputChars: context.manifest.estimatedOutputChars,
    toolSchemaChars: interactionToolSchemaChars(input, context, budget)
  });
}

function interactionToolSchemaChars(
  input: StagedCardPipelineInput,
  context: StagedStageContext,
  budget = resolveModelContextBudget(input)
): number {
  return context.toolNames.length === 0
    ? 0
    : nonNegativeFinite(budget.toolSchemaChars, nonNegativeFinite(input.toolSchemaChars, 0));
}

function resolvedInteractionTotalBudgetChars(
  input: StagedCardPipelineInput,
  context: StagedStageContext,
  budget = resolveModelContextBudget(input)
): number {
  return Math.min(
    input.defaults.modelInteractionMaxChars,
    Math.floor(
      budget.contextWindowTokens * budget.estimatedCharsPerToken * MODEL_CONTEXT_INPUT_SAFETY_RATIO
    )
  );
}

function withResolvedInteractionBudget(
  input: StagedCardPipelineInput,
  context: StagedStageContext,
  budget = resolveModelContextBudget(input)
): StagedStageContext {
  const toolSchemaChars = interactionToolSchemaChars(input, context, budget);
  const interactionChars =
    context.manifest.inputChars + context.manifest.estimatedOutputChars + toolSchemaChars;
  return {
    ...context,
    manifest: {
      ...context.manifest,
      budgetChars: calculateStagedModelInputBudgetChars({
        defaults: input.defaults,
        contextBudget: budget,
        estimatedOutputChars: context.manifest.estimatedOutputChars,
        toolSchemaChars
      }),
      interactionChars
    }
  };
}

function contextFitsInteractionBudget(
  input: StagedCardPipelineInput,
  context: StagedStageContext
): boolean {
  const prepared = withResolvedInteractionBudget(input, context);
  return prepared.manifest.inputChars <= (prepared.manifest.budgetChars ?? 0);
}

function indexRelativePath(input: StagedCardPipelineInput): string {
  return toReportCardIndexRelativePath(
    input.bookId,
    reportCardIndexIdentity(input),
    input.defaults.cardIndexRelativeDirectory
  );
}

function reportCardIndexIdentity(input: StagedCardPipelineInput): string {
  return toReportCardIndexIdentity(input.reportRelativePath, input.template.outputFileName);
}

function createIndexContext(
  input: StagedCardPipelineInput,
  reportHash: string,
  requests: readonly ReportCardIndexSummaryRequest[]
): StagedStageContext {
  const contract = createSummaryResponseContract(input.defaults.summaryMaxChars);
  const cards = requests.map((request) => ({
    cardId: request.cardId,
    cardName: request.cardName,
    cardMarkdown: request.cardMarkdown,
    previousSummary: request.previousSummary
  }));
  return decorateContext(
    input,
    usesV2PromptContract(input)
      ? buildIndexStageContextV2({
          cards,
          summaryTargetChars: input.defaults.summaryTargetChars,
          outputContract: toV2JsonOutputContract(contract),
          budgetChars: input.defaults.modelInteractionMaxChars
        })
      : buildIndexStageContext({
          outputFileName: input.template.outputFileName,
          reportHash,
          cards,
          summaryTargetChars: input.defaults.summaryTargetChars,
          budgetChars: input.defaults.modelInteractionMaxChars
        })
  );
}

function planIndexFieldBatches(input: {
  pipeline: StagedCardPipelineInput;
  reportHash: string;
  request: ReportCardIndexSummaryRequest;
  fields: readonly ReportCardFieldManifestItem[];
}): ReportFieldBatch[] {
  const batches: ReportFieldBatch[] = [];
  let current: ReportCardFieldManifestItem[] = [];

  const fits = (fields: readonly ReportCardFieldManifestItem[]) =>
    contextFitsInteractionBudget(
      input.pipeline,
      createIndexContext(input.pipeline, input.reportHash, [{
        ...input.request,
        cardMarkdown: fields.map((field) => field.content).join("\n")
      }])
    );
  const flush = () => {
    if (current.length === 0) return;
    batches.push({
      batchId: `batch-${String(batches.length + 1).padStart(4, "0")}`,
      ordinal: batches.length,
      charCount: current.reduce((sum, field) => sum + field.charCount, 0),
      fieldIds: current.map((field) => field.fieldId),
      fields: current
    });
    current = [];
  };

  for (const field of input.fields) {
    const candidate = [...current, field];
    if (current.length > 0 && !fits(candidate)) {
      flush();
    }
    current.push(field);
    if (!fits(current)) {
      throw new StagedCardPipelineError(
        "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
        `index field ${field.fieldId} exceeds the unified model interaction limit`
      );
    }
  }
  flush();
  return batches;
}

async function summarizeNormalIndexBatch(
  input: StagedCardPipelineInput,
  reportHash: string,
  requests: readonly ReportCardIndexSummaryRequest[],
  usage?: StagedCardPipelineResult["usage"]
): Promise<ReportCardIndexSummaryResponse[]> {
  const context = createIndexContext(input, reportHash, requests);
  return parseStructuredWithRepair({
    pipeline: input,
    sourceStage: "index",
    initialContext: context,
    contract: createSummaryResponseContract(input.defaults.summaryMaxChars),
    validate: (value) => validateSummaries(value, requests, input.defaults.summaryMaxChars),
    usage
  });
}

async function summarizeOversizedIndexCard(
  input: StagedCardPipelineInput,
  reportHash: string,
  request: ReportCardIndexSummaryRequest,
  usage?: StagedCardPipelineResult["usage"]
): Promise<ReportCardIndexSummaryResponse> {
  const parsed = parseReportCards({
    content: request.cardMarkdown,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: boundaryProfile(input)
  });
  const card = parsed.cards[0];
  if (!card) {
    throw new StagedCardPipelineError(
      "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
      `oversized index card ${request.cardId} has no card boundary`
    );
  }
  const manifest = buildReportFieldManifest({
    content: request.cardMarkdown,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: boundaryProfile(input),
    matchedCardIds: [card.cardId]
  });
  const batches = planIndexFieldBatches({ pipeline: input, reportHash, request, fields: manifest.fields });
  const partialSummaries: string[] = [];
  for (const batch of batches) {
    const syntheticRequest: ReportCardIndexSummaryRequest = {
      ...request,
      cardMarkdown: batch.fields.map((field) => field.content).join("\n")
    };
    const [summary] = await summarizeNormalIndexBatch(input, reportHash, [syntheticRequest], usage);
    partialSummaries.push(summary!.summary);
  }
  const finalContext = decorateContext(
    input,
    usesV2PromptContract(input)
      ? buildIndexSummaryReevaluationStageContextV2({
          cardId: request.cardId,
          cardName: request.cardName,
          previousSummary: request.previousSummary,
          partialSummaries,
          summaryTargetChars: input.defaults.summaryTargetChars,
          outputContract: toV2JsonOutputContract(
            createSummaryResponseContract(input.defaults.summaryMaxChars)
          ),
          budgetChars: input.defaults.modelInteractionMaxChars
        })
      : buildIndexSummaryReevaluationStageContext({
          outputFileName: input.template.outputFileName,
          reportHash,
          cardId: request.cardId,
          cardName: request.cardName,
          previousSummary: request.previousSummary,
          partialSummaries,
          summaryTargetChars: input.defaults.summaryTargetChars,
          budgetChars: input.defaults.modelInteractionMaxChars
        })
  );
  const [summary] = await parseStructuredWithRepair({
    pipeline: input,
    sourceStage: "index",
    initialContext: finalContext,
    contract: createSummaryResponseContract(input.defaults.summaryMaxChars),
    validate: (value) => validateSummaries(value, [request], input.defaults.summaryMaxChars),
    usage
  });
  return summary!;
}

async function summarizeIndexCards(
  input: StagedCardPipelineInput,
  reportHash: string,
  requests: readonly ReportCardIndexSummaryRequest[],
  usage?: StagedCardPipelineResult["usage"]
): Promise<ReportCardIndexSummaryResponse[]> {
  const responses: ReportCardIndexSummaryResponse[] = [];
  let batch: ReportCardIndexSummaryRequest[] = [];
  const flush = async () => {
    if (batch.length === 0) return;
    responses.push(...await summarizeNormalIndexBatch(input, reportHash, batch, usage));
    batch = [];
  };
  for (const request of requests) {
    const singleContext = createIndexContext(input, reportHash, [request]);
    if (!contextFitsInteractionBudget(input, singleContext)) {
      await flush();
      responses.push(await summarizeOversizedIndexCard(input, reportHash, request, usage));
      continue;
    }
    const candidateBatch = [...batch, request];
    if (
      batch.length > 0 &&
      !contextFitsInteractionBudget(input, createIndexContext(input, reportHash, candidateBatch))
    ) {
      await flush();
    }
    batch.push(request);
  }
  await flush();
  return responses;
}

async function ensureIndex(
  input: StagedCardPipelineInput,
  usage?: StagedCardPipelineResult["usage"],
  fixedSummaries?: ReadonlyMap<string, string>
): Promise<EnsureReportCardIndexResult> {
  const result = await ensureReportCardIndex({
    projectRoot: input.projectRoot,
    indexRelativePath: indexRelativePath(input),
    reportRelativePath: input.reportRelativePath,
    bookId: input.bookId,
    reportIdentity: reportCardIndexIdentity(input),
    templateId: input.template.templateId,
    outputFileName: input.template.outputFileName,
    boundaryProfile: boundaryProfile(input),
    summaryMaxChars: input.defaults.summaryMaxChars,
    now: input.now,
    summarizeCards: async (requests) => {
      const fixed: ReportCardIndexSummaryResponse[] = [];
      const pending: ReportCardIndexSummaryRequest[] = [];
      for (const request of requests) {
        const summary = fixedSummaries?.get(request.cardId);
        if (summary === undefined) pending.push(request);
        else fixed.push({ cardId: request.cardId, summary });
      }
      return [...fixed, ...await summarizeIndexCards(input, hashReportContent(await readReport(input)), pending, usage)];
    },
    rethrowSummaryError: (error) => isPipelineAbort(input, error) || isStagedSensitiveInputError(error)
  });
  if (result.status === "bootstrap_failed") {
    throw new StagedCardPipelineError(
      "REPORT_CARD_INDEX_BOOTSTRAP_FAILED",
      result.index.bootstrapFailure?.message ?? "report-card index bootstrap failed"
    );
  }
  if (result.changeKind === "created" || result.changeKind === "updated") {
    await input.onReportCardIndexChanged?.({
      changeKind: result.changeKind,
      status: result.status,
      templateId: input.template.templateId,
      outputFileName: input.template.outputFileName,
      cardCount: result.index.cards.length,
      summaryReevaluatedCardIds: [...result.summaryReevaluatedCardIds]
    });
  }
  return result;
}

export async function ensureStagedCardReportIndex(
  input: StagedCardPipelineInput
): Promise<EnsureReportCardIndexResult> {
  return ensureIndex(input);
}

export async function extractStagedCardArtifact(
  input: StagedCardPipelineInput,
  usage?: StagedCardPipelineResult["usage"]
): Promise<ExtractStagedCardArtifactResult> {
  const store = artifactStore(input);
  const key = artifactKey(input);
  const paths = store.getPaths(key);
  const existing = await store.loadIntermediate(key);
  if (existing) {
    if (
      existing.bookId !== input.bookId ||
      existing.windowHash !== input.window.windowHash ||
      existing.templateHash !== input.template.templateHash ||
      existing.rulesSemanticHash !== rulesSemanticHash(input) ||
      existing.outputFileName !== input.template.outputFileName
    ) {
      throw new StagedCardPipelineError(
        "STAGED_INTERMEDIATE_IDENTITY_CONFLICT",
        "an immutable staged-card artifact exists for different semantic inputs"
      );
    }
    return { reused: true, artifact: existing, paths };
  }

  const responseContract = createExtractionResponseContract(input.defaults.summaryMaxChars);
  const context = decorateContext(
    input,
    usesV2PromptContract(input)
      ? buildExtractStageContextV2({
          chapterRange: input.window.chapterRange,
          chapterTitles: input.window.chapterTitles,
          currentDate: input.now().slice(0, 10),
          templateFullText: input.template.templateFullText,
          rawNovelText: input.window.rawNovelText,
          summaryTargetChars: input.defaults.summaryTargetChars,
          outputContract: toV2JsonOutputContract(responseContract),
          budgetChars: input.defaults.modelInteractionMaxChars
        })
      : buildExtractStageContext({
          bookId: input.bookId,
          windowId: input.window.windowId,
          chapterRange: input.window.chapterRange,
          chapterTitles: input.window.chapterTitles,
          currentDate: input.now().slice(0, 10),
          templateId: input.template.templateId,
          outputFileName: input.template.outputFileName,
          promptProfile: input.template.promptProfile,
          rawNovelText: input.window.rawNovelText,
          summaryTargetChars: input.defaults.summaryTargetChars,
          budgetChars: input.defaults.modelInteractionMaxChars
        })
  );
  const createdAt = input.now();
  const artifact = await parseStructuredWithRepair({
    pipeline: input,
    sourceStage: "extract",
    initialContext: context,
    contract: responseContract,
    validate: (value) =>
      createStagedCardFile(
        {
          jobId: input.jobId,
          bookId: input.bookId,
          windowId: input.window.windowId,
          windowHash: input.window.windowHash,
          templateId: input.template.templateId,
          templateHash: input.template.templateHash,
          rulesSemanticHash: rulesSemanticHash(input),
          outputFileName: input.template.outputFileName,
          createdAt,
          cards: validateExtractionDrafts(value)
        },
        { summaryMaxChars: input.defaults.summaryMaxChars }
      ),
    usage
  });
  await store.saveIntermediate(artifact);
  return { reused: false, artifact, paths };
}

function indexPromptCards(index: ReportCardIndex) {
  return index.cards.map((card) => ({
    cardId: card.cardId,
    cardName: card.cardName,
    summary: card.summary
  }));
}

async function matchCandidate(
  input: StagedCardPipelineInput,
  candidate: StagedCardCandidate,
  index: ReportCardIndex,
  usage: StagedCardPipelineResult["usage"]
): Promise<MatchResponse> {
  const context = decorateContext(
    input,
    usesV2PromptContract(input)
      ? buildMatchStageContextV2({
          candidate,
          indexCards: indexPromptCards(index),
          budgetChars: input.defaults.modelInteractionMaxChars
        })
      : buildMatchStageContext({
          outputFileName: input.template.outputFileName,
          indexHash: hashJson(index),
          candidate,
          indexCards: indexPromptCards(index),
          budgetChars: input.defaults.modelInteractionMaxChars
        }),
    { candidateId: candidate.candidateId }
  );
  const allowedToolNames = stageTools(input, "match");
  return requestValidatedSingleToolCallWithCorrection({
    pipeline: input,
    initialContext: context,
    allowedToolNames,
    parameterRules: {
      allowedTools: {
        [STAGED_CARD_MATCH_TOOL_NAME]: {
          required: ["result", "matchedCardIds", "reason"],
          result: ["new", "matched", "uncertain"],
          rules: [
            "new 的 matchedCardIds 必须为空数组。",
            "matched 或 uncertain 的 matchedCardIds 必须至少包含一个 indexCards 中真实存在且不重复的 cardId。",
            "reason 必须是非空字符串。"
          ]
        }
      },
      instruction: `只调用 ${STAGED_CARD_MATCH_TOOL_NAME} 一次，不得用正文或 JSON 正文代替工具调用。`
    },
    validateArguments: (toolCall) => {
      const schemaErrors = validateToolArguments(matchToolArgumentsSchema, toolCall.arguments);
      if (schemaErrors.length > 0) {
        throw new Error(
          `match tool arguments failed schema validation: ${schemaErrors
            .map((error) => `${error.path} ${error.message}`)
            .join("; ")}`
        );
      }
      return validateMatch(toolCall.arguments, index);
    },
    exhaustedErrorCode: "STAGED_MATCH_TOOL_CALL_INVALID",
    exhaustedMessage: "match stage did not produce one valid submit_match_result tool call after corrections",
    usage
  });
}

async function addNewCard(
  input: StagedCardPipelineInput,
  candidate: StagedCardCandidate
): Promise<{ changed: boolean; reportHash: string; cardId: string }> {
  return withReportLock(input, async () => {
    throwIfAborted(input);
    const content = await readReport(input);
    const parsed = parseReportCards({
      content,
      reportRelativePath: input.reportRelativePath,
      boundaryProfile: boundaryProfile(input)
    });
    const alreadyWritten = parsed.cards.find(
      (card) => card.cardName === candidate.cardName && card.cardMarkdown.trim() === candidate.cardMarkdown.trim()
    );
    if (alreadyWritten) {
      return { changed: false, reportHash: parsed.reportHash, cardId: alreadyWritten.cardId };
    }
    const result = applyWholeCardChanges({
      content,
      reportRelativePath: input.reportRelativePath,
      boundaryProfile: boundaryProfile(input),
      expectedReportHash: parsed.reportHash,
      matchedCardIds: [],
      changes: [{ operation: "add_card", cardName: candidate.cardName, content: candidate.cardMarkdown }]
    });
    if (!result.ok) {
      throw new StagedCardPipelineError("REPORT_WRITE_FAILED", result.message);
    }
    if (result.changed) {
      await atomicWrite(reportPath(input), result.content);
      await input.onReportWritten?.({
        candidateId: candidate.candidateId,
        mergeMode: "new_card",
        reportHash: result.newReportHash
      });
    }
    return { changed: result.changed, reportHash: result.newReportHash, cardId: result.changedCardIds[0]! };
  });
}

function currentMatchedCards(
  input: StagedCardPipelineInput,
  matchedCardIds: readonly string[],
  content: string
): ReportCard[] {
  const parsed = parseReportCards({
    content,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: boundaryProfile(input)
  });
  const byId = new Map(parsed.cards.map((card) => [card.cardId, card]));
  return matchedCardIds.map((cardId) => {
    const card = byId.get(cardId);
    if (!card) throw new StagedCardPipelineError("REPORT_WRITE_FAILED", `matched card disappeared: ${cardId}`);
    return card;
  });
}

function createMergeToolParameterRules(input: {
  pipeline: StagedCardPipelineInput;
  scope: ReportCardChangeExecutionScope;
}): Record<string, unknown> {
  const fieldBatch = input.scope.mergeMode === "field_batch";
  const [applyTool, skipTool] = stageTools(input.pipeline, "merge", input.scope.mergeMode);
  return {
    allowedTools: {
      [applyTool]: fieldBatch
        ? {
            required: ["changes", "cardChangeSummaries"],
            changeFields: ["targetCardId", "fieldId", "content"],
            rule: `changes 与 cardChangeSummaries 都必须是非空数组；摘要必须恰好覆盖实际变化卡片，每条应控制在 ${input.pipeline.defaults.summaryTargetChars} 个 Unicode 字符以内。`
          }
        : {
            required: ["changes"],
            changeFields: ["targetCardId", "content", "summary"],
            rule: `changes 必须是非空数组；每条 summary 应控制在 ${input.pipeline.defaults.summaryTargetChars} 个 Unicode 字符以内。`
          },
      [skipTool]: {
        required: ["reason"],
        rule: "仅在确实无需修改时调用，reason 必须是非空字符串。"
      }
    },
    hostBound: [
      "outputFileName",
      "candidateId",
      "mergeMode",
      "batchId",
      "expectedReportHash",
      "matchedCardIds",
      "allowedFieldIds",
      "operation",
      "fieldName",
      "expectedCardHash",
      "expectedFieldHash"
    ]
  };
}

function isModelCorrectableMergeToolError(error: unknown): error is ToolExecutionError {
  if (!(error instanceof ToolExecutionError)) return false;
  if (error.message.includes("REPORT_HASH_CONFLICT")) return false;
  return [
    "INVALID_ARGUMENTS",
    "CARD_NOT_FOUND",
    "FIELD_NOT_FOUND",
    "FIELD_AMBIGUOUS",
    "INVALID_FIELD_CONTENT",
    "INVALID_CARD_CONTENT"
  ].includes(error.code);
}

async function executeMergeDecisionWithCorrection(input: {
  pipeline: StagedCardPipelineInput;
  initialContext: StagedStageContext;
  scope: ReportCardChangeExecutionScope;
  usage?: StagedCardPipelineResult["usage"];
}): Promise<MergeToolResult> {
  let context = input.initialContext;
  const maxAttempts = input.pipeline.defaults.maxStructuredCorrectionRounds + 1;
  const fallbackState: StagedRetryModelFallbackState = { switchCount: 0 };

  const trySwitchModel = async (errorCode: string, errorMessage: string): Promise<boolean> => {
    return trySwitchModelAfterRetryExhaustion({
      pipeline: input.pipeline,
      state: fallbackState,
      event: {
        retryPolicy: "merge_tool_correction",
        stage: "merge",
        attempts: maxAttempts,
        candidateId: input.scope.candidateId,
        mergeMode: input.scope.mergeMode,
        ...(input.scope.batchId === undefined ? {} : { batchId: input.scope.batchId }),
        errorCode,
        errorMessage
      }
    });
  };

  for (;;) {
    let switchedAfterExhaustion = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const response = await requestModel(input.pipeline, context, input.usage);
      const parameterRules = createMergeToolParameterRules(input);
      let toolCall: StagedCardPipelineToolCall;
      try {
        toolCall = validateSingleToolCall({
          response,
          allowedToolNames: stageTools(input.pipeline, "merge", input.scope.mergeMode),
          validateArguments: (call) => call
        });
      } catch (error) {
        if (!(error instanceof CorrectableToolCallError)) throw error;
        if (attempt === maxAttempts) {
          switchedAfterExhaustion = await trySwitchModel(error.code, error.message);
          if (switchedAfterExhaustion) break;
          throw new StagedCardPipelineError(
            "STAGED_MERGE_TOOL_CALL_INVALID",
            "merge stage did not produce exactly one allowed tool call after corrections",
            { cause: error }
          );
        }
        context = decorateContext(
          input.pipeline,
          buildToolCallCorrectionStageContext({
            previousContext: context,
            assistantContent: response.content,
            toolCalls: response.toolCalls ?? [],
            errorCode: error.code,
            errorMessage: error.message,
            parameterRules,
            budgetChars: input.pipeline.defaults.modelInteractionMaxChars
          })
        );
        continue;
      }
      try {
        return await executeMergeTool(input.pipeline, toolCall, input.scope);
      } catch (error) {
        if (!isModelCorrectableMergeToolError(error)) throw error;
        switchedAfterExhaustion =
          attempt === maxAttempts && (await trySwitchModel(error.code, error.message));
        const willRetry = attempt < maxAttempts || switchedAfterExhaustion;
        await input.pipeline.onMergeToolParameterError?.({
          toolName: toolCall.name,
          candidateId: input.scope.candidateId,
          mergeMode: input.scope.mergeMode,
          ...(input.scope.batchId === undefined ? {} : { batchId: input.scope.batchId }),
          correctionRound: attempt,
          maxCorrectionRounds: maxAttempts,
          willRetry,
          errorCode: error.code,
          errorMessage: error.message,
          parameterRules
        });
        if (!willRetry) throw error;
        if (switchedAfterExhaustion) break;
        context = decorateContext(
          input.pipeline,
          buildMergeToolCorrectionStageContext({
            previousContext: context,
            assistantContent: response.content,
            toolCall,
            errorCode: error.code,
            errorMessage: error.message,
            parameterRules,
            budgetChars: input.pipeline.defaults.modelInteractionMaxChars
          })
        );
      }
    }
    if (!switchedAfterExhaustion) {
      throw new StagedCardPipelineError(
        "STAGED_MERGE_TOOL_CALL_INVALID",
        "unreachable merge correction state"
      );
    }
    // A different model starts from the original merge contract. Carrying the
    // exhausted model's correction transcript would bias the fallback model
    // toward repeating the same malformed call.
    context = input.initialContext;
  }
}

async function executeMergeTool(
  input: StagedCardPipelineInput,
  toolCall: StagedCardPipelineToolCall,
  scope: ReportCardChangeExecutionScope
): Promise<MergeToolResult> {
  return withReportLock(input, async () => {
    // The lock can be queued behind another same-report pipeline.  Check once
    // it is acquired, immediately before any tool is allowed to mutate files.
    throwIfAborted(input);
    const expectedReportHash = scope.expectedReportHash;
    let preparedResult: MergeToolResult | undefined;
    const prepareReceipt = async (prepared: ReportCardChangePreparedResult): Promise<void> => {
      if (
        prepared.outputFileName !== input.template.outputFileName ||
        prepared.candidateId !== scope.candidateId ||
        prepared.mergeMode !== scope.mergeMode ||
        prepared.batchId !== scope.batchId ||
        prepared.expectedReportHash !== expectedReportHash
      ) {
        throw new StagedCardPipelineError(
          "STAGED_MERGE_TOOL_CALL_INVALID",
          "merge tool prepared a receipt for a different saved scope"
        );
      }
      const result = parseToolResult(prepared);
      if (preparedResult !== undefined) {
        if (!sameMergeToolResult(preparedResult, result)) {
          throw new StagedCardPipelineError(
            "STAGED_MERGE_TOOL_CALL_INVALID",
            "merge tool prepared conflicting write-ahead results"
          );
        }
        return;
      }
      // The builtin tool invokes this before its atomic report replacement.
      // The durable receipt consequently closes the otherwise unavoidable
      // report-write -> pipeline-checkpoint crash window.
      await saveMergeReceipt(input, scope, result);
      preparedResult = result;
    };
    const raw = input.executeMergeTool
      ? await input.executeMergeTool({ toolCall, scope, prepareReceipt })
      : await executeBuiltinFileTool(toolCall.name, toolCall.arguments, {
          projectRoot: input.projectRoot,
          reportsRoot: reportsRoot(input),
          allowedReportFileNames: [input.template.outputFileName],
          reportCardChangeScope: scope,
          onReportCardChangePrepared: prepareReceipt
        });
    const result = parseToolResult(raw);
    if (preparedResult !== undefined) {
      if (!sameMergeToolResult(preparedResult, result)) {
        throw new StagedCardPipelineError(
          "STAGED_MERGE_TOOL_CALL_INVALID",
          "merge tool result does not match its write-ahead receipt"
        );
      }
      return result;
    }
    throw new StagedCardPipelineError(
      "STAGED_MERGE_TOOL_CALL_INVALID",
      "merge executor must prepare its durable receipt before returning a tool result"
    );
  });
}

function sameMergeToolResult(left: MergeToolResult, right: MergeToolResult): boolean {
  return (
    left.changed === right.changed &&
    left.newReportHash === right.newReportHash &&
    JSON.stringify(left.changedCardIds) === JSON.stringify(right.changedCardIds) &&
    JSON.stringify(left.changedFieldIds) === JSON.stringify(right.changedFieldIds) &&
    JSON.stringify(left.summaries) === JSON.stringify(right.summaries)
  );
}

async function saveMergeReceipt(
  input: StagedCardPipelineInput,
  scope: ReportCardChangeExecutionScope,
  result: MergeToolResult
): Promise<void> {
  await artifactStore(input).saveMergeReceipt({
      version: 1,
      jobId: input.jobId,
      windowId: input.window.windowId,
      templateId: input.template.templateId,
      candidateId: scope.candidateId,
      mergeMode: scope.mergeMode,
      ...(scope.batchId === undefined ? {} : { batchId: scope.batchId }),
      expectedReportHash: scope.expectedReportHash,
      newReportHash: result.newReportHash,
      changed: result.changed,
      changedCardIds: [...result.changedCardIds],
      changedFieldIds: [...result.changedFieldIds],
      summaries: result.summaries.map((summary) => ({ ...summary })),
      createdAt: input.now()
  });
}

function mergeToolResultFromReceipt(receipt: StagedCardMergeReceipt): MergeToolResult {
  return {
    changed: receipt.changed,
    newReportHash: receipt.newReportHash,
    changedCardIds: [...receipt.changedCardIds],
    changedFieldIds: [...receipt.changedFieldIds],
    summaries: receipt.summaries.map((summary) => ({ ...summary })),
    cardChangeSummaries: receipt.summaries.map((summary) => ({ ...summary }))
  };
}

function receiptWasConsumedByState(
  state: StagedCardProcessingState,
  receipt: StagedCardMergeReceipt
): boolean {
  const candidate = state.candidates.find((item) => item.candidateId === receipt.candidateId);
  if (!candidate || candidate.mergeMode !== receipt.mergeMode) {
    return false;
  }
  if (receipt.mergeMode === "whole_card") {
    return (
      candidate.resultingReportHash === receipt.newReportHash &&
      (candidate.status === "merged" ||
        (candidate.status === "failed" && candidate.resumeStatus === "merged"))
    );
  }
  const batch = candidate.fieldBatches?.find((item) => item.batchId === receipt.batchId);
  return batch?.status === "completed" && batch.resultingReportHash === receipt.newReportHash;
}

/**
 * A receipt is stored before the builtin tool atomically replaces the report.
 * At startup it has exactly three safe interpretations:
 *
 * - state already consumed it: cleanup is idempotent and must not leak into a
 *   later batch or candidate;
 * - the report matches its deterministic post-write hash: let the pending
 *   candidate consume it without a second model/tool merge;
 * - a changed receipt still sees its expected pre-write hash: the previous
 *   process stopped before the formal replacement, so discard the stale WAL.
 */
async function reconcileMergeReceiptBeforeRun(
  input: StagedCardPipelineInput,
  state: StagedCardProcessingState
): Promise<void> {
  const store = artifactStore(input);
  const key = artifactKey(input);
  const receipt = await store.loadMergeReceipt(key);
  if (!receipt) {
    return;
  }
  if (receiptWasConsumedByState(state, receipt)) {
    await store.deleteMergeReceipt(key);
    return;
  }
  const content = await readReport(input);
  const report = parseReportCards({
    content,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: boundaryProfile(input)
  });
  if (report.reportHash === receipt.newReportHash) {
    return;
  }
  if (receipt.changed && report.reportHash === receipt.expectedReportHash) {
    await store.deleteMergeReceipt(key);
    return;
  }
  throw new StagedCardPipelineError(
    "STAGED_MERGE_RECEIPT_MISMATCH",
    "saved write-ahead merge receipt does not match the current report or saved state"
  );
}

async function refreshIndexWithSummaries(
  input: StagedCardPipelineInput,
  usage: StagedCardPipelineResult["usage"],
  summaries: readonly { targetCardId: string; summary: string }[]
): Promise<ReportCardIndex> {
  const fixed = new Map(summaries.map((item) => [item.targetCardId, item.summary] as const));
  return (await ensureIndex(input, usage, fixed)).index;
}

function fieldStateManifest(fields: readonly ReportCardFieldManifestItem[]) {
  return fields.map((field) => ({
    fieldId: field.fieldId,
    fieldName: field.fieldName,
    source: field.source,
    charCount: field.charCount,
    fieldHash: field.fieldHash,
    matchedCardIds: [...field.targetCardIds]
  }));
}

function fieldStatePlan(batches: readonly ReportFieldBatch[]) {
  return batches.map((batch) => ({
    batchId: batch.batchId,
    ordinal: batch.ordinal,
    allowedFieldIds: [...batch.fieldIds]
  }));
}

function toPromptField(field: ReportCardFieldManifestItem): StagedFieldPromptBody {
  return {
    fieldId: field.fieldId,
    ...(field.cardId ? { targetCardId: field.cardId } : {}),
    matchedCardIds: [...field.targetCardIds],
    fieldName: field.fieldName,
    source: field.source,
    charCount: field.charCount,
    status: field.status,
    fieldHash: field.fieldHash,
    content: field.content
  };
}

interface CompletedFieldBatchPromptState {
  batchId: string;
  changedFieldIds: string[];
  cardChangeSummaries: Array<{ targetCardId: string; summary: string }>;
  resultingReportHash: string;
}

function createFieldBatchMergeContext(input: {
  pipeline: StagedCardPipelineInput;
  candidate: StagedCardCandidate;
  index: ReportCardIndex;
  reportHash: string;
  matched: readonly ReportCard[];
  fieldManifest: readonly ReportCardFieldManifestItem[];
  completedBatches: readonly CompletedFieldBatchPromptState[];
  batchId: string;
  batchOrdinal: number;
  totalBatchCount: number;
  fields: readonly StagedFieldPromptBody[];
}): StagedStageContext {
  return decorateContext(
    input.pipeline,
    usesV2PromptContract(input.pipeline)
      ? buildFieldBatchMergeStageContextV2({
          candidate: input.candidate,
          matchedCards: input.matched.map((card) => ({
            cardId: card.cardId,
            cardName: card.cardName,
            cardHash: card.cardHash,
            summary: input.index.cards.find((item) => item.cardId === card.cardId)?.summary ?? ""
          })),
          fieldManifest: input.fieldManifest.map((field) => ({
            fieldId: field.fieldId,
            ...(field.cardId ? { targetCardId: field.cardId } : {}),
            matchedCardIds: [...field.targetCardIds],
            fieldName: field.fieldName,
            source: field.source,
            charCount: field.charCount,
            status: field.status
          })),
          completedBatches: [...input.completedBatches],
          batchId: input.batchId,
          batchOrdinal: input.batchOrdinal,
          totalBatchCount: input.totalBatchCount,
          fields: [...input.fields],
          templateFullText: input.pipeline.template.templateFullText,
          summaryTargetChars: input.pipeline.defaults.summaryTargetChars,
          budgetChars: input.pipeline.defaults.modelInteractionMaxChars
        })
      : buildFieldBatchMergeStageContext({
          outputFileName: input.pipeline.template.outputFileName,
          reportHash: input.reportHash,
          indexHash: hashJson(input.index),
          candidate: input.candidate,
          matchedCards: input.matched.map((card) => ({
            cardId: card.cardId,
            cardName: card.cardName,
            cardHash: card.cardHash,
            summary: input.index.cards.find((item) => item.cardId === card.cardId)?.summary ?? ""
          })),
          fieldManifest: input.fieldManifest.map((field) => ({
            fieldId: field.fieldId,
            ...(field.cardId ? { targetCardId: field.cardId } : {}),
            matchedCardIds: [...field.targetCardIds],
            fieldName: field.fieldName,
            source: field.source,
            charCount: field.charCount,
            status: field.status
          })),
          completedBatches: [...input.completedBatches],
          batchId: input.batchId,
          batchOrdinal: input.batchOrdinal,
          totalBatchCount: input.totalBatchCount,
          fields: [...input.fields],
          templateRules: input.pipeline.template.mergeRules,
          summaryTargetChars: input.pipeline.defaults.summaryTargetChars,
          budgetChars: input.pipeline.defaults.modelInteractionMaxChars
        }),
    {
      candidateId: input.candidate.candidateId,
      mergeMode: "field_batch",
      batchId: input.batchId,
      batchOrdinal: input.batchOrdinal,
      totalBatchCount: input.totalBatchCount,
      completedBatchCount: input.completedBatches.length,
      matchedCardIds: input.matched.map((card) => card.cardId),
      fieldIds: input.fields.map((field) => field.fieldId),
      fieldChars: input.fields.reduce((sum, field) => sum + field.charCount, 0),
      resultingReportHash: input.reportHash
    }
  );
}

function planFieldBatchesForMerge(input: {
  pipeline: StagedCardPipelineInput;
  candidate: StagedCardCandidate;
  index: ReportCardIndex;
  reportHash: string;
  matched: readonly ReportCard[];
  fields: readonly ReportCardFieldManifestItem[];
}): ReportFieldBatch[] {
  const batches: ReportFieldBatch[] = [];
  let current: ReportCardFieldManifestItem[] = [];
  const conservativeTotalBatchCount = Math.max(1, input.fields.length);

  const fits = (fields: readonly ReportCardFieldManifestItem[]) => {
    const ordinal = batches.length;
    return contextFitsInteractionBudget(
      input.pipeline,
      createFieldBatchMergeContext({
        ...input,
        fieldManifest: input.fields,
        completedBatches: [],
        batchId: `batch-${String(ordinal + 1).padStart(4, "0")}`,
        batchOrdinal: ordinal,
        totalBatchCount: conservativeTotalBatchCount,
        fields: fields.map(toPromptField)
      })
    );
  };
  const flush = () => {
    if (current.length === 0) return;
    batches.push({
      batchId: `batch-${String(batches.length + 1).padStart(4, "0")}`,
      ordinal: batches.length,
      charCount: current.reduce((sum, field) => sum + field.charCount, 0),
      fieldIds: current.map((field) => field.fieldId),
      fields: current
    });
    current = [];
  };

  for (const field of input.fields) {
    const candidate = [...current, field];
    if (current.length > 0 && !fits(candidate)) {
      flush();
    }
    current.push(field);
    if (!fits(current)) {
      throw new StagedCardPipelineError(
        "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
        `field ${field.fieldId} exceeds the unified model interaction limit`
      );
    }
  }
  flush();
  return batches;
}

async function mergeWholeCard(input: {
  pipeline: StagedCardPipelineInput;
  candidate: StagedCardCandidate;
  candidateState: StagedCardCandidateProcessingState;
  index: ReportCardIndex;
  usage: StagedCardPipelineResult["usage"];
}): Promise<{ toolResult: MergeToolResult; index: ReportCardIndex }> {
  const content = await readReport(input.pipeline);
  const parsed = parseReportCards({
    content,
    reportRelativePath: input.pipeline.reportRelativePath,
    boundaryProfile: boundaryProfile(input.pipeline)
  });
  const receipt = await artifactStore(input.pipeline).loadMergeReceipt(artifactKey(input.pipeline));
  if (receipt) {
    if (
      receipt.candidateId !== input.candidate.candidateId ||
      receipt.mergeMode !== "whole_card" ||
      receipt.batchId !== undefined ||
      receipt.newReportHash !== parsed.reportHash
    ) {
      throw new StagedCardPipelineError(
        "FIELD_BATCH_RESUME_HASH_MISMATCH",
        "saved whole-card write receipt does not match the current report"
      );
    }
    const toolResult = mergeToolResultFromReceipt(receipt);
    if (toolResult.changed) {
      await input.pipeline.onReportWritten?.({
        candidateId: input.candidate.candidateId,
        mergeMode: "whole_card",
        reportHash: toolResult.newReportHash
      });
    }
    return {
      toolResult,
      index: await refreshIndexWithSummaries(input.pipeline, input.usage, toolResult.summaries)
    };
  }
  const matched = currentMatchedCards(input.pipeline, input.candidateState.matchedCardIds ?? [], content);
  const context = decorateContext(
    input.pipeline,
    usesV2PromptContract(input.pipeline)
      ? buildWholeCardMergeStageContextV2({
          candidate: input.candidate,
          matchedCards: matched.map((card) => ({
            cardId: card.cardId,
            cardName: card.cardName,
            cardHash: card.cardHash,
            summary: input.index.cards.find((item) => item.cardId === card.cardId)?.summary ?? "",
            cardMarkdown: card.cardMarkdown
          })),
          templateFullText: input.pipeline.template.templateFullText,
          summaryTargetChars: input.pipeline.defaults.summaryTargetChars,
          budgetChars: input.pipeline.defaults.modelInteractionMaxChars
        })
      : buildWholeCardMergeStageContext({
          outputFileName: input.pipeline.template.outputFileName,
          reportHash: parsed.reportHash,
          indexHash: hashJson(input.index),
          candidate: input.candidate,
          matchedCards: matched.map((card) => ({
            cardId: card.cardId,
            cardName: card.cardName,
            cardHash: card.cardHash,
            summary: input.index.cards.find((item) => item.cardId === card.cardId)?.summary ?? "",
            cardMarkdown: card.cardMarkdown
          })),
          templateRules: input.pipeline.template.mergeRules,
          summaryTargetChars: input.pipeline.defaults.summaryTargetChars,
          budgetChars: input.pipeline.defaults.modelInteractionMaxChars
        }),
    {
      candidateId: input.candidate.candidateId,
      mergeMode: "whole_card",
      matchedCardIds: matched.map((card) => card.cardId),
      resultingReportHash: parsed.reportHash
    }
  );
  if (!contextFitsInteractionBudget(input.pipeline, context)) {
    throw new StagedCardPipelineError(
      "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
      "whole-card context no longer fits after the merge mode was frozen"
    );
  }
  const scope: ReportCardChangeExecutionScope = {
    outputFileName: input.pipeline.template.outputFileName,
    candidateId: input.candidate.candidateId,
    mergeMode: "whole_card",
    expectedReportHash: parsed.reportHash,
    matchedCardIds: matched.map((card) => card.cardId),
    boundaryProfile: boundaryProfile(input.pipeline),
    reportRelativePath: input.pipeline.reportRelativePath,
    summaryMaxChars: input.pipeline.defaults.summaryMaxChars
  };
  const toolResult = await executeMergeDecisionWithCorrection({
    pipeline: input.pipeline,
    initialContext: context,
    scope,
    usage: input.usage
  });
  if (toolResult.changed) {
    await input.pipeline.onReportWritten?.({
      candidateId: input.candidate.candidateId,
      mergeMode: "whole_card",
      reportHash: toolResult.newReportHash
    });
  }
  return {
    toolResult,
    index: await refreshIndexWithSummaries(input.pipeline, input.usage, toolResult.summaries)
  };
}

function rebuildCurrentFieldLookup(
  input: StagedCardPipelineInput,
  content: string,
  matchedCardIds: readonly string[],
  savedManifest: readonly ReportCardFieldManifestItem[]
): Map<string, ReportCardFieldManifestItem> {
  const current = buildReportFieldManifest({
    content,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: boundaryProfile(input),
    matchedCardIds
  });
  const fields = new Map(current.fields.map((field) => [field.fieldId, field]));
  for (const field of savedManifest) {
    if (field.source === "incoming_only") fields.set(field.fieldId, field);
  }
  return fields;
}

async function finalizeFieldSummaries(input: {
  pipeline: StagedCardPipelineInput;
  candidate: StagedCardCandidate;
  candidateState: StagedCardCandidateProcessingState;
  index: ReportCardIndex;
  usage: StagedCardPipelineResult["usage"];
}): Promise<ReportCardIndex> {
  const content = await readReport(input.pipeline);
  const parsed = parseReportCards({
    content,
    reportRelativePath: input.pipeline.reportRelativePath,
    boundaryProfile: boundaryProfile(input.pipeline)
  });
  const summariesByCard = new Map<string, Array<{ summary: string; batchId?: string }>>();
  for (const batch of input.candidateState.fieldBatches ?? []) {
    for (const summary of batch.cardChangeSummaries ?? []) {
      const list = summariesByCard.get(summary.targetCardId) ?? [];
      list.push({ summary: summary.summary, batchId: batch.batchId });
      summariesByCard.set(summary.targetCardId, list);
    }
  }
  const final = new Map<string, string>();
  for (const [cardId, cardChangeSummaries] of summariesByCard) {
    const card = parsed.cards.find((item) => item.cardId === cardId);
    if (!card) throw new StagedCardPipelineError("REPORT_WRITE_FAILED", `changed card disappeared: ${cardId}`);
    const old = input.index.cards.find((item) => item.cardId === cardId);
    const context = decorateContext(
      input.pipeline,
      usesV2PromptContract(input.pipeline)
        ? buildIndexSummaryReevaluationStageContextV2({
            cardId,
            cardName: card.cardName,
            previousSummary: old?.summary,
            candidateSummary: input.candidate.summary,
            cardChangeSummaries,
            summaryTargetChars: input.pipeline.defaults.summaryTargetChars,
            outputContract: toV2JsonOutputContract(
              createSummaryResponseContract(input.pipeline.defaults.summaryMaxChars)
            ),
            budgetChars: input.pipeline.defaults.modelInteractionMaxChars
          })
        : buildIndexSummaryReevaluationStageContext({
            outputFileName: input.pipeline.template.outputFileName,
            reportHash: parsed.reportHash,
            cardId,
            cardName: card.cardName,
            previousSummary: old?.summary,
            candidateSummary: input.candidate.summary,
            cardChangeSummaries,
            summaryTargetChars: input.pipeline.defaults.summaryTargetChars,
            budgetChars: input.pipeline.defaults.modelInteractionMaxChars
          }),
      { candidateId: input.candidate.candidateId, matchedCardIds: [cardId] }
    );
    const request: ReportCardIndexSummaryRequest = {
      cardId,
      cardName: card.cardName,
      cardHash: card.cardHash,
      cardMarkdown: card.cardMarkdown,
      previousSummary: old?.summary
    };
    const [summary] = await parseStructuredWithRepair({
      pipeline: input.pipeline,
      sourceStage: "index",
      initialContext: context,
      contract: createSummaryResponseContract(input.pipeline.defaults.summaryMaxChars),
      validate: (value) => validateSummaries(value, [request], input.pipeline.defaults.summaryMaxChars),
      usage: input.usage
    });
    final.set(cardId, summary!.summary);
  }
  return (await ensureIndex(input.pipeline, input.usage, final)).index;
}

async function mergeFieldBatches(input: {
  pipeline: StagedCardPipelineInput;
  candidate: StagedCardCandidate;
  state: StagedCardProcessingState;
  index: ReportCardIndex;
  usage: StagedCardPipelineResult["usage"];
}): Promise<{ state: StagedCardProcessingState; index: ReportCardIndex; changed: boolean }> {
  const store = artifactStore(input.pipeline);
  let state = input.state;
  let candidateState = state.candidates.find((item) => item.candidateId === input.candidate.candidateId)!;
  let savedManifest: ReportCardFieldManifestItem[];
  if (!candidateState.fieldManifest || !candidateState.fieldBatchPlan) {
    const content = await readReport(input.pipeline);
    const manifest = buildReportFieldManifest({
      content,
      reportRelativePath: input.pipeline.reportRelativePath,
      boundaryProfile: boundaryProfile(input.pipeline),
      matchedCardIds: candidateState.matchedCardIds ?? [],
      incomingCardMarkdown: input.candidate.cardMarkdown,
      incomingCandidateId: input.candidate.candidateId
    });
    const plan = planFieldBatchesForMerge({
      pipeline: input.pipeline,
      candidate: input.candidate,
      index: input.index,
      reportHash: manifest.reportHash,
      matched: currentMatchedCards(
        input.pipeline,
        candidateState.matchedCardIds ?? [],
        content
      ),
      fields: manifest.fields
    });
    state = transitionStagedCardCandidate(state, input.candidate.candidateId, {
      status: "batching_fields",
      fieldManifest: fieldStateManifest(manifest.fields),
      fieldBatchPlan: fieldStatePlan(plan),
      resultingReportHash: manifest.reportHash,
      updatedAt: input.pipeline.now()
    });
    await store.saveState(state);
    candidateState = state.candidates.find((item) => item.candidateId === input.candidate.candidateId)!;
    savedManifest = manifest.fields;
  } else {
    const persistedFieldManifest = candidateState.fieldManifest;
    const content = await readReport(input.pipeline);
    const current = buildReportFieldManifest({
      content,
      reportRelativePath: input.pipeline.reportRelativePath,
      boundaryProfile: boundaryProfile(input.pipeline),
      matchedCardIds: candidateState.matchedCardIds ?? [],
      incomingCardMarkdown: input.candidate.cardMarkdown,
      incomingCandidateId: input.candidate.candidateId
    });
    const byId = new Map(current.fields.map((field) => [field.fieldId, field]));
    let completedBatches = (candidateState.fieldBatches ?? [])
      .filter((batch) => batch.status === "completed")
      .sort((left, right) => left.ordinal - right.ordinal);
    let expectedReportHash = completedBatches.at(-1)?.resultingReportHash ?? candidateState.resultingReportHash;
    const receipt = await store.loadMergeReceipt(artifactKey(input.pipeline));
    if (receipt) {
      const pendingBatch = getNextPendingFieldBatch(state, input.candidate.candidateId);
      if (
        !pendingBatch ||
        receipt.candidateId !== input.candidate.candidateId ||
        receipt.mergeMode !== "field_batch" ||
        receipt.batchId !== pendingBatch.batchId ||
        receipt.expectedReportHash !== expectedReportHash ||
        receipt.newReportHash !== current.reportHash
      ) {
        throw new StagedCardPipelineError(
          "FIELD_BATCH_RESUME_HASH_MISMATCH",
          "saved field-batch write receipt does not match the pending batch or current report"
        );
      }
      state = transitionStagedCardCandidate(state, input.candidate.candidateId, {
        status: "merging_field_batch",
        batchId: pendingBatch.batchId,
        changedFieldIds: receipt.changedFieldIds,
        cardChangeSummaries: receipt.summaries,
        resultingReportHash: receipt.newReportHash,
        updatedAt: input.pipeline.now()
      });
      await store.saveState(state);
      await store.deleteMergeReceipt(artifactKey(input.pipeline));
      if (receipt.changed) {
        await input.pipeline.onReportWritten?.({
          candidateId: input.candidate.candidateId,
          mergeMode: "field_batch",
          reportHash: receipt.newReportHash
        });
      }
      candidateState = state.candidates.find((item) => item.candidateId === input.candidate.candidateId)!;
      completedBatches = (candidateState.fieldBatches ?? [])
        .filter((batch) => batch.status === "completed")
        .sort((left, right) => left.ordinal - right.ordinal);
      expectedReportHash = completedBatches.at(-1)?.resultingReportHash ?? candidateState.resultingReportHash;
    }
    if (expectedReportHash && expectedReportHash !== current.reportHash) {
      throw new StagedCardPipelineError(
        "FIELD_BATCH_RESUME_HASH_MISMATCH",
        `saved field-batch report hash ${expectedReportHash} does not match current report ${current.reportHash}`
      );
    }
    const completedFieldIds = new Set(
      completedBatches.flatMap((batch) => batch.allowedFieldIds)
    );
    const savedFieldById = new Map(persistedFieldManifest.map((field) => [field.fieldId, field]));
    for (const batch of candidateState.fieldBatches ?? []) {
      for (const fieldId of batch.allowedFieldIds) {
        const savedField = savedFieldById.get(fieldId);
        if (!savedField || batch.inputFieldHashes[fieldId] !== savedField.fieldHash) {
          throw new StagedCardPipelineError(
            "FIELD_BATCH_RESUME_HASH_MISMATCH",
            `saved field-batch input hash is inconsistent for ${fieldId}`
          );
        }
      }
    }
    savedManifest = persistedFieldManifest.map((saved, ordinal) => {
      const field = byId.get(saved.fieldId);
      if (!field && saved.source === "incoming_only" && completedFieldIds.has(saved.fieldId)) {
        return {
          fieldId: saved.fieldId,
          ordinal,
          cardId: null,
          cardName: input.candidate.cardName,
          fieldName: saved.fieldName,
          source: saved.source,
          content: "",
          charCount: saved.charCount,
          fieldHash: saved.fieldHash,
          targetCardIds: [...(saved.matchedCardIds ?? candidateState.matchedCardIds ?? [])],
          status: "pending" as const
        };
      }
      if (!field) {
        throw new StagedCardPipelineError(
          "FIELD_BATCH_RESUME_HASH_MISMATCH",
          `saved pending field disappeared: ${saved.fieldId}`
        );
      }
      return { ...field, ordinal };
    });
  }

  // A resumed candidate may already have committed every field batch before a
  // later index-finalization failure.  Preserve that fact so the caller still
  // registers the report as written after recovery.
  let changed = (candidateState.fieldBatches ?? []).some(
    (batch) => (batch.changedFieldIds?.length ?? 0) > 0
  );
  while (true) {
    candidateState = state.candidates.find((item) => item.candidateId === input.candidate.candidateId)!;
    const nextBatch = getNextPendingFieldBatch(state, input.candidate.candidateId);
    if (!nextBatch) break;
    const content = await readReport(input.pipeline);
    const parsed = parseReportCards({
      content,
      reportRelativePath: input.pipeline.reportRelativePath,
      boundaryProfile: boundaryProfile(input.pipeline)
    });
    const matched = currentMatchedCards(input.pipeline, candidateState.matchedCardIds ?? [], content);
    const currentFields = rebuildCurrentFieldLookup(
      input.pipeline,
      content,
      candidateState.matchedCardIds ?? [],
      savedManifest
    );
    const fields = nextBatch.allowedFieldIds.map((fieldId) => {
      const field = currentFields.get(fieldId);
      if (!field) throw new StagedCardPipelineError("REPORT_WRITE_FAILED", `pending field disappeared: ${fieldId}`);
      if (nextBatch.inputFieldHashes[fieldId] !== field.fieldHash) {
        throw new StagedCardPipelineError(
          "FIELD_BATCH_RESUME_HASH_MISMATCH",
          `pending field hash changed before batch ${nextBatch.batchId}: ${fieldId}`
        );
      }
      return toPromptField(field);
    });
    const completedBatches = (candidateState.fieldBatches ?? [])
      .filter((batch) => batch.status === "completed")
      .map((batch) => ({
        batchId: batch.batchId,
        changedFieldIds: batch.changedFieldIds ?? [],
        cardChangeSummaries: batch.cardChangeSummaries ?? [],
        resultingReportHash: batch.resultingReportHash!
      }));
    const context = createFieldBatchMergeContext({
      pipeline: input.pipeline,
      candidate: input.candidate,
      index: input.index,
      reportHash: parsed.reportHash,
      matched,
      fieldManifest: savedManifest,
      completedBatches,
      batchId: nextBatch.batchId,
      batchOrdinal: nextBatch.ordinal,
      totalBatchCount: candidateState.fieldBatches?.length ?? 0,
      fields
    });
    if (!contextFitsInteractionBudget(input.pipeline, context)) {
      throw new StagedCardPipelineError(
        "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
        `field batch ${nextBatch.batchId} exceeds the unified model interaction limit`
      );
    }
    const scope: ReportCardChangeExecutionScope = {
      outputFileName: input.pipeline.template.outputFileName,
      candidateId: input.candidate.candidateId,
      mergeMode: "field_batch",
      expectedReportHash: parsed.reportHash,
      batchId: nextBatch.batchId,
      matchedCardIds: candidateState.matchedCardIds ?? [],
      allowedFieldIds: nextBatch.allowedFieldIds,
      fieldManifest: savedManifest,
      boundaryProfile: boundaryProfile(input.pipeline),
      reportRelativePath: input.pipeline.reportRelativePath,
      summaryMaxChars: input.pipeline.defaults.summaryMaxChars
    };
    const toolResult = await executeMergeDecisionWithCorrection({
      pipeline: input.pipeline,
      initialContext: context,
      scope,
      usage: input.usage
    });
    changed ||= toolResult.changed;
    state = transitionStagedCardCandidate(state, input.candidate.candidateId, {
      status: "merging_field_batch",
      batchId: nextBatch.batchId,
      changedFieldIds: toolResult.changedFieldIds,
      cardChangeSummaries: toolResult.cardChangeSummaries,
      resultingReportHash: toolResult.newReportHash,
      updatedAt: input.pipeline.now()
    });
    await store.saveState(state);
    await store.deleteMergeReceipt(artifactKey(input.pipeline));
    if (toolResult.changed) {
      await input.pipeline.onReportWritten?.({
        candidateId: input.candidate.candidateId,
        mergeMode: "field_batch",
        reportHash: toolResult.newReportHash
      });
    }
  }
  candidateState = state.candidates.find((item) => item.candidateId === input.candidate.candidateId)!;
  if (candidateState.status !== "finalizing_index") {
    state = transitionStagedCardCandidate(state, input.candidate.candidateId, {
      status: "finalizing_index",
      updatedAt: input.pipeline.now()
    });
    await store.saveState(state);
  }
  candidateState = state.candidates.find((item) => item.candidateId === input.candidate.candidateId)!;
  const index = await finalizeFieldSummaries({
    pipeline: input.pipeline,
    candidate: input.candidate,
    candidateState,
    index: input.index,
    usage: input.usage
  });
  state = transitionStagedCardCandidate(state, input.candidate.candidateId, {
    status: "merged",
    resultingReportHash: index.reportHash,
    updatedAt: input.pipeline.now()
  });
  await store.saveState(state);
  return { state, index, changed };
}

function selectMergeMode(
  input: StagedCardPipelineInput,
  candidate: StagedCardCandidate,
  index: ReportCardIndex,
  matchedCardIds: readonly string[],
  content: string
): "whole_card" | "field_batch" {
  const matched = currentMatchedCards(input, matchedCardIds, content);
  const parsed = parseReportCards({
    content,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: boundaryProfile(input)
  });
  const matchedCards = matched.map((card) => ({
    cardId: card.cardId,
    cardName: card.cardName,
    cardHash: card.cardHash,
    summary: index.cards.find((item) => item.cardId === card.cardId)?.summary ?? "",
    cardMarkdown: card.cardMarkdown
  }));
  const context = usesV2PromptContract(input)
    ? buildWholeCardMergeStageContextV2({
        candidate,
        matchedCards,
        templateFullText: input.template.templateFullText,
        summaryTargetChars: input.defaults.summaryTargetChars,
        budgetChars: input.defaults.modelInteractionMaxChars
      })
    : buildWholeCardMergeStageContext({
        outputFileName: input.template.outputFileName,
        reportHash: parsed.reportHash,
        indexHash: hashJson(index),
        candidate,
        matchedCards,
        templateRules: input.template.mergeRules,
        summaryTargetChars: input.defaults.summaryTargetChars,
        budgetChars: input.defaults.modelInteractionMaxChars
      });
  const prepared = withResolvedInteractionBudget(input, decorateContext(input, context));
  const decision = decideMergeContextMode({
    wholeCardInteractionChars: prepared.manifest.interactionChars,
    maxInteractionChars: resolvedInteractionTotalBudgetChars(input, prepared)
  });
  return decision.mode;
}

async function failCandidate(
  input: StagedCardPipelineInput,
  state: StagedCardProcessingState,
  candidateId: string,
  error: unknown
): Promise<StagedCardProcessingState> {
  const current = state.candidates.find((candidate) => candidate.candidateId === candidateId);
  if (
    !current ||
    current.status === "failed" ||
    current.status === "written_new" ||
    current.status === "merged" ||
    current.status === "skipped_sensitive"
  ) {
    return state;
  }
  const next = transitionStagedCardCandidate(state, current.candidateId, {
    status: "failed",
    failure: {
      code: error instanceof StagedCardPipelineError ? error.code : "STAGED_PIPELINE_FAILED",
      message: error instanceof Error ? error.message : String(error),
      occurredAt: input.now()
    },
    updatedAt: input.now()
  });
  await artifactStore(input).saveState(next);
  return next;
}

function candidateHasCommittedFieldBatch(
  candidate: StagedCardCandidateProcessingState
): boolean {
  return candidate.status === "finalizing_index" ||
    (candidate.fieldBatches?.some((batch) => batch.status === "completed") ?? false);
}

async function skipSensitiveCandidate(
  input: StagedCardPipelineInput,
  state: StagedCardProcessingState,
  error: StagedSensitiveCandidateSkipError
): Promise<StagedCardProcessingState> {
  const candidateId = error.context.candidateId;
  const current = candidateId === undefined
    ? undefined
    : state.candidates.find((candidate) => candidate.candidateId === candidateId);
  if (!current) {
    throw new StagedSensitiveInputBlockedError(
      "STAGED_SENSITIVE_INPUT_BLOCKED",
      { ...error.context, disposition: "block" },
      { cause: error }
    );
  }
  if (candidateHasCommittedFieldBatch(current)) {
    throw new StagedSensitiveInputBlockedError(
      "STAGED_SENSITIVE_INPUT_BLOCKED",
      { ...error.context, disposition: "block" },
      { cause: error }
    );
  }
  const next = transitionStagedCardCandidate(state, current.candidateId, {
    status: "skipped_sensitive",
    failure: {
      code: error.code,
      message: error.message,
      details: { ...error.context },
      occurredAt: input.now()
    },
    updatedAt: input.now()
  });
  await artifactStore(input).saveState(next);
  return next;
}

function hasActiveFieldBatchResume(state: StagedCardProcessingState): boolean {
  return state.candidates.some((candidate) => {
    if (candidate.mergeMode !== "field_batch") {
      return false;
    }
    const status = candidate.status === "failed" ? candidate.resumeStatus : candidate.status;
    return status === "batching_fields" || status === "merging_field_batch" || status === "finalizing_index";
  });
}

async function loadIndexForPipelineStart(
  input: StagedCardPipelineInput,
  state: StagedCardProcessingState,
  usage: StagedCardPipelineResult["usage"]
): Promise<ReportCardIndex> {
  if (!hasActiveFieldBatchResume(state)) {
    return (await ensureIndex(input, usage)).index;
  }

  // A successful field batch intentionally leaves the on-disk index dirty until all
  // batches for this candidate finish. Rebuilding it here would re-summarize a partial
  // card and would also break the saved-field-batch resume contract.
  const loaded = await loadReportCardIndex({
    projectRoot: input.projectRoot,
    indexRelativePath: indexRelativePath(input),
    reportRelativePath: input.reportRelativePath,
    summaryMaxChars: input.defaults.summaryMaxChars
  });
  if (loaded.index && loaded.status !== "bootstrap_failed") {
    return loaded.index;
  }
  return (await ensureIndex(input, usage)).index;
}

export async function runStagedCardPipeline(
  input: StagedCardPipelineInput
): Promise<StagedCardPipelineResult> {
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const extraction = await extractStagedCardArtifact(input, usage);
  const store = artifactStore(input);
  let state = await store.loadState(artifactKey(input));
  if (!state) {
    state = createInitialStagedCardProcessingState(extraction.artifact, input.now());
    await store.saveState(state);
  }
  await reconcileMergeReceiptBeforeRun(input, state);
  let index = await loadIndexForPipelineStart(input, state, usage);
  let wroteReport = false;

  for (const candidate of [...extraction.artifact.cards].sort((left, right) => left.ordinal - right.ordinal)) {
    try {
      let current = state.candidates.find((item) => item.candidateId === candidate.candidateId)!;
      if (
        current.status === "written_new" ||
        current.status === "merged" ||
        current.status === "skipped_sensitive"
      ) continue;
      if (current.status === "failed") {
        state = resumeFailedStagedCardCandidate(state, candidate.candidateId, input.now());
        await store.saveState(state);
        current = state.candidates.find((item) => item.candidateId === candidate.candidateId)!;
      }
      // A cleanup failure can mark a candidate as failed after its durable
      // state checkpoint already reached a terminal status.  Once resumed,
      // do not try to merge/write that same candidate a second time.
      if (
        current.status === "written_new" ||
        current.status === "merged" ||
        current.status === "skipped_sensitive"
      ) continue;
      if (current.status === "pending_match") {
        const match = await matchCandidate(input, candidate, index, usage);
        state = transitionStagedCardCandidate(state, candidate.candidateId, {
          status: match.result === "new" ? "matched_new" : "matched_existing",
          matchedCardIds: match.matchedCardIds,
          updatedAt: input.now()
        });
        await store.saveState(state);
        current = state.candidates.find((item) => item.candidateId === candidate.candidateId)!;
      }
      if (current.status === "matched_new") {
        const write = await addNewCard(input, candidate);
        wroteReport ||= write.changed;
        index = (await ensureIndex(input, usage, new Map([[write.cardId, candidate.summary]]))).index;
        state = transitionStagedCardCandidate(state, candidate.candidateId, {
          status: "written_new",
          resultingReportHash: write.reportHash,
          updatedAt: input.now()
        });
        await store.saveState(state);
        await store.deleteMergeReceipt(artifactKey(input));
        continue;
      }
      if (current.status === "matched_existing") {
        const mode = selectMergeMode(
          input,
          candidate,
          index,
          current.matchedCardIds ?? [],
          await readReport(input)
        );
        state = transitionStagedCardCandidate(state, candidate.candidateId, {
          status: "merge_pending",
          mergeMode: mode,
          updatedAt: input.now()
        });
        await store.saveState(state);
        current = state.candidates.find((item) => item.candidateId === candidate.candidateId)!;
      }
      if (current.mergeMode === "whole_card") {
        if (current.status === "merge_pending") {
          state = transitionStagedCardCandidate(state, candidate.candidateId, {
            status: "merging_whole_card",
            updatedAt: input.now()
          });
          await store.saveState(state);
        }
        current = state.candidates.find((item) => item.candidateId === candidate.candidateId)!;
        const merged = await mergeWholeCard({ pipeline: input, candidate, candidateState: current, index, usage });
        wroteReport ||= merged.toolResult.changed;
        index = merged.index;
        state = transitionStagedCardCandidate(state, candidate.candidateId, {
          status: "merged",
          resultingReportHash: merged.toolResult.newReportHash,
          updatedAt: input.now()
        });
        await store.saveState(state);
        await store.deleteMergeReceipt(artifactKey(input));
        continue;
      }
      if (current.mergeMode === "field_batch") {
        const merged = await mergeFieldBatches({ pipeline: input, candidate, state, index, usage });
        state = merged.state;
        index = merged.index;
        wroteReport ||= merged.changed;
      }
    } catch (error) {
      // Field-batch persistence happens inside mergeFieldBatches. Reload the most recent
      // checkpoint before marking the candidate failed so an outer stale `state` value
      // cannot erase successfully committed batches.
      state = (await store.loadState(artifactKey(input))) ?? state;
      if (error instanceof StagedSensitiveCandidateSkipError) {
        state = await skipSensitiveCandidate(input, state, error);
        continue;
      }
      state = await failCandidate(input, state, candidate.candidateId, error);
      throw error;
    }
  }

  const content = await readReport(input);
  try {
    assertReportCardIndexMatchesReport({
      index,
      reportContent: content,
      reportRelativePath: input.reportRelativePath,
      boundaryProfile: boundaryProfile(input),
      summaryMaxChars: input.defaults.summaryMaxChars
    });
  } catch (error) {
    throw new StagedCardPipelineError(
      "REPORT_CARD_INDEX_INCONSISTENT",
      "the final report-card index does not match the report",
      { cause: error }
    );
  }
  return {
    status: "completed",
    artifact: extraction.artifact,
    state,
    index,
    reportIndexConsistent: true,
    coverageOutcome: wroteReport ? "written" : "no_update",
    usage
  };
}
