import fs from "node:fs/promises";
import path from "node:path";
import { getDefaultConfig } from "@novel-extractor/config";
import {
  normalizeStagedCardFile,
  repairStagedCardFileReportSuffixes,
  STAGED_CARD_FILE_VERSION,
  STAGED_CARD_FLOW_VERSION as EXTRACTION_STAGED_CARD_FLOW_VERSION,
  type StagedCardCandidate,
  type StagedCardEvidence,
  type StagedCardFile
} from "@novel-extractor/extraction";
import {
  toStagedCardIntermediateRelativePath,
  toStagedCardStateRelativePath
} from "./templateBatchArtifacts";

export const STAGED_CARD_ARTIFACT_VERSION = STAGED_CARD_FILE_VERSION;
export const STAGED_CARD_FLOW_VERSION = EXTRACTION_STAGED_CARD_FLOW_VERSION;
const DEFAULT_STAGED_CARD_SUMMARY_MAX_CHARS =
  getDefaultConfig().stagedCardFlowDefaults.summaryMaxChars;

export type StagedCardArtifactErrorCode =
  | "STAGED_CARD_ARTIFACT_CORRUPTED"
  | "STAGED_CARD_ARTIFACT_PATH_UNSAFE"
  | "STAGED_CARD_ARTIFACT_IMMUTABLE"
  | "STAGED_CARD_STATE_TRANSITION_INVALID";

export class StagedCardArtifactError extends Error {
  readonly code: StagedCardArtifactErrorCode;

  constructor(code: StagedCardArtifactErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StagedCardArtifactError";
    this.code = code;
  }
}

export type { StagedCardCandidate, StagedCardEvidence };

/** The immutable Stage 1 protocol comes from the extraction package. */
export type StagedCardArtifact = StagedCardFile;

export interface StagedCardArtifactKey {
  jobId: string;
  windowId: string;
  templateId: string;
  /** Never used as a path segment; retained for callers that carry the report target with the key. */
  outputFileName?: string;
}

export interface StagedCardArtifactPaths {
  cardsPath: string;
  statePath: string;
  cardsRelativePath: string;
  stateRelativePath: string;
}

export type StagedCardCandidateStatus =
  | "pending_scope_review"
  | "scope_accepted"
  | "rejected_out_of_scope"
  | "scope_uncertain"
  | "pending_match"
  | "matched_new"
  | "writing_candidate_card"
  | "written_new"
  | "matched_existing"
  | "merge_pending"
  | "merging_whole_card"
  | "batching_fields"
  | "merging_field_batch"
  | "finalizing_index"
  | "related_cards_processed"
  | "merged"
  | "skipped_sensitive"
  | "failed";

export type StagedCardMergeMode = "whole_card" | "field_batch";

export type StagedCardScopeReviewResult =
  | "accepted"
  | "rejected_out_of_scope"
  | "uncertain";

/**
 * Durable identity and outcome of the independent template-scope review.
 * Hashes bind a resumable decision to the exact inputs that were reviewed.
 */
export interface StagedCardScopeReviewRecord {
  result: StagedCardScopeReviewResult;
  reason: string;
  reviewedAt: string;
  templateHash: string;
  candidateHash: string;
  evidenceHash: string;
  suggestedTemplateId?: string;
}

export type StagedCardScopeReviewInput = Omit<
  StagedCardScopeReviewRecord,
  "result" | "reviewedAt"
> & {
  reviewedAt?: string;
};

export interface StagedCardFieldManifestEntry {
  fieldId: string;
  fieldName: string;
  source: "existing" | "incoming_only";
  charCount: number;
  fieldHash: string;
  matchedCardIds?: string[];
}

export interface StagedCardFieldBatchPlan {
  batchId: string;
  ordinal: number;
  allowedFieldIds: string[];
}

export interface StagedCardFieldBatchProgress extends StagedCardFieldBatchPlan {
  inputFieldHashes: Record<string, string>;
  status: "pending" | "completed";
  changedFieldIds?: string[];
  cardChangeSummaries?: StagedCardCardChangeSummary[];
  resultingReportHash?: string;
}

export interface StagedCardCardChangeSummary {
  targetCardId: string;
  summary: string;
}

export interface StagedCardProcessingFailure {
  code: string;
  message: string;
  occurredAt: string;
  details?: Record<string, unknown>;
}

export interface StagedCardCandidateProcessingState {
  candidateId: string;
  ordinal: number;
  status: StagedCardCandidateStatus;
  scopeReview?: StagedCardScopeReviewRecord;
  lastSuccessfulStage?: Exclude<StagedCardCandidateStatus, "failed" | "skipped_sensitive">;
  resumeStatus?: Exclude<StagedCardCandidateStatus, "failed" | "skipped_sensitive">;
  matchedCardIds?: string[];
  /** Independent from matching: true means the candidate itself must also become a formal card. */
  createCandidateCard?: boolean;
  /** Wrong targets rejected by merge review; later match rounds must not see them again. */
  rejectedCardIds?: string[];
  matchRejectionCount?: number;
  /**
   * Number of bounded compatibility recoveries applied to an old rejection-limit
   * checkpoint.  Persisting this prevents an outer job retry from reopening the
   * same deterministic semantic failure forever.
   */
  matchRejectionLimitRecoveryCount?: number;
  /** Match-input identity, persisted so an active candidate cannot silently switch retrieval policy. */
  retrievalPolicyHash?: string;
  matchIndexSource?: "full_index" | "retrieved_pool";
  createdCandidateCardId?: string;
  mergeMode?: StagedCardMergeMode;
  fieldManifest?: StagedCardFieldManifestEntry[];
  fieldBatchPlan?: StagedCardFieldBatchPlan[];
  fieldBatches?: StagedCardFieldBatchProgress[];
  resultingReportHash?: string;
  failure?: StagedCardProcessingFailure;
}

export interface StagedCardProcessingState {
  version: 1;
  flowVersion: "staged-card-v1";
  jobId: string;
  bookId: string;
  windowId: string;
  templateId: string;
  outputFileName: string;
  createdAt: string;
  updatedAt: string;
  candidates: StagedCardCandidateProcessingState[];
}

/**
 * A write-ahead record saved before a report-card merge tool atomically
 * replaces the formal report. `newReportHash` is the durable proof used to
 * recognize a completed replacement after an abrupt process stop.
 */
export interface StagedCardMergeReceipt {
  version: 1;
  jobId: string;
  windowId: string;
  templateId: string;
  candidateId: string;
  mergeMode: StagedCardMergeMode;
  batchId?: string;
  expectedReportHash: string;
  newReportHash: string;
  changed: boolean;
  changedCardIds: string[];
  changedFieldIds: string[];
  summaries: StagedCardCardChangeSummary[];
  createdAt: string;
}

export interface StagedCardCandidateTransition {
  status: StagedCardCandidateStatus;
  scopeReview?: StagedCardScopeReviewInput;
  matchedCardIds?: string[];
  createCandidateCard?: boolean;
  retrievalPolicyHash?: string;
  matchIndexSource?: "full_index" | "retrieved_pool";
  createdCandidateCardId?: string;
  mergeMode?: StagedCardMergeMode;
  fieldManifest?: StagedCardFieldManifestEntry[];
  fieldBatchPlan?: StagedCardFieldBatchPlan[];
  batchId?: string;
  changedFieldIds?: string[];
  cardChangeSummaries?: StagedCardCardChangeSummary[];
  resultingReportHash?: string;
  failure?: Omit<StagedCardProcessingFailure, "occurredAt"> & { occurredAt?: string };
  updatedAt?: string;
}

interface StagedCardArtifactFileSystem {
  mkdir(directoryPath: string): Promise<void>;
  readFile(filePath: string): Promise<string>;
  writeFile(filePath: string, content: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
}

export interface CreateStagedCardArtifactStoreOptions {
  projectRoot: string;
  intermediateDirectoryName?: string;
  summaryMaxChars?: number;
  fileSystem?: Partial<StagedCardArtifactFileSystem>;
}

export interface StagedCardArtifactStore {
  getPaths(key: StagedCardArtifactKey): StagedCardArtifactPaths;
  loadIntermediate(key: StagedCardArtifactKey): Promise<StagedCardArtifact | undefined>;
  saveIntermediate(artifact: StagedCardArtifact): Promise<void>;
  loadState(key: StagedCardArtifactKey): Promise<StagedCardProcessingState | undefined>;
  saveState(state: StagedCardProcessingState): Promise<void>;
  loadMergeReceipt(key: StagedCardArtifactKey): Promise<StagedCardMergeReceipt | undefined>;
  saveMergeReceipt(receipt: StagedCardMergeReceipt): Promise<void>;
  deleteMergeReceipt(key: StagedCardArtifactKey): Promise<void>;
}

const saveLocksByPath = new Map<string, Promise<unknown>>();

const defaultFileSystem: StagedCardArtifactFileSystem = {
  async mkdir(directoryPath) {
    await fs.mkdir(directoryPath, { recursive: true });
  },
  readFile: (filePath) => fs.readFile(filePath, "utf8"),
  async writeFile(filePath, content) {
    await fs.writeFile(filePath, content, "utf8");
  },
  rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
  unlink: (filePath) => fs.unlink(filePath)
};

const validStatuses = new Set<StagedCardCandidateStatus>([
  "pending_scope_review",
  "scope_accepted",
  "rejected_out_of_scope",
  "scope_uncertain",
  "pending_match",
  "matched_new",
  "writing_candidate_card",
  "written_new",
  "matched_existing",
  "merge_pending",
  "merging_whole_card",
  "batching_fields",
  "merging_field_batch",
  "finalizing_index",
  "related_cards_processed",
  "merged",
  "skipped_sensitive",
  "failed"
]);

const allowedTransitions: Readonly<Record<StagedCardCandidateStatus, readonly StagedCardCandidateStatus[]>> = {
  pending_scope_review: [
    "scope_accepted",
    "rejected_out_of_scope",
    "scope_uncertain",
    "skipped_sensitive",
    "failed"
  ],
  scope_accepted: ["pending_match"],
  rejected_out_of_scope: [],
  scope_uncertain: [],
  pending_match: ["matched_new", "matched_existing", "skipped_sensitive", "failed"],
  matched_new: ["writing_candidate_card", "skipped_sensitive", "failed"],
  writing_candidate_card: ["written_new", "failed"],
  written_new: ["failed"],
  matched_existing: ["merge_pending", "skipped_sensitive", "failed"],
  merge_pending: ["merging_whole_card", "batching_fields", "skipped_sensitive", "failed"],
  merging_whole_card: ["related_cards_processed", "skipped_sensitive", "failed"],
  batching_fields: ["merging_field_batch", "skipped_sensitive", "failed"],
  merging_field_batch: ["merging_field_batch", "finalizing_index", "skipped_sensitive", "failed"],
  finalizing_index: ["related_cards_processed", "skipped_sensitive", "failed"],
  related_cards_processed: ["writing_candidate_card", "merged", "failed"],
  merged: ["failed"],
  skipped_sensitive: [],
  failed: []
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function assertScopeReviewRecord(
  value: unknown,
  errorCode: "STAGED_CARD_ARTIFACT_CORRUPTED" | "STAGED_CARD_STATE_TRANSITION_INVALID"
): asserts value is StagedCardScopeReviewRecord {
  if (
    !isPlainRecord(value) ||
    (value.result !== "accepted" &&
      value.result !== "rejected_out_of_scope" &&
      value.result !== "uncertain") ||
    !isNonEmptyString(value.reason) ||
    !isNonEmptyString(value.reviewedAt) ||
    !isNonEmptyString(value.templateHash) ||
    !isNonEmptyString(value.candidateHash) ||
    !isNonEmptyString(value.evidenceHash) ||
    (value.suggestedTemplateId !== undefined && !isNonEmptyString(value.suggestedTemplateId))
  ) {
    throw new StagedCardArtifactError(errorCode, "staged card scope review is invalid");
  }
}

function expectedScopeReviewResult(
  status: StagedCardCandidateStatus
): StagedCardScopeReviewResult | undefined {
  if (status === "scope_accepted") {
    return "accepted";
  }
  if (status === "rejected_out_of_scope") {
    return "rejected_out_of_scope";
  }
  if (status === "scope_uncertain") {
    return "uncertain";
  }
  return undefined;
}

function asArtifactError(error: unknown, fallbackMessage: string): StagedCardArtifactError {
  if (error instanceof StagedCardArtifactError) {
    return error;
  }
  return new StagedCardArtifactError("STAGED_CARD_ARTIFACT_CORRUPTED", fallbackMessage, {
    cause: error
  });
}

function normalizeArtifact(
  value: unknown,
  summaryMaxChars = DEFAULT_STAGED_CARD_SUMMARY_MAX_CHARS
): StagedCardArtifact {
  try {
    return normalizeStagedCardFile(value, { summaryMaxChars });
  } catch (error) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_ARTIFACT_CORRUPTED",
      "staged card artifact does not satisfy the extraction protocol",
      { cause: error }
    );
  }
}

function assertState(value: unknown): asserts value is StagedCardProcessingState {
  if (!isPlainRecord(value) || value.version !== STAGED_CARD_ARTIFACT_VERSION) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_ARTIFACT_CORRUPTED",
      "staged card state has an invalid version"
    );
  }
  if (
    value.flowVersion !== STAGED_CARD_FLOW_VERSION ||
    !isNonEmptyString(value.jobId) ||
    !isNonEmptyString(value.bookId) ||
    !isNonEmptyString(value.windowId) ||
    !isNonEmptyString(value.templateId) ||
    !isNonEmptyString(value.outputFileName) ||
    !isNonEmptyString(value.createdAt) ||
    !isNonEmptyString(value.updatedAt) ||
    !Array.isArray(value.candidates)
  ) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_ARTIFACT_CORRUPTED",
      "staged card state is missing required fields"
    );
  }

  const candidateIds = new Set<string>();
  const ordinals = new Set<number>();
  for (const candidate of value.candidates) {
    if (
      !isPlainRecord(candidate) ||
      !isNonEmptyString(candidate.candidateId) ||
      typeof candidate.ordinal !== "number" ||
      !Number.isSafeInteger(candidate.ordinal) ||
      !validStatuses.has(candidate.status as StagedCardCandidateStatus) ||
      candidateIds.has(candidate.candidateId) ||
      ordinals.has(candidate.ordinal)
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "staged card state contains an invalid candidate"
      );
    }
    if (candidate.createCandidateCard !== undefined && typeof candidate.createCandidateCard !== "boolean") {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "staged card state contains an invalid createCandidateCard flag"
      );
    }
    if (candidate.scopeReview !== undefined) {
      assertScopeReviewRecord(candidate.scopeReview, "STAGED_CARD_ARTIFACT_CORRUPTED");
    }
    const expectedReviewResult = expectedScopeReviewResult(
      candidate.status as StagedCardCandidateStatus
    );
    if (
      (expectedReviewResult !== undefined && candidate.scopeReview?.result !== expectedReviewResult) ||
      (candidate.status === "pending_scope_review" && candidate.scopeReview !== undefined)
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "staged card scope status does not match its saved review"
      );
    }
    if (
      candidate.scopeReview !== undefined &&
      candidate.scopeReview.result !== "accepted" &&
      candidate.status !== "rejected_out_of_scope" &&
      candidate.status !== "scope_uncertain" &&
      candidate.status !== "failed" &&
      candidate.status !== "skipped_sensitive"
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "a candidate cannot proceed to matching without an accepted scope review"
      );
    }
    if (candidate.rejectedCardIds !== undefined) {
      if (!Array.isArray(candidate.rejectedCardIds)) {
        throw new StagedCardArtifactError(
          "STAGED_CARD_ARTIFACT_CORRUPTED",
          "staged card state contains invalid rejected card IDs"
        );
      }
      assertDistinctNonEmptyStrings(candidate.rejectedCardIds, "rejected card IDs must be unique");
    }
    if (
      candidate.matchRejectionCount !== undefined &&
      (typeof candidate.matchRejectionCount !== "number" ||
        !Number.isSafeInteger(candidate.matchRejectionCount) ||
        candidate.matchRejectionCount < 0)
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "staged card state contains an invalid match rejection count"
      );
    }
    if (
      candidate.matchRejectionLimitRecoveryCount !== undefined &&
      (typeof candidate.matchRejectionLimitRecoveryCount !== "number" ||
        !Number.isSafeInteger(candidate.matchRejectionLimitRecoveryCount) ||
        candidate.matchRejectionLimitRecoveryCount < 0)
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "staged card state contains an invalid match rejection-limit recovery count"
      );
    }
    if (candidate.createdCandidateCardId !== undefined && !isNonEmptyString(candidate.createdCandidateCardId)) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "staged card state contains an invalid created candidate card ID"
      );
    }
    if (
      (candidate.retrievalPolicyHash === undefined) !== (candidate.matchIndexSource === undefined) ||
      (candidate.retrievalPolicyHash !== undefined && !isNonEmptyString(candidate.retrievalPolicyHash)) ||
      (candidate.matchIndexSource !== undefined &&
        candidate.matchIndexSource !== "full_index" &&
        candidate.matchIndexSource !== "retrieved_pool")
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "staged card state contains an invalid retrieval match identity"
      );
    }
    candidateIds.add(candidate.candidateId);
    ordinals.add(candidate.ordinal);
  }
}

function assertMergeReceipt(value: unknown): asserts value is StagedCardMergeReceipt {
  if (
    !isPlainRecord(value) ||
    value.version !== STAGED_CARD_ARTIFACT_VERSION ||
    !isNonEmptyString(value.jobId) ||
    !isNonEmptyString(value.windowId) ||
    !isNonEmptyString(value.templateId) ||
    !isNonEmptyString(value.candidateId) ||
    (value.mergeMode !== "whole_card" && value.mergeMode !== "field_batch") ||
    (value.batchId !== undefined && !isNonEmptyString(value.batchId)) ||
    !isNonEmptyString(value.expectedReportHash) ||
    !isNonEmptyString(value.newReportHash) ||
    typeof value.changed !== "boolean" ||
    !Array.isArray(value.changedCardIds) ||
    !Array.isArray(value.changedFieldIds) ||
    !Array.isArray(value.summaries) ||
    !isNonEmptyString(value.createdAt)
  ) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_ARTIFACT_CORRUPTED",
      "staged-card merge receipt is malformed"
    );
  }
  assertDistinctNonEmptyStrings(value.changedCardIds, "merge receipt card IDs must be unique");
  assertDistinctNonEmptyStrings(value.changedFieldIds, "merge receipt field IDs must be unique");
  normalizeCardChangeSummaries(value.summaries, value.changedCardIds, false);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertDistinctNonEmptyStrings(values: readonly string[], message: string): void {
  if (!values.every(isNonEmptyString) || new Set(values).size !== values.length) {
    throw new StagedCardArtifactError("STAGED_CARD_STATE_TRANSITION_INVALID", message);
  }
}

function assertMatchingSet(
  candidate: StagedCardCandidateProcessingState,
  submittedMatchingSet: readonly string[] | undefined
): void {
  if (submittedMatchingSet === undefined || candidate.matchedCardIds === undefined) {
    return;
  }
  if (!arraysEqual(candidate.matchedCardIds, submittedMatchingSet)) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "the saved matching set cannot be changed"
    );
  }
}

function assertTransition(
  current: StagedCardCandidateStatus,
  next: StagedCardCandidateStatus
): void {
  if (!allowedTransitions[current].includes(next)) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      `invalid staged-card state transition: ${current} -> ${next}`
    );
  }
}

function requireMergeMode(value: StagedCardMergeMode | undefined): StagedCardMergeMode {
  if (value !== "whole_card" && value !== "field_batch") {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "a merge mode is required before merging a matched candidate"
    );
  }
  return value;
}

function normalizeFieldManifest(
  fields: StagedCardFieldManifestEntry[] | undefined
): StagedCardFieldManifestEntry[] {
  if (!fields || fields.length === 0) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "a non-empty field manifest is required for field batching"
    );
  }
  const ids = new Set<string>();
  for (const field of fields) {
    if (
      !isNonEmptyString(field.fieldId) ||
      !isNonEmptyString(field.fieldName) ||
      (field.source !== "existing" && field.source !== "incoming_only") ||
      !Number.isSafeInteger(field.charCount) ||
      field.charCount < 0 ||
      !isNonEmptyString(field.fieldHash) ||
      ids.has(field.fieldId)
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "the field manifest is invalid"
      );
    }
    ids.add(field.fieldId);
  }
  return clone(fields);
}

function normalizeFieldBatchPlan(
  fieldManifest: readonly StagedCardFieldManifestEntry[],
  batches: StagedCardFieldBatchPlan[] | undefined
): StagedCardFieldBatchPlan[] {
  if (!batches || batches.length === 0) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "a non-empty field batch plan is required for field batching"
    );
  }
  const manifestIds = new Set(fieldManifest.map((field) => field.fieldId));
  const batchIds = new Set<string>();
  const plannedFieldIds = new Set<string>();
  for (const [index, batch] of batches.entries()) {
    if (
      !isNonEmptyString(batch.batchId) ||
      batch.ordinal !== index ||
      batchIds.has(batch.batchId) ||
      batch.allowedFieldIds.length === 0
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "the field batch plan is invalid"
      );
    }
    assertDistinctNonEmptyStrings(batch.allowedFieldIds, "field IDs in a batch must be unique");
    for (const fieldId of batch.allowedFieldIds) {
      if (!manifestIds.has(fieldId) || plannedFieldIds.has(fieldId)) {
        throw new StagedCardArtifactError(
          "STAGED_CARD_STATE_TRANSITION_INVALID",
          "the field batch plan must cover each manifest field exactly once"
        );
      }
      plannedFieldIds.add(fieldId);
    }
    batchIds.add(batch.batchId);
  }
  if (plannedFieldIds.size !== manifestIds.size) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "the field batch plan must cover each manifest field exactly once"
    );
  }
  return clone(batches);
}

function normalizeCardChangeSummaries(
  values: StagedCardCardChangeSummary[] | undefined,
  matchedCardIds: readonly string[],
  requiresSummary: boolean
): StagedCardCardChangeSummary[] | undefined {
  if (!values || values.length === 0) {
    if (requiresSummary) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "each changed field batch requires card change summaries"
      );
    }
    return undefined;
  }
  const targetCardIds = new Set<string>();
  for (const value of values) {
    if (
      !isNonEmptyString(value.targetCardId) ||
      !isNonEmptyString(value.summary) ||
      !matchedCardIds.includes(value.targetCardId) ||
      targetCardIds.has(value.targetCardId)
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "card change summaries must be unique and target saved matched cards"
      );
    }
    targetCardIds.add(value.targetCardId);
  }
  return clone(values);
}

function toFieldBatches(
  fieldManifest: readonly StagedCardFieldManifestEntry[],
  fieldBatchPlan: readonly StagedCardFieldBatchPlan[]
): StagedCardFieldBatchProgress[] {
  const hashByFieldId = new Map(fieldManifest.map((field) => [field.fieldId, field.fieldHash]));
  return fieldBatchPlan.map((batch) => ({
    ...clone(batch),
    inputFieldHashes: Object.fromEntries(
      batch.allowedFieldIds.map((fieldId) => [fieldId, hashByFieldId.get(fieldId)!])
    ),
    status: "pending"
  }));
}

function resolveProjectPath(projectRoot: string, relativePath: string): string {
  const root = path.resolve(projectRoot);
  const absolutePath = path.resolve(root, ...relativePath.split("/"));
  const relative = path.relative(root, absolutePath);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_ARTIFACT_PATH_UNSAFE",
      "staged-card artifact path resolves outside the project root"
    );
  }
  return absolutePath;
}

async function runWithPathLock<T>(filePath: string, action: () => Promise<T>): Promise<T> {
  const previous = saveLocksByPath.get(filePath) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(action);
  saveLocksByPath.set(filePath, current);
  try {
    return await current;
  } finally {
    if (saveLocksByPath.get(filePath) === current) {
      saveLocksByPath.delete(filePath);
    }
  }
}

async function writeJsonAtomicallyUnlocked(
  filePath: string,
  value: unknown,
  fileSystem: StagedCardArtifactFileSystem
): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  let tempWriteAttempted = false;
  try {
    await fileSystem.mkdir(path.dirname(filePath));
    tempWriteAttempted = true;
    await fileSystem.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`);
    await fileSystem.rename(tempPath, filePath);
  } catch (error) {
    if (tempWriteAttempted) {
      try {
        await fileSystem.unlink(tempPath);
      } catch {
        // A failed best-effort cleanup must not conceal the original failed write.
      }
    }
    throw error;
  }
}

async function writeJsonAtomically(
  filePath: string,
  value: unknown,
  fileSystem: StagedCardArtifactFileSystem
): Promise<void> {
  await runWithPathLock(filePath, () => writeJsonAtomicallyUnlocked(filePath, value, fileSystem));
}

async function readJson(
  filePath: string,
  fileSystem: StagedCardArtifactFileSystem
): Promise<unknown | undefined> {
  let raw: string;
  try {
    raw = await fileSystem.readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw asArtifactError(error, "failed to read staged-card artifact");
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_ARTIFACT_CORRUPTED",
      "staged-card artifact contains invalid JSON",
      { cause: error }
    );
  }
}

export interface CreateInitialStagedCardProcessingStateOptions {
  initialCandidateStatus?: "pending_match" | "pending_scope_review";
}

export function createInitialStagedCardProcessingState(
  artifact: StagedCardArtifact,
  nowOrOptions: string | CreateInitialStagedCardProcessingStateOptions = new Date().toISOString(),
  options: CreateInitialStagedCardProcessingStateOptions = {}
): StagedCardProcessingState {
  const normalizedArtifact = normalizeArtifact(artifact);
  const now = typeof nowOrOptions === "string" ? nowOrOptions : new Date().toISOString();
  const initialCandidateStatus =
    (typeof nowOrOptions === "string" ? options : nowOrOptions).initialCandidateStatus ??
    "pending_match";
  return {
    version: STAGED_CARD_ARTIFACT_VERSION,
    flowVersion: STAGED_CARD_FLOW_VERSION,
    jobId: normalizedArtifact.jobId,
    bookId: normalizedArtifact.bookId,
    windowId: normalizedArtifact.windowId,
    templateId: normalizedArtifact.templateId,
    outputFileName: normalizedArtifact.outputFileName,
    createdAt: now,
    updatedAt: now,
    candidates: normalizedArtifact.cards
      .slice()
      .sort((left, right) => left.ordinal - right.ordinal)
      .map((card) => ({
        candidateId: card.candidateId,
        ordinal: card.ordinal,
        status: initialCandidateStatus
      }))
  };
}

export function transitionStagedCardCandidate(
  state: StagedCardProcessingState,
  candidateId: string,
  transition: StagedCardCandidateTransition
): StagedCardProcessingState {
  assertState(state);
  const next = clone(state);
  const candidate = next.candidates.find((item) => item.candidateId === candidateId);
  if (!candidate) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      `candidate ${candidateId} does not exist in the staged-card state`
    );
  }

  assertMatchingSet(candidate, transition.matchedCardIds);
  assertTransition(candidate.status, transition.status);

  const scopeReviewResult = expectedScopeReviewResult(transition.status);
  if (scopeReviewResult !== undefined) {
    if (transition.scopeReview === undefined) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        `${transition.status} requires a persisted scope review`
      );
    }
    const scopeReview: StagedCardScopeReviewRecord = {
      ...clone(transition.scopeReview),
      result: scopeReviewResult,
      reviewedAt:
        transition.scopeReview.reviewedAt ?? transition.updatedAt ?? new Date().toISOString()
    };
    assertScopeReviewRecord(scopeReview, "STAGED_CARD_STATE_TRANSITION_INVALID");
    candidate.scopeReview = scopeReview;
  } else if (transition.scopeReview !== undefined) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "scope review input is only valid for a scope decision transition"
    );
  }

  if (transition.status === "matched_new") {
    if (transition.matchedCardIds && transition.matchedCardIds.length > 0) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "a new candidate must not have matched card IDs"
      );
    }
    candidate.matchedCardIds = [];
    candidate.createCandidateCard = transition.createCandidateCard ?? true;
    if ((transition.retrievalPolicyHash === undefined) !== (transition.matchIndexSource === undefined)) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "a matched candidate retrieval identity must include both policy hash and index source"
      );
    }
    candidate.retrievalPolicyHash = transition.retrievalPolicyHash;
    candidate.matchIndexSource = transition.matchIndexSource;
    if (!candidate.createCandidateCard) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "a new candidate must be created as a formal card"
      );
    }
  }

  if (transition.status === "matched_existing") {
    if (!transition.matchedCardIds || transition.matchedCardIds.length === 0) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "an existing match requires at least one card ID"
      );
    }
    assertDistinctNonEmptyStrings(
      transition.matchedCardIds,
      "matched card IDs must be non-empty and unique"
    );
    if (transition.createCandidateCard === true) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "an existing-identity match cannot also create the candidate as a separate card"
      );
    }
    candidate.matchedCardIds = [...transition.matchedCardIds];
    candidate.createCandidateCard = false;
    if ((transition.retrievalPolicyHash === undefined) !== (transition.matchIndexSource === undefined)) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "a matched candidate retrieval identity must include both policy hash and index source"
      );
    }
    candidate.retrievalPolicyHash = transition.retrievalPolicyHash;
    candidate.matchIndexSource = transition.matchIndexSource;
  }

  if (transition.status === "writing_candidate_card") {
    if (candidate.createCandidateCard !== true || !isNonEmptyString(transition.createdCandidateCardId)) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "writing a candidate card requires a saved creation decision and card ID"
      );
    }
    candidate.createdCandidateCardId = transition.createdCandidateCardId;
  }

  if (transition.status === "merge_pending") {
    if (!candidate.matchedCardIds?.length) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "only a saved existing match can enter merge pending"
      );
    }
    candidate.mergeMode = requireMergeMode(transition.mergeMode);
  }

  if (transition.status === "merging_whole_card") {
    if (candidate.mergeMode !== "whole_card") {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "whole-card merging requires the saved whole_card merge mode"
      );
    }
  }

  if (transition.status === "batching_fields") {
    if (candidate.mergeMode !== "field_batch") {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "field batching requires the saved field_batch merge mode"
      );
    }
    const fieldManifest = normalizeFieldManifest(transition.fieldManifest);
    const fieldBatchPlan = normalizeFieldBatchPlan(fieldManifest, transition.fieldBatchPlan);
    candidate.fieldManifest = fieldManifest;
    candidate.fieldBatchPlan = fieldBatchPlan;
    candidate.fieldBatches = toFieldBatches(fieldManifest, fieldBatchPlan);
  }

  if (transition.status === "merging_field_batch") {
    if (!transition.batchId || !candidate.fieldBatches) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "a saved pending field batch is required before field merging"
      );
    }
    const batch = candidate.fieldBatches.find((item) => item.batchId === transition.batchId);
    const firstPendingBatch = candidate.fieldBatches
      .filter((item) => item.status === "pending")
      .sort((left, right) => left.ordinal - right.ordinal)[0];
    if (!batch || batch.status !== "pending" || firstPendingBatch?.batchId !== batch.batchId) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "field batches can only be completed once and in the saved plan"
      );
    }
    if (!isNonEmptyString(transition.resultingReportHash)) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "a completed field batch requires the resulting report hash"
      );
    }
    const changedFieldIds = transition.changedFieldIds ?? [];
    assertDistinctNonEmptyStrings(changedFieldIds, "changed field IDs must be unique");
    if (!changedFieldIds.every((fieldId) => batch.allowedFieldIds.includes(fieldId))) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "a field batch cannot record changes outside its allowed field IDs"
      );
    }
    batch.status = "completed";
    batch.changedFieldIds = [...changedFieldIds];
    batch.cardChangeSummaries = normalizeCardChangeSummaries(
      transition.cardChangeSummaries,
      candidate.matchedCardIds ?? [],
      changedFieldIds.length > 0
    );
    batch.resultingReportHash = transition.resultingReportHash;
    candidate.resultingReportHash = transition.resultingReportHash;
  }

  if (transition.status === "finalizing_index") {
    if (!candidate.fieldBatches || candidate.fieldBatches.some((batch) => batch.status !== "completed")) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        "all saved field batches must complete before finalizing the index"
      );
    }
  }

  if (transition.status === "failed" || transition.status === "skipped_sensitive") {
    if (!transition.failure?.code || !transition.failure.message) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_STATE_TRANSITION_INVALID",
        `${transition.status} candidate requires a typed failure`
      );
    }
    if (transition.status === "failed") {
      if (candidate.status === "failed" || candidate.status === "skipped_sensitive") {
        throw new StagedCardArtifactError(
          "STAGED_CARD_STATE_TRANSITION_INVALID",
          "a failed candidate cannot overwrite its saved resume point"
        );
      }
      candidate.resumeStatus = candidate.status;
    } else {
      candidate.resumeStatus = undefined;
    }
    candidate.failure = {
      code: transition.failure.code,
      message: transition.failure.message,
      occurredAt: transition.failure.occurredAt ?? transition.updatedAt ?? new Date().toISOString(),
      ...(transition.failure.details === undefined
        ? {}
        : { details: clone(transition.failure.details) })
    };
  } else {
    candidate.lastSuccessfulStage = transition.status;
    candidate.failure = undefined;
    candidate.resumeStatus = undefined;
    if (isNonEmptyString(transition.resultingReportHash)) {
      candidate.resultingReportHash = transition.resultingReportHash;
    }
  }

  candidate.status = transition.status;
  next.updatedAt = transition.updatedAt ?? new Date().toISOString();
  return next;
}

/**
 * Atomically records a merge-stage identity rejection and returns the candidate
 * to matching. This deliberately bypasses the ordinary frozen matching-set
 * transition because it is the only protocol operation allowed to replace it.
 */
export function rejectStagedCardMatch(
  state: StagedCardProcessingState,
  candidateId: string,
  rejectedCardIds: readonly string[],
  updatedAt = new Date().toISOString()
): StagedCardProcessingState {
  assertState(state);
  const next = clone(state);
  const candidate = next.candidates.find((item) => item.candidateId === candidateId);
  if (!candidate) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      `candidate ${candidateId} does not exist in the staged-card state`
    );
  }
  if (
    candidate.status !== "merging_whole_card" &&
    candidate.status !== "batching_fields" &&
    candidate.status !== "merging_field_batch"
  ) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      `candidate ${candidateId} cannot reject a match from ${candidate.status}`
    );
  }
  assertDistinctNonEmptyStrings(rejectedCardIds, "rejected card IDs must be non-empty and unique");
  if (rejectedCardIds.length === 0) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "at least one rejected card ID is required"
    );
  }
  const matched = new Set(candidate.matchedCardIds ?? []);
  if (!rejectedCardIds.every((cardId) => matched.has(cardId))) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "rejected card IDs must be a subset of the saved matching set"
    );
  }
  if (candidate.fieldBatches?.some((batch) => (batch.changedFieldIds?.length ?? 0) > 0)) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "a match cannot be rejected after a field batch changed the formal report"
    );
  }

  candidate.rejectedCardIds = [...new Set([...(candidate.rejectedCardIds ?? []), ...rejectedCardIds])];
  candidate.matchRejectionCount = (candidate.matchRejectionCount ?? 0) + 1;
  candidate.status = "pending_match";
  delete candidate.lastSuccessfulStage;
  delete candidate.resumeStatus;
  delete candidate.matchedCardIds;
  delete candidate.createCandidateCard;
  delete candidate.createdCandidateCardId;
  delete candidate.retrievalPolicyHash;
  delete candidate.matchIndexSource;
  delete candidate.mergeMode;
  delete candidate.fieldManifest;
  delete candidate.fieldBatchPlan;
  delete candidate.fieldBatches;
  delete candidate.resultingReportHash;
  delete candidate.failure;
  next.updatedAt = updatedAt;
  return next;
}

export function resumeFailedStagedCardCandidate(
  state: StagedCardProcessingState,
  candidateId: string,
  updatedAt = new Date().toISOString()
): StagedCardProcessingState {
  assertState(state);
  const next = clone(state);
  const candidate = next.candidates.find((item) => item.candidateId === candidateId);
  if (!candidate || candidate.status !== "failed" || !candidate.resumeStatus) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "only a failed candidate with a saved resume point can resume"
    );
  }
  candidate.status = candidate.resumeStatus;
  candidate.failure = undefined;
  candidate.resumeStatus = undefined;
  next.updatedAt = updatedAt;
  return next;
}

/**
 * Reopens one legacy rejection-limit checkpoint after the matching contract has
 * changed.  Only explicitly supplied identity-equivalent cards become visible
 * again; the last uncommitted matching set is instead added to the exclusions.
 * The optional persisted counter makes this a one-shot compatibility recovery.
 */
export function recoverStagedCardMatchRejectionLimit(
  state: StagedCardProcessingState,
  candidateId: string,
  retryCardIds: readonly string[],
  updatedAt = new Date().toISOString()
): StagedCardProcessingState {
  assertState(state);
  const next = clone(state);
  const candidate = next.candidates.find((item) => item.candidateId === candidateId);
  if (
    !candidate ||
    candidate.status !== "failed" ||
    candidate.failure?.code !== "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED" ||
    (candidate.resumeStatus !== "merging_whole_card" &&
      candidate.resumeStatus !== "batching_fields" &&
      candidate.resumeStatus !== "merging_field_batch")
  ) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "only a rejection-limit failure at an uncommitted merge point can be recovered"
    );
  }
  if ((candidate.matchRejectionLimitRecoveryCount ?? 0) >= 1) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "a rejection-limit checkpoint can only be recovered once"
    );
  }
  assertDistinctNonEmptyStrings(retryCardIds, "retry card IDs must be unique");
  const previousCandidates = new Set([
    ...(candidate.rejectedCardIds ?? []),
    ...(candidate.matchedCardIds ?? [])
  ]);
  if (retryCardIds.length === 0 || !retryCardIds.every((cardId) => previousCandidates.has(cardId))) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "recovery requires at least one previously considered identity-equivalent card"
    );
  }
  if (
    candidate.createdCandidateCardId !== undefined ||
    candidate.resultingReportHash !== undefined ||
    candidate.fieldBatches?.some(
      (batch) => batch.status === "completed" || (batch.changedFieldIds?.length ?? 0) > 0
    )
  ) {
    throw new StagedCardArtifactError(
      "STAGED_CARD_STATE_TRANSITION_INVALID",
      "a rejection-limit checkpoint cannot be recovered after a report write"
    );
  }

  const retry = new Set(retryCardIds);
  candidate.rejectedCardIds = [
    ...new Set([
      ...(candidate.rejectedCardIds ?? []),
      ...(candidate.matchedCardIds ?? [])
    ])
  ].filter((cardId) => !retry.has(cardId));
  candidate.matchRejectionCount = 0;
  candidate.matchRejectionLimitRecoveryCount =
    (candidate.matchRejectionLimitRecoveryCount ?? 0) + 1;
  candidate.status = "pending_match";
  delete candidate.lastSuccessfulStage;
  delete candidate.resumeStatus;
  delete candidate.matchedCardIds;
  delete candidate.createCandidateCard;
  delete candidate.createdCandidateCardId;
  delete candidate.retrievalPolicyHash;
  delete candidate.matchIndexSource;
  delete candidate.mergeMode;
  delete candidate.fieldManifest;
  delete candidate.fieldBatchPlan;
  delete candidate.fieldBatches;
  delete candidate.resultingReportHash;
  delete candidate.failure;
  next.updatedAt = updatedAt;
  return next;
}

export function getNextPendingFieldBatch(
  state: StagedCardProcessingState,
  candidateId: string
): StagedCardFieldBatchProgress | undefined {
  assertState(state);
  const candidate = state.candidates.find((item) => item.candidateId === candidateId);
  if (!candidate?.fieldBatches) {
    return undefined;
  }
  const next = candidate.fieldBatches
    .filter((batch) => batch.status === "pending")
    .sort((left, right) => left.ordinal - right.ordinal)[0];
  return next ? clone(next) : undefined;
}

export function createStagedCardArtifactStore(
  options: CreateStagedCardArtifactStoreOptions
): StagedCardArtifactStore {
  const projectRoot = path.resolve(options.projectRoot);
  const intermediateDirectoryName = options.intermediateDirectoryName ?? "intermediate";
  const summaryMaxChars = options.summaryMaxChars ?? DEFAULT_STAGED_CARD_SUMMARY_MAX_CHARS;
  const fileSystem: StagedCardArtifactFileSystem = {
    ...defaultFileSystem,
    ...options.fileSystem
  };

  function getPaths(key: StagedCardArtifactKey): StagedCardArtifactPaths {
    let cardsRelativePath: string;
    let stateRelativePath: string;
    try {
      cardsRelativePath = toStagedCardIntermediateRelativePath(
        key.jobId,
        key.windowId,
        key.templateId,
        intermediateDirectoryName
      );
      stateRelativePath = toStagedCardStateRelativePath(
        key.jobId,
        key.windowId,
        key.templateId,
        intermediateDirectoryName
      );
    } catch (error) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_PATH_UNSAFE",
        "unsafe staged-card artifact path",
        { cause: error }
      );
    }
    return {
      cardsPath: resolveProjectPath(projectRoot, cardsRelativePath),
      statePath: resolveProjectPath(projectRoot, stateRelativePath),
      cardsRelativePath,
      stateRelativePath
    };
  }

  function getMergeReceiptPath(key: StagedCardArtifactKey): string {
    const statePath = getPaths(key).statePath;
    return statePath.endsWith(".state.json")
      ? `${statePath.slice(0, -".state.json".length)}.merge-receipt.json`
      : `${statePath}.merge-receipt.json`;
  }

  async function loadIntermediate(key: StagedCardArtifactKey): Promise<StagedCardArtifact | undefined> {
    const paths = getPaths(key);
    return runWithPathLock(paths.cardsPath, async () => {
      const raw = await readJson(paths.cardsPath, fileSystem);
      if (raw === undefined) {
        return undefined;
      }
      let artifact: StagedCardArtifact;
      let repairedLegacySuffix = false;
      try {
        artifact = normalizeArtifact(raw, summaryMaxChars);
      } catch (validationError) {
        let repair: ReturnType<typeof repairStagedCardFileReportSuffixes>;
        try {
          repair = repairStagedCardFileReportSuffixes(raw, { summaryMaxChars });
        } catch {
          throw validationError;
        }
        if (repair === undefined) {
          throw validationError;
        }
        artifact = repair.file;
        repairedLegacySuffix = true;
      }
      if (
        artifact.jobId !== key.jobId ||
        artifact.windowId !== key.windowId ||
        artifact.templateId !== key.templateId
      ) {
        throw new StagedCardArtifactError(
          "STAGED_CARD_ARTIFACT_CORRUPTED",
          "staged-card intermediate file does not match its path identity"
        );
      }
      if (repairedLegacySuffix) {
        await writeJsonAtomicallyUnlocked(paths.cardsPath, artifact, fileSystem);
      }
      return clone(artifact);
    });
  }

  async function saveIntermediate(artifact: StagedCardArtifact): Promise<void> {
    const normalizedArtifact = normalizeArtifact(artifact, summaryMaxChars);
    const paths = getPaths(normalizedArtifact);
    await runWithPathLock(paths.cardsPath, async () => {
      const existing = await readJson(paths.cardsPath, fileSystem);
      if (existing !== undefined) {
        const normalizedExisting = normalizeArtifact(existing, summaryMaxChars);
        if (JSON.stringify(normalizedExisting) !== JSON.stringify(normalizedArtifact)) {
          throw new StagedCardArtifactError(
            "STAGED_CARD_ARTIFACT_IMMUTABLE",
            "an existing staged-card intermediate artifact cannot be overwritten"
          );
        }
        return;
      }
      await writeJsonAtomicallyUnlocked(paths.cardsPath, normalizedArtifact, fileSystem);
    });
  }

  async function loadState(key: StagedCardArtifactKey): Promise<StagedCardProcessingState | undefined> {
    const raw = await readJson(getPaths(key).statePath, fileSystem);
    if (raw === undefined) {
      return undefined;
    }
    assertState(raw);
    if (
      raw.jobId !== key.jobId ||
      raw.windowId !== key.windowId ||
      raw.templateId !== key.templateId
    ) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "staged-card state file does not match its path identity"
      );
    }
    return clone(raw);
  }

  async function saveState(state: StagedCardProcessingState): Promise<void> {
    assertState(state);
    const paths = getPaths(state);
    await writeJsonAtomically(paths.statePath, state, fileSystem);
  }

  async function loadMergeReceipt(
    key: StagedCardArtifactKey
  ): Promise<StagedCardMergeReceipt | undefined> {
    const raw = await readJson(getMergeReceiptPath(key), fileSystem);
    if (raw === undefined) {
      return undefined;
    }
    assertMergeReceipt(raw);
    if (raw.jobId !== key.jobId || raw.windowId !== key.windowId || raw.templateId !== key.templateId) {
      throw new StagedCardArtifactError(
        "STAGED_CARD_ARTIFACT_CORRUPTED",
        "staged-card merge receipt does not match its path identity"
      );
    }
    return clone(raw);
  }

  async function saveMergeReceipt(receipt: StagedCardMergeReceipt): Promise<void> {
    assertMergeReceipt(receipt);
    await writeJsonAtomically(getMergeReceiptPath(receipt), receipt, fileSystem);
  }

  async function deleteMergeReceipt(key: StagedCardArtifactKey): Promise<void> {
    const receiptPath = getMergeReceiptPath(key);
    await runWithPathLock(receiptPath, async () => {
      try {
        await fileSystem.unlink(receiptPath);
      } catch (error) {
        if (!isPlainRecord(error) || error.code !== "ENOENT") {
          throw error;
        }
      }
    });
  }

  return {
    getPaths,
    loadIntermediate,
    saveIntermediate,
    loadState,
    saveState,
    loadMergeReceipt,
    saveMergeReceipt,
    deleteMergeReceipt
  };
}
