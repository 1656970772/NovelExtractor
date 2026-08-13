import fs from "node:fs/promises";
import path from "node:path";
import type { Dirent } from "node:fs";
import {
  computeRetrievalMetrics,
  type RetrievalEvaluationSample,
  type RetrievalMetrics
} from "./metrics.ts";

export interface HistoricalWeakLabel {
  sampleId: string;
  jobId: string;
  bookId: string;
  windowId: string;
  templateId: string;
  reportIdentity: string;
  candidateId: string;
  targetCardIds: string[];
  rejectedCardIds: string[];
  unknownTargetCardIds: string[];
}

export interface HistoricalWeakLabelLoadOptions {
  projectRoot: string;
  bookId?: string;
  jobId?: string;
}

export const WEAK_LABEL_AUDIT_CONTRACT_VERSION = "weak-label-audit-v1" as const;

/**
 * An explicit, evidence-backed decision. Only this exact reject shape can
 * remove a historical weak-label target.
 */
export interface WeakLabelAuditDecision {
  decision: "reject";
  /** Globally identifies job/window/template/candidate in the evaluation set. */
  sampleId: string;
  /** Redundant display identity; must agree with the sample before applying. */
  candidateId: string;
  targetCardId: string;
  reason: string;
  evidence: string;
}

export interface WeakLabelAuditDecisionFile {
  contractVersion: typeof WEAK_LABEL_AUDIT_CONTRACT_VERSION;
  decisions: WeakLabelAuditDecision[];
}

export type WeakLabelAuditDecisionOutcome =
  | "applied"
  | "sample_not_found"
  | "candidate_mismatch"
  | "target_not_found";

export interface WeakLabelAuditReport {
  contractVersion: typeof WEAK_LABEL_AUDIT_CONTRACT_VERSION;
  decisionCount: number;
  appliedDecisionCount: number;
  unappliedDecisionCount: number;
  removedTargetReferenceCount: number;
  decisions: Array<{
    sampleId: string;
    candidateId: string;
    targetCardId: string;
    outcome: WeakLabelAuditDecisionOutcome;
  }>;
}

export interface WeakLabelAuditApplicationResult {
  loaded: HistoricalWeakLabelLoadResult;
  audit: WeakLabelAuditReport;
}

export interface HistoricalWeakLabelEvaluationOptions
  extends HistoricalWeakLabelLoadOptions {
  /** Read-only path to a separately maintained audit decision file. */
  auditDecisionFilePath?: string;
}

export interface HistoricalWeakLabelLoadResult {
  labels: HistoricalWeakLabel[];
  sourceCounts: {
    stateFiles: number;
    cardsFiles: number;
    cardIndexFiles: number;
  };
  skippedArtifactIds: string[];
}

export interface WeakLabelSummary {
  candidateCount: number;
  targetBearingCandidateCount: number;
  zeroTargetCandidateCount: number;
  singleTargetCandidateCount: number;
  multiTargetCandidateCount: number;
  targetReferenceCount: number;
  rejectedReferenceCount: number;
  unknownTargetReferenceCount: number;
  maxTargetsPerCandidate: number;
  /** Referential integrity against the current authoritative card index. */
  cardIndexIntegrity: RetrievalMetrics;
}

export interface HistoricalWeakLabelEvaluation {
  version: 1;
  filters: { bookId?: string; jobId?: string };
  sourceCounts: HistoricalWeakLabelLoadResult["sourceCounts"];
  overall: WeakLabelSummary;
  byReport: Record<string, WeakLabelSummary>;
  byTargetCount: Record<string, WeakLabelSummary>;
  samples: Array<{
    sampleId: string;
    reportIdentity: string;
    candidateId: string;
    targetCardIds: string[];
    rejectedCardIds: string[];
    unknownTargetCardIds: string[];
  }>;
  skippedArtifactIds: string[];
  /** Present only when an external audit decision file was supplied. */
  audit?: WeakLabelAuditReport;
}

export class HistoricalWeakLabelEvaluationError extends Error {
  readonly code:
    | "HISTORICAL_EVALUATION_INVALID_ARGUMENT"
    | "HISTORICAL_EVALUATION_PROJECT_NOT_FOUND"
    | "HISTORICAL_EVALUATION_INVALID_ARTIFACT";
  readonly artifactId?: string;

  constructor(
    code: HistoricalWeakLabelEvaluationError["code"],
    message: string,
    artifactId?: string
  ) {
    super(message);
    this.name = "HistoricalWeakLabelEvaluationError";
    this.code = code;
    this.artifactId = artifactId;
  }
}

interface HistoricalStateCandidate {
  candidateId: string;
  status: string;
  matchedCardIds: string[];
  rejectedCardIds: string[];
}

interface HistoricalStateFile {
  jobId: string;
  bookId: string;
  windowId: string;
  templateId: string;
  outputFileName: string;
  candidates: HistoricalStateCandidate[];
}

interface HistoricalCardsFile {
  jobId: string;
  bookId: string;
  windowId: string;
  templateId: string;
  outputFileName: string;
  candidateIds: Set<string>;
}

interface HistoricalCardIndex {
  bookId: string;
  templateId: string;
  outputFileName: string;
  reportIdentity: string;
  cardIds: Set<string>;
}

const ACCEPTED_WEAK_LABEL_STATUSES = new Set(["merged", "written_new", "skipped"]);

function compareStable(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareStable);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(record: Record<string, unknown>, key: string, artifactId: string): string {
  const value = record[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
      `historical artifact has invalid ${key}`,
      artifactId
    );
  }
  return value.trim();
}

function optionalStringArray(
  record: Record<string, unknown>,
  key: string,
  artifactId: string
): string[] {
  const value = record[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
      `historical artifact has invalid ${key}`,
      artifactId
    );
  }
  return uniqueSorted(value.map((item) => String(item).trim()));
}

function parseAuditDecisionFile(
  value: unknown,
  artifactId: string
): WeakLabelAuditDecisionFile {
  if (
    !isRecord(value) ||
    value.contractVersion !== WEAK_LABEL_AUDIT_CONTRACT_VERSION ||
    !Array.isArray(value.decisions)
  ) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
      "weak-label audit decision file has an invalid shape or contract version",
      artifactId
    );
  }
  const decisionPairs = new Set<string>();
  const decisions = value.decisions.map((rawDecision) => {
    if (!isRecord(rawDecision) || rawDecision.decision !== "reject") {
      throw new HistoricalWeakLabelEvaluationError(
        "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
        "weak-label audit decisions must explicitly declare reject",
        artifactId
      );
    }
    const decision: WeakLabelAuditDecision = {
      decision: "reject",
      sampleId: requiredString(rawDecision, "sampleId", artifactId),
      candidateId: requiredString(rawDecision, "candidateId", artifactId),
      targetCardId: requiredString(rawDecision, "targetCardId", artifactId),
      reason: requiredString(rawDecision, "reason", artifactId),
      evidence: requiredString(rawDecision, "evidence", artifactId)
    };
    const pair = JSON.stringify([decision.sampleId, decision.targetCardId]);
    if (decisionPairs.has(pair)) {
      throw new HistoricalWeakLabelEvaluationError(
        "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
        "weak-label audit decision file contains a duplicate sample-target pair",
        artifactId
      );
    }
    decisionPairs.add(pair);
    return decision;
  });
  decisions.sort(
    (left, right) =>
      compareStable(left.sampleId, right.sampleId) ||
      compareStable(left.targetCardId, right.targetCardId)
  );
  return {
    contractVersion: WEAK_LABEL_AUDIT_CONTRACT_VERSION,
    decisions
  };
}

export async function loadWeakLabelAuditDecisionFile(
  filePath: string
): Promise<WeakLabelAuditDecisionFile> {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_INVALID_ARGUMENT",
      "auditDecisionFilePath must be a non-empty path"
    );
  }
  const artifactId = "weak-label-audit-decisions";
  return parseAuditDecisionFile(await readJson(path.resolve(filePath), artifactId), artifactId);
}

function assertSafeFilter(value: string | undefined, label: string): void {
  if (
    value !== undefined &&
    (!value.trim() || value === "." || value === ".." || /[\\/]/u.test(value))
  ) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_INVALID_ARGUMENT",
      `${label} must be a single non-empty ID segment`
    );
  }
}

async function collectFiles(root: string, suffix: string): Promise<string[]> {
  const result: string[] = [];
  async function visit(directory: string): Promise<void> {
    let entries: Dirent<string>[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true, encoding: "utf8" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    entries.sort((left, right) => compareStable(left.name, right.name));
    for (const entry of entries) {
      const filePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(filePath);
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        result.push(filePath);
      }
    }
  }
  await visit(root);
  return result;
}

async function readJson(filePath: string, artifactId: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
      "historical artifact is not valid JSON",
      artifactId
    );
  }
}

function parseState(value: unknown, artifactId: string): HistoricalStateFile {
  if (!isRecord(value) || !Array.isArray(value.candidates)) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
      "historical state has an invalid shape",
      artifactId
    );
  }
  const candidateIds = new Set<string>();
  const candidates = value.candidates.map((candidateValue) => {
    if (!isRecord(candidateValue)) {
      throw new HistoricalWeakLabelEvaluationError(
        "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
        "historical state candidate has an invalid shape",
        artifactId
      );
    }
    const candidateId = requiredString(candidateValue, "candidateId", artifactId);
    if (candidateIds.has(candidateId)) {
      throw new HistoricalWeakLabelEvaluationError(
        "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
        "historical state contains duplicate candidate IDs",
        artifactId
      );
    }
    candidateIds.add(candidateId);
    return {
      candidateId,
      status: requiredString(candidateValue, "status", artifactId),
      matchedCardIds: optionalStringArray(candidateValue, "matchedCardIds", artifactId),
      rejectedCardIds: optionalStringArray(candidateValue, "rejectedCardIds", artifactId)
    };
  });
  return {
    jobId: requiredString(value, "jobId", artifactId),
    bookId: requiredString(value, "bookId", artifactId),
    windowId: requiredString(value, "windowId", artifactId),
    templateId: requiredString(value, "templateId", artifactId),
    outputFileName: requiredString(value, "outputFileName", artifactId),
    candidates
  };
}

function parseCards(value: unknown, artifactId: string): HistoricalCardsFile {
  if (!isRecord(value) || !Array.isArray(value.cards)) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
      "historical cards artifact has an invalid shape",
      artifactId
    );
  }
  return {
    jobId: requiredString(value, "jobId", artifactId),
    bookId: requiredString(value, "bookId", artifactId),
    windowId: requiredString(value, "windowId", artifactId),
    templateId: requiredString(value, "templateId", artifactId),
    outputFileName: requiredString(value, "outputFileName", artifactId),
    candidateIds: new Set(
      value.cards.map((candidate) => {
        if (!isRecord(candidate)) {
          throw new HistoricalWeakLabelEvaluationError(
            "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
            "historical cards candidate has an invalid shape",
            artifactId
          );
        }
        return requiredString(candidate, "candidateId", artifactId);
      })
    )
  };
}

function parseIndex(value: unknown, artifactId: string): HistoricalCardIndex {
  if (!isRecord(value) || !Array.isArray(value.cards)) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
      "historical card index has an invalid shape",
      artifactId
    );
  }
  return {
    bookId: requiredString(value, "bookId", artifactId),
    templateId: requiredString(value, "templateId", artifactId),
    outputFileName: requiredString(value, "outputFileName", artifactId),
    reportIdentity: requiredString(value, "reportIdentity", artifactId),
    cardIds: new Set(
      value.cards.map((card) => {
        if (!isRecord(card)) {
          throw new HistoricalWeakLabelEvaluationError(
            "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
            "historical card index card has an invalid shape",
            artifactId
          );
        }
        return requiredString(card, "cardId", artifactId);
      })
    )
  };
}

function sameArtifactIdentity(state: HistoricalStateFile, cards: HistoricalCardsFile): boolean {
  return (
    state.jobId === cards.jobId &&
    state.bookId === cards.bookId &&
    state.windowId === cards.windowId &&
    state.templateId === cards.templateId &&
    state.outputFileName === cards.outputFileName
  );
}

function indexKey(bookId: string, templateId: string, outputFileName: string): string {
  return JSON.stringify([bookId, templateId, outputFileName]);
}

export async function loadHistoricalWeakLabels(
  options: HistoricalWeakLabelLoadOptions
): Promise<HistoricalWeakLabelLoadResult> {
  assertSafeFilter(options.bookId, "bookId");
  assertSafeFilter(options.jobId, "jobId");
  const projectRoot = path.resolve(options.projectRoot);
  const stat = await fs.stat(projectRoot).catch(() => undefined);
  if (!stat?.isDirectory()) {
    throw new HistoricalWeakLabelEvaluationError(
      "HISTORICAL_EVALUATION_PROJECT_NOT_FOUND",
      "projectRoot must identify an existing project directory"
    );
  }

  const indexRoot = path.join(projectRoot, "metadata", "card-index", ...(options.bookId ? [options.bookId] : []));
  const runsRoot = path.join(projectRoot, "runs", ...(options.jobId ? [options.jobId] : []));
  const [indexPaths, statePaths] = await Promise.all([
    collectFiles(indexRoot, ".index.json"),
    collectFiles(runsRoot, ".state.json")
  ]);
  const indexes = new Map<string, HistoricalCardIndex>();
  for (const [ordinal, indexPath] of indexPaths.entries()) {
    const artifactId = `card-index-${String(ordinal + 1).padStart(4, "0")}`;
    const parsed = parseIndex(await readJson(indexPath, artifactId), artifactId);
    if (options.bookId && parsed.bookId !== options.bookId) continue;
    indexes.set(indexKey(parsed.bookId, parsed.templateId, parsed.outputFileName), parsed);
  }

  const labels: HistoricalWeakLabel[] = [];
  const skippedArtifactIds: string[] = [];
  let cardsFiles = 0;
  let acceptedStateFiles = 0;
  for (const [ordinal, statePath] of statePaths.entries()) {
    const artifactId = `state-${String(ordinal + 1).padStart(6, "0")}`;
    const state = parseState(await readJson(statePath, artifactId), artifactId);
    if ((options.jobId && state.jobId !== options.jobId) || (options.bookId && state.bookId !== options.bookId)) {
      continue;
    }
    acceptedStateFiles += 1;
    const cardsPath = statePath.slice(0, -".state.json".length) + ".cards.json";
    const cardsRaw = await fs.readFile(cardsPath, "utf8").catch(() => undefined);
    if (cardsRaw === undefined) {
      skippedArtifactIds.push(artifactId);
      continue;
    }
    cardsFiles += 1;
    let cardsValue: unknown;
    try {
      cardsValue = JSON.parse(cardsRaw) as unknown;
    } catch {
      throw new HistoricalWeakLabelEvaluationError(
        "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
        "historical cards artifact is not valid JSON",
        artifactId
      );
    }
    const cards = parseCards(cardsValue, artifactId);
    if (!sameArtifactIdentity(state, cards)) {
      throw new HistoricalWeakLabelEvaluationError(
        "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
        "historical state and cards identities do not match",
        artifactId
      );
    }
    const index = indexes.get(indexKey(state.bookId, state.templateId, state.outputFileName));
    const reportIdentity = index?.reportIdentity ?? `unresolved:${state.bookId}:${state.templateId}`;
    for (const candidate of state.candidates) {
      if (!ACCEPTED_WEAK_LABEL_STATUSES.has(candidate.status)) continue;
      if (!cards.candidateIds.has(candidate.candidateId)) {
        throw new HistoricalWeakLabelEvaluationError(
          "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
          "historical state references a candidate absent from its cards artifact",
          artifactId
        );
      }
      const rejected = new Set(candidate.rejectedCardIds);
      const targetCardIds = candidate.matchedCardIds.filter((cardId) => !rejected.has(cardId));
      const unknownTargetCardIds = index
        ? targetCardIds.filter((cardId) => !index.cardIds.has(cardId))
        : [...targetCardIds];
      labels.push({
        sampleId: `${state.jobId}/${state.windowId}/${state.templateId}/${candidate.candidateId}`,
        jobId: state.jobId,
        bookId: state.bookId,
        windowId: state.windowId,
        templateId: state.templateId,
        reportIdentity,
        candidateId: candidate.candidateId,
        targetCardIds: uniqueSorted(targetCardIds),
        rejectedCardIds: candidate.rejectedCardIds,
        unknownTargetCardIds: uniqueSorted(unknownTargetCardIds)
      });
    }
  }
  labels.sort((left, right) => compareStable(left.sampleId, right.sampleId));
  return {
    labels,
    sourceCounts: {
      stateFiles: acceptedStateFiles,
      cardsFiles,
      cardIndexFiles: indexes.size
    },
    skippedArtifactIds: uniqueSorted(skippedArtifactIds)
  };
}

/**
 * Applies audit rejections to an in-memory copy. Historical project artifacts
 * and the supplied load result are never mutated.
 */
export function applyWeakLabelAuditDecisions(
  loaded: HistoricalWeakLabelLoadResult,
  decisionFile: WeakLabelAuditDecisionFile
): WeakLabelAuditApplicationResult {
  // Keep the evidence requirement enforced at runtime for both JSON and direct
  // programmatic callers; TypeScript types alone are not a trust boundary.
  const validatedDecisionFile = parseAuditDecisionFile(
    decisionFile,
    "weak-label-audit-decisions"
  );
  const labels = loaded.labels.map((label) => ({
    ...label,
    targetCardIds: [...label.targetCardIds],
    rejectedCardIds: [...label.rejectedCardIds],
    unknownTargetCardIds: [...label.unknownTargetCardIds]
  }));
  const labelsBySampleId = new Map<string, HistoricalWeakLabel>();
  for (const label of labels) {
    if (labelsBySampleId.has(label.sampleId)) {
      throw new HistoricalWeakLabelEvaluationError(
        "HISTORICAL_EVALUATION_INVALID_ARTIFACT",
        "historical weak labels contain duplicate sample IDs"
      );
    }
    labelsBySampleId.set(label.sampleId, label);
  }
  const decisions: WeakLabelAuditReport["decisions"] = [];
  let removedTargetReferenceCount = 0;
  for (const decision of validatedDecisionFile.decisions) {
    const label = labelsBySampleId.get(decision.sampleId);
    let outcome: WeakLabelAuditDecisionOutcome;
    if (!label) {
      outcome = "sample_not_found";
    } else if (label.candidateId !== decision.candidateId) {
      outcome = "candidate_mismatch";
    } else {
      if (!label.targetCardIds.includes(decision.targetCardId)) {
        outcome = "target_not_found";
      } else {
        label.targetCardIds = label.targetCardIds.filter(
          (cardId) => cardId !== decision.targetCardId
        );
        label.unknownTargetCardIds = label.unknownTargetCardIds.filter(
          (cardId) => cardId !== decision.targetCardId
        );
        outcome = "applied";
        removedTargetReferenceCount += 1;
      }
    }
    decisions.push({
      sampleId: decision.sampleId,
      candidateId: decision.candidateId,
      targetCardId: decision.targetCardId,
      outcome
    });
  }
  decisions.sort(
    (left, right) =>
      compareStable(left.sampleId, right.sampleId) ||
      compareStable(left.targetCardId, right.targetCardId)
  );
  const appliedDecisionCount = decisions.filter(
    (decision) => decision.outcome === "applied"
  ).length;
  return {
    loaded: {
      labels,
      sourceCounts: { ...loaded.sourceCounts },
      skippedArtifactIds: [...loaded.skippedArtifactIds]
    },
    audit: {
      contractVersion: WEAK_LABEL_AUDIT_CONTRACT_VERSION,
      decisionCount: decisions.length,
      appliedDecisionCount,
      unappliedDecisionCount: decisions.length - appliedDecisionCount,
      removedTargetReferenceCount,
      decisions
    }
  };
}

function summarize(labels: readonly HistoricalWeakLabel[]): WeakLabelSummary {
  const integritySamples: RetrievalEvaluationSample[] = labels.map((label) => ({
    sampleId: label.sampleId,
    expectedCardIds: label.targetCardIds,
    retrievedCardIds: label.targetCardIds.filter(
      (cardId) => !label.unknownTargetCardIds.includes(cardId)
    )
  }));
  const targetCounts = labels.map((label) => label.targetCardIds.length);
  return {
    candidateCount: labels.length,
    targetBearingCandidateCount: targetCounts.filter((count) => count > 0).length,
    zeroTargetCandidateCount: targetCounts.filter((count) => count === 0).length,
    singleTargetCandidateCount: targetCounts.filter((count) => count === 1).length,
    multiTargetCandidateCount: targetCounts.filter((count) => count > 1).length,
    targetReferenceCount: targetCounts.reduce((total, count) => total + count, 0),
    rejectedReferenceCount: labels.reduce(
      (total, label) => total + label.rejectedCardIds.length,
      0
    ),
    unknownTargetReferenceCount: labels.reduce(
      (total, label) => total + label.unknownTargetCardIds.length,
      0
    ),
    maxTargetsPerCandidate: targetCounts.length === 0 ? 0 : Math.max(...targetCounts),
    cardIndexIntegrity: computeRetrievalMetrics(integritySamples)
  };
}

function groupSummaries(
  labels: readonly HistoricalWeakLabel[],
  key: (label: HistoricalWeakLabel) => string
): Record<string, WeakLabelSummary> {
  const grouped = new Map<string, HistoricalWeakLabel[]>();
  for (const label of labels) {
    const group = key(label);
    const values = grouped.get(group) ?? [];
    values.push(label);
    grouped.set(group, values);
  }
  return Object.fromEntries(
    [...grouped.entries()]
      .sort(([left], [right]) => compareStable(left, right))
      .map(([group, values]) => [group, summarize(values)])
  );
}

export function evaluateHistoricalWeakLabels(
  loaded: HistoricalWeakLabelLoadResult,
  filters: { bookId?: string; jobId?: string } = {},
  audit?: WeakLabelAuditReport
): HistoricalWeakLabelEvaluation {
  return {
    version: 1,
    filters: { ...filters },
    sourceCounts: { ...loaded.sourceCounts },
    overall: summarize(loaded.labels),
    byReport: groupSummaries(loaded.labels, (label) => label.reportIdentity),
    byTargetCount: groupSummaries(loaded.labels, (label) => String(label.targetCardIds.length)),
    samples: loaded.labels.map((label) => ({
      sampleId: label.sampleId,
      reportIdentity: label.reportIdentity,
      candidateId: label.candidateId,
      targetCardIds: [...label.targetCardIds],
      rejectedCardIds: [...label.rejectedCardIds],
      unknownTargetCardIds: [...label.unknownTargetCardIds]
    })),
    skippedArtifactIds: [...loaded.skippedArtifactIds],
    ...(audit
      ? {
          audit: {
            ...audit,
            decisions: audit.decisions.map((decision) => ({ ...decision }))
          }
        }
      : {})
  };
}

export async function evaluateHistoricalWeakLabelsFromProject(
  options: HistoricalWeakLabelEvaluationOptions
): Promise<HistoricalWeakLabelEvaluation> {
  const rawLoaded = await loadHistoricalWeakLabels(options);
  const application = options.auditDecisionFilePath
    ? applyWeakLabelAuditDecisions(
        rawLoaded,
        await loadWeakLabelAuditDecisionFile(options.auditDecisionFilePath)
      )
    : undefined;
  return evaluateHistoricalWeakLabels(application?.loaded ?? rawLoaded, {
    ...(options.bookId ? { bookId: options.bookId } : {}),
    ...(options.jobId ? { jobId: options.jobId } : {})
  }, application?.audit);
}
