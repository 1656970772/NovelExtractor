import fs from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  classifyToolEffects,
  isReportCardMergeToolName,
  isWriteTool,
  reportCardMergeToolNames,
  type BuiltinToolName,
  type ReportCardMergeToolName
} from "./toolPolicy";
import { BashJobManager } from "./reasonix/bashJobs";
import { PathResolver, resolveReadablePath } from "./reasonix/pathResolver";
import type { ReasonixShellConfig } from "./reasonix/workspace";
import { Workspace } from "./reasonix/workspace";
import { createReadFileTool } from "./reasonix/tools/readFileTool";
import { createWriteFileTool } from "./reasonix/tools/writeFileTool";
import { createEditFileTool } from "./reasonix/tools/editFileTool";
import { createMultiEditTool } from "./reasonix/tools/multiEditTool";
import { createGrepTool } from "./reasonix/tools/grepTool";
import { createGlobTool } from "./reasonix/tools/globTool";
import { createLsTool } from "./reasonix/tools/lsTool";
import {
  createBashOutputTool,
  createBashTool,
  createKillShellTool,
  createWaitTool
} from "./reasonix/tools/bashTool";
import {
  applyReportCardChanges,
  countUnicodeCodePoints,
  parseReportCards,
  type FieldBatchChange,
  type ReportCardBoundaryProfile,
  type ReportCardFieldManifestItem,
  type WholeCardChange,
} from "./reportCards";
import {
  applyReportFieldUpdates,
  readReportFieldBlocks,
  type ReportFieldQuery,
  type ReportFieldWriteUpdate
} from "./reportFieldBlocks";
import { decodeResidualStringEscapes } from "./residualStringEscapes";

export interface ToolExecutionContext {
  projectRoot: string;
  reportsRoot: string;
  maxReadBytes?: number;
  maxPreviewChars?: number;
  maxGrepFiles?: number;
  maxGrepTotalBytes?: number;
  maxGrepMatches?: number;
  ignoredDirectoryNames?: readonly string[];
  readAliasRoots?: ReadonlyArray<{ token: string; root: string }>;
  jobManager?: BashJobManager;
  sessionId?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  bashTimeoutSeconds?: number;
  shell?: ReasonixShellConfig;
  allowedReportFileNames?: readonly string[];
  reportCardChangeScope?: ReportCardChangeExecutionScope;
  /**
   * Write-ahead hook for the staged-card pipeline.  The report-card tool calls
   * this only after it has derived and validated the deterministic result, but
   * before it atomically replaces the formal report.  A host can durably save
   * the result and later prove a write completed from `newReportHash` even if
   * the process stops between the report replacement and the tool return.
   */
  onReportCardChangePrepared?: (result: ReportCardChangePreparedResult) => Promise<void> | void;
}

export interface ReportCardChangeExecutionScope {
  outputFileName: string;
  candidateId: string;
  mergeMode: "whole_card" | "field_batch";
  expectedReportHash: string;
  matchedCardIds: readonly string[];
  batchId?: string;
  allowedFieldIds?: readonly string[];
  fieldManifest?: readonly ReportCardFieldManifestItem[];
  boundaryProfile?: ReportCardBoundaryProfile;
  reportRelativePath?: string;
  summaryMaxChars: number;
}

/**
 * Internal write-ahead record supplied to a host persistence boundary.  This
 * does not alter the model-facing merge-tool arguments or result protocol.
 */
export interface ReportCardChangePreparedResult {
  outputFileName: string;
  candidateId: string;
  mergeMode: "whole_card" | "field_batch";
  batchId?: string;
  expectedReportHash: string;
  changed: boolean;
  newReportHash: string;
  changedCardIds: string[];
  changedFieldIds: string[];
  summaries: Array<{ targetCardId: string; summary: string }>;
}

export class ToolExecutionError extends Error {
  constructor(
    message: string,
    readonly code:
      | "UNKNOWN_TOOL"
      | "INVALID_ARGUMENTS"
      | "UNSAFE_PATH"
      | "NOT_FOUND"
      | "IO_ERROR"
      | "CARD_NOT_FOUND"
      | "FIELD_NOT_FOUND"
      | "FIELD_AMBIGUOUS"
      | "INVALID_FIELD_CONTENT"
      | "INVALID_CARD_CONTENT",
    readonly output?: string,
    readonly recoverableByModel = false
  ) {
    super(message);
    this.name = "ToolExecutionError";
  }
}

const MARK_NO_UPDATE_TOOL_NAME = "mark_no_update";
const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const reportCardWriteLocks = new Map<string, Promise<void>>();

export async function executeBuiltinFileTool(name: string, rawArguments: unknown, context: ToolExecutionContext): Promise<string> {
  try {
    classifyToolEffects(name);
  } catch (error) {
    throw toToolError(error, "UNKNOWN_TOOL");
  }

  try {
    if (name === MARK_NO_UPDATE_TOOL_NAME) {
      return executeMarkNoUpdate(rawArguments, context);
    }

    if (name === "read_report_excerpt") {
      return executeReadReportExcerpt(rawArguments, context);
    }

    if (name === "upsert_report_section") {
      return executeUpsertReportSection(rawArguments, context);
    }

    if (name === "reject_report_card_match") {
      throw new ToolExecutionError(
        "reject_report_card_match is a staged-pipeline control decision and cannot be executed as a file tool",
        "INVALID_ARGUMENTS"
      );
    }

    if (isReportCardMergeToolName(name)) {
      return executeReportCardMergeTool(name, rawArguments, context);
    }

    const workspace = createReasonixWorkspace(context);
    const tool = createReasonixTool(name as BuiltinToolName, workspace);
    const executionArguments = normalizeReasonixArguments(name, rawArguments, context);
    validateReadBudget(name, executionArguments, context, workspace);

    return await tool.execute(executionArguments, {
      jobManager: context.jobManager,
      sessionId: context.sessionId,
      signal: context.signal,
      env: context.env
    });
  } catch (error) {
    throw toToolError(error, "IO_ERROR");
  }
}

async function executeReportCardMergeTool(
  name: ReportCardMergeToolName,
  rawArguments: unknown,
  context: ToolExecutionContext
): Promise<string> {
  const scope = context.reportCardChangeScope;
  if (scope === undefined) {
    throw new ToolExecutionError(`${name} requires a saved execution scope`, "INVALID_ARGUMENTS");
  }
  if (!reportCardMergeToolNames(scope.mergeMode).some((allowedName) => allowedName === name)) {
    throw new ToolExecutionError(`${name} is not allowed for ${scope.mergeMode}`, "INVALID_ARGUMENTS");
  }

  const outputFileName = validateFlatReportFileName(scope.outputFileName);
  if (context.allowedReportFileNames !== undefined && !context.allowedReportFileNames.includes(outputFileName)) {
    throw new ToolExecutionError("Path is outside allowed root", "UNSAFE_PATH");
  }
  assertReportsRootInsideProject(context);
  const reportPath = path.join(context.reportsRoot, outputFileName);
  assertReportPathInsideReportsRoot(context.reportsRoot, reportPath);
  await assertExistingReportFileIsSafe(reportPath);

  const reportRelativePath = normalizeReportRelativePath(
    scope.reportRelativePath ?? path.posix.join("reports", outputFileName)
  );

  return withReportCardWriteLock(reportPath, async () => {
    const currentContent = await readReportFileIfExists(reportPath);
    const common = {
      content: currentContent,
      reportRelativePath,
      ...(scope.boundaryProfile === undefined ? {} : { boundaryProfile: scope.boundaryProfile }),
      expectedReportHash: scope.expectedReportHash,
      matchedCardIds: scope.matchedCardIds
    };
    let decision: NormalizedReportCardMergeDecision;
    try {
      decision = normalizeReportCardMergeDecision(name, rawArguments, scope, currentContent, reportRelativePath);
    } catch (error) {
      throw asModelInputToolError(error);
    }
    const result = scope.mergeMode === "whole_card"
      ? applyReportCardChanges({
          ...common,
          mergeMode: "whole_card",
          changes: decision.wholeCardChanges
        })
      : applyReportCardChanges({
          ...common,
          mergeMode: "field_batch",
          batchId: scope.batchId,
          allowedFieldIds: scope.allowedFieldIds ?? [],
          fieldManifest: scope.fieldManifest ?? [],
          changes: decision.fieldBatchChanges
        });

    if (!result.ok) {
      throw new ToolExecutionError(
        result.message,
        mapReportCardChangeErrorCode(result.code),
        undefined,
        result.recoverableByModel
      );
    }

    const summaries = scope.mergeMode === "whole_card"
        ? decision.wholeCardChanges
            .filter(
              (change): change is Extract<WholeCardChange, { operation: "replace_card" }> =>
                change.operation === "replace_card" && result.changedCardIds.includes(change.targetCardId)
            )
            .map((change) => ({ targetCardId: change.targetCardId, summary: change.summary ?? "" }))
        : validateFieldBatchChangeSummaries({
            summaries: decision.cardChangeSummaries,
            changedCardIds: result.changedCardIds,
            summaryMaxChars: scope.summaryMaxChars
          });

    const preparedResult: ReportCardChangePreparedResult = {
      outputFileName,
      candidateId: scope.candidateId,
      mergeMode: scope.mergeMode,
      ...(scope.batchId === undefined ? {} : { batchId: scope.batchId }),
      expectedReportHash: scope.expectedReportHash,
      changed: result.changed,
      newReportHash: result.newReportHash,
      changedCardIds: [...result.changedCardIds],
      changedFieldIds: [...result.changedFieldIds],
      summaries: summaries.map((summary) => ({ ...summary }))
    };

    // This is a write-ahead record rather than a post-write notification:
    // persistence must complete before the formal report can be replaced.
    // On restart the host compares `newReportHash` with the current report to
    // distinguish a completed replacement from an interrupted pre-write.
    await context.onReportCardChangePrepared?.({
      ...preparedResult,
      changedCardIds: [...preparedResult.changedCardIds],
      changedFieldIds: [...preparedResult.changedFieldIds],
      summaries: preparedResult.summaries.map((summary) => ({ ...summary }))
    });

    if (result.changed) {
      await atomicWriteReportCardContent(reportPath, result.content);
    }

    return JSON.stringify({
      ...preparedResult,
      operations: result.operations,
      ...(decision.noChangeReason === undefined ? {} : { reason: decision.noChangeReason }),
      cardChangeSummaries: scope.mergeMode === "field_batch" ? summaries : undefined
    });
  });
}

export interface NormalizedReportCardMergeDecision {
  wholeCardChanges: WholeCardChange[];
  fieldBatchChanges: FieldBatchChange[];
  cardChangeSummaries: Array<{ targetCardId: string; summary: string }>;
  noChangeReason?: string;
}

export function normalizeReportCardMergeDecision(
  name: ReportCardMergeToolName,
  rawArguments: unknown,
  scope: ReportCardChangeExecutionScope,
  currentContent: string,
  reportRelativePath: string
): NormalizedReportCardMergeDecision {
  if (name === "skip_report_card_changes") {
    const args = parseToolObject(name, rawArguments, ["reason"]);
    return {
      wholeCardChanges: [],
      fieldBatchChanges: [],
      cardChangeSummaries: [],
      noChangeReason: requiredNonEmptyString(args.reason, "reason")
    };
  }

  if (name === "apply_whole_card_changes") {
    const args = parseToolObject(name, rawArguments, ["changes"]);
    const changes = requiredObjectArray(args.changes, "changes");
    const cardsById = new Map(
      parseReportCards({
        content: currentContent,
        reportRelativePath,
        ...(scope.boundaryProfile === undefined ? {} : { boundaryProfile: scope.boundaryProfile })
      }).cards.map((card) => [card.cardId, card])
    );
    const wholeCardChanges = changes.map((change) => {
      assertOnlyKeys(name, change, ["targetCardId", "content", "summary"]);
      const targetCardId = requiredNonEmptyString(change.targetCardId, "changes.targetCardId");
      if (!scope.matchedCardIds.includes(targetCardId)) {
        throw new ToolExecutionError("changes.targetCardId is outside the saved matched cards", "INVALID_ARGUMENTS");
      }
      const target = cardsById.get(targetCardId);
      if (target === undefined) {
        throw new ToolExecutionError(`matched card not found: ${targetCardId}`, "CARD_NOT_FOUND");
      }
      const content = requiredNonEmptyString(change.content, "changes.content", false);
      const summary = requiredNonEmptyString(change.summary, "changes.summary");
      validateSummaryLength(summary, scope.summaryMaxChars);
      assertNoInternalReportMetadata(content);
      return {
        operation: "replace_card" as const,
        targetCardId,
        expectedCardHash: target.cardHash,
        content,
        summary
      };
    });
    return { wholeCardChanges, fieldBatchChanges: [], cardChangeSummaries: [] };
  }

  if (scope.batchId === undefined || scope.allowedFieldIds === undefined || scope.fieldManifest === undefined) {
    throw new ToolExecutionError("field_batch requires a complete saved execution scope", "INVALID_ARGUMENTS");
  }
  const args = parseToolObject(name, rawArguments, ["changes", "cardChangeSummaries"]);
  const changes = requiredObjectArray(args.changes, "changes");
  const fieldsById = new Map(scope.fieldManifest.map((field) => [field.fieldId, field]));
  const allowedFieldIds = new Set(scope.allowedFieldIds);
  const fieldBatchChanges = changes.map((change) => {
    assertOnlyKeys(name, change, ["targetCardId", "fieldId", "content"]);
    const targetCardId = requiredNonEmptyString(change.targetCardId, "changes.targetCardId");
    const fieldId = requiredNonEmptyString(change.fieldId, "changes.fieldId");
    if (!allowedFieldIds.has(fieldId)) {
      throw new ToolExecutionError("changes.fieldId is outside the saved current field batch", "INVALID_ARGUMENTS");
    }
    const field = fieldsById.get(fieldId);
    if (field === undefined) {
      throw new ToolExecutionError(`saved field not found: ${fieldId}`, "FIELD_NOT_FOUND");
    }
    if (!field.targetCardIds.includes(targetCardId)) {
      throw new ToolExecutionError("changes.targetCardId is not allowed for changes.fieldId", "INVALID_ARGUMENTS");
    }
    const content = requiredNonEmptyString(change.content, "changes.content", false);
    assertNoInternalReportMetadata(content);
    return field.source === "existing"
      ? {
          operation: "replace_field" as const,
          targetCardId,
          fieldId,
          fieldName: field.fieldName,
          expectedFieldHash: field.fieldHash,
          content
        }
      : {
          operation: "add_field" as const,
          targetCardId,
          fieldId,
          fieldName: field.fieldName,
          content
        };
  });
  const cardChangeSummaries = requiredObjectArray(args.cardChangeSummaries, "cardChangeSummaries").map((item) => {
    assertOnlyKeys(name, item, ["targetCardId", "summary"]);
    return {
      targetCardId: requiredNonEmptyString(item.targetCardId, "cardChangeSummaries.targetCardId"),
      summary: requiredNonEmptyString(item.summary, "cardChangeSummaries.summary")
    };
  });
  const summaryIds = cardChangeSummaries.map((item) => item.targetCardId);
  if (new Set(summaryIds).size !== summaryIds.length) {
    throw new ToolExecutionError("cardChangeSummaries contains duplicate targetCardId", "INVALID_ARGUMENTS");
  }
  return { wholeCardChanges: [], fieldBatchChanges, cardChangeSummaries };
}

function parseToolObject(
  name: ReportCardMergeToolName,
  rawArguments: unknown,
  allowedKeys: readonly string[]
): Record<string, unknown> {
  const args = parseObjectArgument(rawArguments);
  if (args === undefined) {
    throw new ToolExecutionError("Tool arguments must be an object", "INVALID_ARGUMENTS");
  }
  assertOnlyKeys(name, args, allowedKeys);
  return args;
}

function assertOnlyKeys(name: string, value: Record<string, unknown>, allowedKeys: readonly string[]): void {
  const allowed = new Set(allowedKeys);
  const extraKeys = Object.keys(value).filter((key) => !allowed.has(key));
  if (extraKeys.length > 0) {
    throw new ToolExecutionError(
      `${name} received unsupported argument(s): ${extraKeys.join(", ")}`,
      "INVALID_ARGUMENTS"
    );
  }
}

function requiredObjectArray(value: unknown, name: string): Array<Record<string, unknown>> {
  const parsed = parseJsonArrayString(value) ?? value;
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((item) => !isPlainRecord(item))) {
    throw new ToolExecutionError(`${name} must be a non-empty object array`, "INVALID_ARGUMENTS");
  }
  return parsed as Array<Record<string, unknown>>;
}

function validateFieldBatchChangeSummaries(input: {
  summaries: Array<{ targetCardId: string; summary: string }>;
  changedCardIds: readonly string[];
  summaryMaxChars: number;
}): Array<{ targetCardId: string; summary: string }> {
  for (const item of input.summaries) {
    validateSummaryLength(item.summary, input.summaryMaxChars);
  }
  const summaryIds = input.summaries.map((item) => item.targetCardId).sort();
  const changedIds = [...input.changedCardIds].sort();
  if (!sameStringArray(summaryIds, changedIds)) {
    throw new ToolExecutionError(
      "cardChangeSummaries must cover exactly the cards actually changed by the current batch",
      "INVALID_ARGUMENTS",
      undefined,
      true
    );
  }
  return input.summaries;
}

function requiredNonEmptyString(value: unknown, name: string, trim = true): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ToolExecutionError(`${name} must be a non-empty string`, "INVALID_ARGUMENTS");
  }
  return trim ? value.trim() : value;
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function validateSummaryLength(summary: string, maxChars: number): void {
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0 || countUnicodeCodePoints(summary) > maxChars) {
    throw new ToolExecutionError(
      `summary must not exceed ${maxChars} Unicode characters`,
      "INVALID_ARGUMENTS",
      undefined,
      true
    );
  }
}

function asModelInputToolError(error: unknown): ToolExecutionError {
  if (error instanceof ToolExecutionError) {
    return new ToolExecutionError(error.message, error.code, error.output, true);
  }
  throw error;
}

function assertNoInternalReportMetadata(content: string): void {
  const forbidden = [
    /\bruns[\\/]+job-[^\s`]*/iu,
    /\bassets[\\/]+books[\\/]/iu,
    /[A-Za-z]:[\\/]/u,
    /\bcandidate-\d{4,}\b/iu,
    /\bbatch-\d{4,}\b/iu,
    /\b(?:flowVersion|matchedCardIds|expectedReportHash)\b/u
  ];
  if (forbidden.some((pattern) => pattern.test(content))) {
    throw new ToolExecutionError("report content must not contain internal runtime metadata", "INVALID_ARGUMENTS");
  }
}

function normalizeReportRelativePath(value: string): string {
  const normalized = value.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
  if (
    normalized === "" ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(normalized)
  ) {
    throw new ToolExecutionError("reportRelativePath is unsafe", "UNSAFE_PATH");
  }
  return normalized;
}

function mapReportCardChangeErrorCode(code: string): ToolExecutionError["code"] {
  switch (code) {
    case "CARD_NOT_FOUND":
      return "CARD_NOT_FOUND";
    case "FIELD_NOT_FOUND":
      return "FIELD_NOT_FOUND";
    case "INVALID_FIELD_CONTENT":
      return "INVALID_FIELD_CONTENT";
    case "INVALID_CARD_CONTENT":
    case "INVALID_CARD_TITLE":
      return "INVALID_CARD_CONTENT";
    default:
      return "INVALID_ARGUMENTS";
  }
}

async function withReportCardWriteLock<T>(reportPath: string, operation: () => Promise<T>): Promise<T> {
  const previous = reportCardWriteLocks.get(reportPath) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const queueTail = previous.catch(() => undefined).then(() => current);
  reportCardWriteLocks.set(reportPath, queueTail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    releaseCurrent();
    if (reportCardWriteLocks.get(reportPath) === queueTail) {
      reportCardWriteLocks.delete(reportPath);
    }
  }
}

async function atomicWriteReportCardContent(reportPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(reportPath), { recursive: true });
  const temporaryPath = path.join(
    path.dirname(reportPath),
    `.${path.basename(reportPath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  );
  try {
    await writeFile(temporaryPath, content, { encoding: "utf8", flag: "wx" });
    await fs.promises.rename(temporaryPath, reportPath);
  } catch (error) {
    await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function executeUpsertReportSection(rawArguments: unknown, context: ToolExecutionContext): Promise<string> {
  const args = parseObjectArgument(rawArguments);
  if (args === undefined) {
    throw new ToolExecutionError("Tool arguments must be an object", "INVALID_ARGUMENTS");
  }
  assertAllowedUpsertReportSectionArguments(args);

  if (typeof args.outputFileName !== "string") {
    throw new ToolExecutionError("outputFileName must be a string", "INVALID_ARGUMENTS");
  }
  const updates = normalizeReportFieldUpdates(args.updates);

  const outputFileName = validateFlatReportFileName(args.outputFileName);
  if (context.allowedReportFileNames !== undefined && !context.allowedReportFileNames.includes(outputFileName)) {
    throw new ToolExecutionError("Path is outside allowed root", "UNSAFE_PATH");
  }

  assertReportsRootInsideProject(context);
  fs.mkdirSync(context.reportsRoot, { recursive: true });
  const reportPath = path.join(context.reportsRoot, outputFileName);
  assertReportPathInsideReportsRoot(context.reportsRoot, reportPath);
  await assertExistingReportFileIsSafe(reportPath);

  const currentContent = await readReportFileIfExists(reportPath);
  const result = applyReportFieldUpdates({ outputFileName, content: currentContent, updates });
  if (!result.ok) {
    throw new ToolExecutionError(result.message, result.code);
  }

  if (result.changed) {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, result.content, "utf8");
  }
  return JSON.stringify({
    outputFileName: result.outputFileName,
    changed: result.changed,
    operations: result.operations,
    message: result.message
  });
}

function assertAllowedUpsertReportSectionArguments(args: Record<string, unknown>): void {
  if (
    Object.prototype.hasOwnProperty.call(args, "old_string") ||
    Object.prototype.hasOwnProperty.call(args, "sectionId") ||
    Object.prototype.hasOwnProperty.call(args, "writeMode")
  ) {
    throw new ToolExecutionError(
      "字段级更新不接受 old_string/sectionId/writeMode，请提供 outputFileName 和 updates，并在每个 update 中提供 cardName/fieldName/content。",
      "INVALID_ARGUMENTS"
    );
  }

  const allowedKeys = new Set(["outputFileName", "updates"]);
  const extraKeys = Object.keys(args).filter((key) => !allowedKeys.has(key));
  if (extraKeys.length > 0) {
    throw new ToolExecutionError(`upsert_report_section received unsupported argument(s): ${extraKeys.join(", ")}`, "INVALID_ARGUMENTS");
  }
}

async function readReportFileIfExists(reportPath: string): Promise<string> {
  try {
    return await readFile(reportPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

async function assertExistingReportFileIsSafe(reportPath: string): Promise<void> {
  try {
    const stat = await fs.promises.lstat(reportPath);
    if (!stat.isFile()) {
      throw new ToolExecutionError("Path is outside allowed root", "UNSAFE_PATH");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
}

async function executeReadReportExcerpt(rawArguments: unknown, context: ToolExecutionContext): Promise<string> {
  const args = parseObjectArgument(rawArguments);
  if (args === undefined) {
    throw new ToolExecutionError("Tool arguments must be an object", "INVALID_ARGUMENTS");
  }
  assertAllowedReadReportExcerptArguments(args);

  if (typeof args.outputFileName !== "string") {
    throw new ToolExecutionError("outputFileName must be a string", "INVALID_ARGUMENTS");
  }
  const outputFileName = validateFlatReportFileName(args.outputFileName);
  const queries = normalizeReportFieldQueries(args.queries);

  if (context.allowedReportFileNames !== undefined && !context.allowedReportFileNames.includes(outputFileName)) {
    throw new ToolExecutionError("Path is outside allowed root", "UNSAFE_PATH");
  }

  const maxChars = normalizeMaxChars(args.maxChars);
  assertReportsRootInsideProject(context);
  const reportPath = path.join(context.reportsRoot, outputFileName);
  assertReportPathInsideReportsRoot(context.reportsRoot, reportPath);
  if (fs.existsSync(reportPath)) {
    assertInsideRoot(fs.realpathSync.native(context.reportsRoot), fs.realpathSync.native(reportPath));
  }

  return JSON.stringify(
    readReportFieldBlocks({
      outputFileName,
      content: await readReportFileIfExists(reportPath),
      queries,
      maxChars
    })
  );
}

function assertAllowedReadReportExcerptArguments(args: Record<string, unknown>): void {
  const allowedKeys = new Set(["outputFileName", "queries", "maxChars"]);
  const extraKeys = Object.keys(args).filter((key) => !allowedKeys.has(key));
  if (extraKeys.length > 0) {
    throw new ToolExecutionError(`read_report_excerpt received unsupported argument(s): ${extraKeys.join(", ")}`, "INVALID_ARGUMENTS");
  }
}

function normalizeReportFieldQueries(value: unknown): ReportFieldQuery[] {
  const queries = parseJsonArrayString(value) ?? value;
  if (!Array.isArray(queries) || queries.length === 0) {
    throw new ToolExecutionError("queries must be a non-empty array", "INVALID_ARGUMENTS");
  }

  return queries.map((item) => {
    const record = isPlainRecord(item) ? item : undefined;
    if (record === undefined || typeof record.cardName !== "string" || !Array.isArray(record.fields)) {
      throw new ToolExecutionError("queries items must include cardName and fields", "INVALID_ARGUMENTS");
    }

    const fields = record.fields.map((field) => (typeof field === "string" ? field.trim() : ""));
    if (record.cardName.trim() === "" || fields.length === 0 || fields.some((field) => field === "")) {
      throw new ToolExecutionError("queries cardName and fields must be non-empty", "INVALID_ARGUMENTS");
    }

    return { cardName: record.cardName.trim(), fields };
  });
}

function normalizeReportFieldUpdates(value: unknown): ReportFieldWriteUpdate[] {
  const updates = parseJsonArrayString(value) ?? value;
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new ToolExecutionError("updates must be a non-empty array", "INVALID_ARGUMENTS");
  }

  return updates.map((item) => {
    const record = isPlainRecord(item) ? item : undefined;
    if (record === undefined || typeof record.cardName !== "string" || typeof record.content !== "string") {
      throw new ToolExecutionError("updates items must include cardName and content", "INVALID_ARGUMENTS");
    }

    const operation = normalizeReportFieldOperation(record.operation);
    if (operation === undefined) {
      throw new ToolExecutionError("updates operation must be add_card, add_field, or replace_field", "INVALID_ARGUMENTS");
    }

    const cardName = record.cardName.trim();
    if (cardName === "" || record.content.trim() === "") {
      throw new ToolExecutionError("updates cardName and content must be non-empty", "INVALID_ARGUMENTS");
    }

    if (operation === "add_card") {
      if (record.fieldName !== undefined && (typeof record.fieldName !== "string" || record.fieldName.trim() === "")) {
        throw new ToolExecutionError("updates fieldName must be non-empty when provided", "INVALID_ARGUMENTS");
      }
      return { operation, cardName, content: record.content };
    }

    if (typeof record.fieldName !== "string") {
      throw new ToolExecutionError("updates items must include fieldName for add_field and replace_field", "INVALID_ARGUMENTS");
    }
    const fieldName = record.fieldName.trim();
    if (fieldName === "") {
      throw new ToolExecutionError("updates fieldName must be non-empty", "INVALID_ARGUMENTS");
    }

    return { operation, cardName, fieldName, content: record.content };
  });
}

function normalizeReportFieldOperation(value: unknown): "add_card" | "add_field" | "replace_field" | undefined {
  if (value === undefined) {
    return "replace_field";
  }
  if (value === "add_card" || value === "add_field" || value === "replace_field") {
    return value;
  }
  return undefined;
}

function normalizeMaxChars(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ToolExecutionError("maxChars must be a number", "INVALID_ARGUMENTS");
  }
  return Math.floor(value);
}

function createReasonixWorkspace(context: ToolExecutionContext): Workspace {
  const readPaths = new PathResolver();
  const reportsRootToken = toProjectRelativeReportsRootPath(context);
  readPaths.registerReadRoot(reportsRootToken, context.reportsRoot);
  readPaths.registerReadRoot("reports", context.reportsRoot);

  for (const alias of context.readAliasRoots ?? []) {
    readPaths.registerReadRoot(alias.token, alias.root);
  }

  return new Workspace({
    dir: context.projectRoot,
    writeRoots: [context.reportsRoot],
    readPaths,
    bashTimeoutSeconds: context.bashTimeoutSeconds,
    shell: context.shell
  });
}

function createReasonixTool(name: BuiltinToolName, workspace: Workspace) {
  switch (name) {
    case "read_file":
      return createReadFileTool(workspace);
    case "write_file":
      return createWriteFileTool(workspace);
    case "edit_file":
      return createEditFileTool(workspace);
    case "multi_edit":
      return createMultiEditTool(workspace);
    case "grep":
      return createGrepTool(workspace);
    case "glob":
      return createGlobTool(workspace);
    case "ls":
      return createLsTool(workspace);
    case "bash":
      return createBashTool(workspace);
    case "bash_output":
      return createBashOutputTool(workspace);
    case "wait":
      return createWaitTool(workspace);
    case "kill_shell":
      return createKillShellTool(workspace);
    default:
      throw new ToolExecutionError(`Unknown tool: ${name}`, "UNKNOWN_TOOL");
  }
}

function normalizeReasonixArguments(name: string, rawArguments: unknown, context: ToolExecutionContext): unknown {
  if (!isWriteTool(name)) {
    return rawArguments;
  }

  const args = parseObjectArgument(rawArguments);
  if (args === undefined || typeof args.path !== "string") {
    return rawArguments;
  }

  const normalizedArgs = normalizeReasonixWriteArguments(name, args);

  return {
    ...normalizedArgs,
    path: toProjectRelativeReportPath(context, args.path)
  };
}

function normalizeReasonixWriteArguments(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === "write_file") {
    return {
      ...args,
      content: normalizeStringArgument(args.content)
    };
  }

  if (name === "edit_file") {
    return {
      ...args,
      old_string: normalizeStringArgument(args.old_string),
      new_string: normalizeStringArgument(args.new_string)
    };
  }

  if (name === "multi_edit") {
    return {
      ...args,
      edits: normalizeMultiEditArguments(parseJsonArrayString(args.edits) ?? args.edits)
    };
  }

  return args;
}

function normalizeMultiEditArguments(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return value;
  }

  return value.map((item) => {
    if (!isPlainRecord(item)) {
      return item;
    }
    return {
      ...item,
      old_string: normalizeStringArgument(item.old_string),
      new_string: normalizeStringArgument(item.new_string)
    };
  });
}

function normalizeStringArgument(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  return decodeResidualStringEscapes(value);
}

function executeMarkNoUpdate(rawArguments: unknown, context: ToolExecutionContext): string {
  const args = parseObjectArgument(rawArguments);
  if (args === undefined) {
    throw new ToolExecutionError("Tool arguments must be an object", "INVALID_ARGUMENTS");
  }

  if (typeof args.path !== "string") {
    throw new ToolExecutionError("path must be a string", "INVALID_ARGUMENTS");
  }
  if (typeof args.reason !== "string") {
    throw new ToolExecutionError("reason must be a string", "INVALID_ARGUMENTS");
  }

  const reportFileName = toReportFileName(context, args.path);
  return `marked no update for ${reportFileName}: ${args.reason}`;
}

function parseObjectArgument(rawArguments: unknown): Record<string, unknown> | undefined {
  if (typeof rawArguments === "string") {
    try {
      const parsed = JSON.parse(rawArguments) as unknown;
      return isPlainRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  return isPlainRecord(rawArguments) ? rawArguments : undefined;
}

function parseJsonArrayString(value: unknown): unknown[] | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function validateReadBudget(name: string, rawArguments: unknown, context: ToolExecutionContext, workspace: Workspace): void {
  if (name !== "read_file") {
    return;
  }

  const args = parseObjectArgument(rawArguments);
  if (args === undefined || typeof args.path !== "string") {
    return;
  }

  const maxReadBytes = context.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const resolved = resolveReadablePath(workspace.dir, args.path, workspace.readPaths);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved.path);
  } catch {
    return;
  }

  if (stat.isFile() && stat.size > maxReadBytes) {
    throw new ToolExecutionError("File is larger than maxReadBytes", "INVALID_ARGUMENTS");
  }
}

function toProjectRelativeReportsRootPath(context: ToolExecutionContext): string {
  assertReportsRootInsideProject(context);
  return path.relative(fs.realpathSync.native(context.projectRoot), fs.realpathSync.native(context.reportsRoot)).replace(/\\/g, "/");
}

function toProjectRelativeReportPath(context: ToolExecutionContext, inputPath: string): string {
  const reportFileName = toReportFileName(context, inputPath);
  return `${toProjectRelativeReportsRootPath(context)}/${reportFileName}`;
}

function toReportFileName(context: ToolExecutionContext, inputPath: string): string {
  const comparablePath = inputPath.replace(/\\/g, "/").replace(/^(?:\.\/)+/u, "");
  const reportsRootPath = toProjectRelativeReportsRootPath(context);
  const reportsRootPrefix = `${reportsRootPath}/`;
  const reportFileName =
    comparablePath.startsWith(reportsRootPrefix)
      ? comparablePath.slice(reportsRootPrefix.length)
      : comparablePath.startsWith("reports/")
        ? comparablePath.slice("reports/".length)
        : comparablePath;

  return validateFlatReportFileName(reportFileName);
}

function validateFlatReportFileName(reportFileName: string): string {
  const normalized = reportFileName.normalize("NFC");
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.includes("\0") ||
    /[\\/]/u.test(normalized) ||
    /^[A-Za-z]:/u.test(normalized) ||
    path.win32.isAbsolute(normalized) ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new ToolExecutionError("Path is outside allowed root", "UNSAFE_PATH");
  }

  return normalized;
}

function assertReportPathInsideReportsRoot(reportsRoot: string, reportPath: string): void {
  assertInsideRoot(path.resolve(reportsRoot), path.resolve(reportPath));
}

function assertReportsRootInsideProject(context: ToolExecutionContext): void {
  const projectRootRealPath = fs.realpathSync.native(context.projectRoot);
  const reportsRootRealPath = resolveExistingOrFutureRealPath(context.reportsRoot);
  assertInsideRoot(projectRootRealPath, reportsRootRealPath);
}

function resolveExistingOrFutureRealPath(targetPath: string): string {
  const absoluteTargetPath = path.resolve(targetPath);
  if (fs.existsSync(absoluteTargetPath)) {
    return fs.realpathSync.native(absoluteTargetPath);
  }

  let existingAncestor = absoluteTargetPath;
  const missingSegments: string[] = [];
  while (!fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) {
      return absoluteTargetPath;
    }
    missingSegments.unshift(path.basename(existingAncestor));
    existingAncestor = parent;
  }

  return path.join(fs.realpathSync.native(existingAncestor), ...missingSegments);
}

function assertInsideRoot(rootRealPath: string, targetPath: string): void {
  const relativePath = path.relative(rootRealPath, targetPath);
  const escapesRoot = relativePath !== "" && (path.isAbsolute(relativePath) || relativePath.split(path.sep).includes(".."));
  if (escapesRoot) {
    throw new ToolExecutionError("Path is outside allowed root", "UNSAFE_PATH");
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toToolError(error: unknown, fallbackCode: ToolExecutionError["code"]): ToolExecutionError {
  if (error instanceof ToolExecutionError) {
    return error;
  }

  const message = error instanceof Error ? error.message : String(error);
  const output = error instanceof Error && "output" in error && typeof error.output === "string" ? error.output : undefined;
  if (/^Unknown tool: /u.test(message)) {
    return new ToolExecutionError(message, "UNKNOWN_TOOL", output);
  }
  if (isUnsafePathMessage(message)) {
    return new ToolExecutionError(message, "UNSAFE_PATH", output);
  }
  if (isNotFoundMessage(message)) {
    return new ToolExecutionError("Path does not exist", "NOT_FOUND", output);
  }
  if (isInvalidArgumentMessage(message)) {
    return new ToolExecutionError(message, "INVALID_ARGUMENTS", output);
  }

  return new ToolExecutionError(message, fallbackCode, output);
}

function isUnsafePathMessage(message: string): boolean {
  return /outside (?:the )?(?:writable roots|allowed root)|outside writable roots|path is outside/iu.test(message);
}

function isNotFoundMessage(message: string): boolean {
  return /\bENOENT\b|no such file or directory|file does not exist/iu.test(message);
}

function isInvalidArgumentMessage(message: string): boolean {
  return (
    message.startsWith("invalid args:") ||
    message === "path is required" ||
    message === "old_string is required" ||
    message === "edits must not be empty" ||
    message.includes(" is a directory, not a file") ||
    /^old_string (?:not found|is not unique)\b/u.test(message) ||
    /^edit \d+: old_string (?:not found|is not unique|required)\b/u.test(message) ||
    /^invalid pattern:/u.test(message)
  );
}
