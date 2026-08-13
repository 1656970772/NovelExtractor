import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export type ReportCardRetrievalMode = "full_index" | "shadow" | "hybrid";
export type ReportCardRetrievalEffectiveSource = "full_index" | "retrieved_pool";
export type ReportCardRetrievalFallbackReason =
  | "retrieval_unavailable"
  | "retrieval_engine_error"
  | "empty_pool"
  | "low_evidence"
  | "invalid_candidate_pool"
  | "candidate_pool_over_budget"
  | "retained_candidates_over_budget";

export interface ReportCardRetrievalChannelTrace {
  channel: string;
  cardIds: string[];
  ranks: number[];
}

export interface CardRetrievalTrace {
  version: 1;
  traceId: string;
  candidateId: string;
  reportIdentity: string;
  requestedMode: ReportCardRetrievalMode;
  effectiveSource: ReportCardRetrievalEffectiveSource;
  policyHash: string;
  queryHash: string;
  poolHash: string;
  excludedCardIds: string[];
  channelResults: ReportCardRetrievalChannelTrace[];
  /** Card IDs actually exposed to the match-model interaction. */
  effectiveInputCardIds: string[];
  /** IDs selected by retrieval itself, independent from any full-index fallback. */
  selectedCardIds: string[];
  /** Stable BM25/name/mention pool protected from auxiliary displacement. */
  baselineSelectedCardIds?: string[];
  /** Relationship/semantic candidates appended after the protected baseline. */
  expansionSelectedCardIds?: string[];
  retainedReasons: Record<string, string[]>;
  fullIndexCount: number;
  selectedCount: number;
  fullIndexChars: number;
  selectedChars: number;
  fallbackReason?: ReportCardRetrievalFallbackReason;
  weakLabelStatus?: "pending" | "accepted" | "rejected";
  weakLabelCardIds?: string[];
  weakLabelRejectedCardIds?: string[];
  weakLabelMissedCardIds?: string[];
  createdAt: string;
}

export type CreateCardRetrievalTraceInput = Omit<CardRetrievalTrace, "version" | "traceId">;

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

export function createCardRetrievalTrace(input: CreateCardRetrievalTraceInput): CardRetrievalTrace {
  const stableInput: CreateCardRetrievalTraceInput = {
    ...structuredClone(input),
    excludedCardIds: uniqueSorted(input.excludedCardIds),
    channelResults: [...input.channelResults]
      .map((result) => ({
        channel: result.channel,
        cardIds: [...result.cardIds],
        ranks: [...result.ranks]
      }))
      .sort((left, right) => left.channel.localeCompare(right.channel)),
    effectiveInputCardIds: [...input.effectiveInputCardIds],
    selectedCardIds: [...input.selectedCardIds],
    baselineSelectedCardIds: input.baselineSelectedCardIds
      ? [...input.baselineSelectedCardIds]
      : undefined,
    expansionSelectedCardIds: input.expansionSelectedCardIds
      ? [...input.expansionSelectedCardIds]
      : undefined,
    retainedReasons: Object.fromEntries(
      Object.entries(input.retainedReasons)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([cardId, reasons]) => [cardId, uniqueSorted(reasons)])
    ),
    weakLabelMissedCardIds: input.weakLabelMissedCardIds
      ? uniqueSorted(input.weakLabelMissedCardIds)
      : undefined,
    weakLabelCardIds: input.weakLabelCardIds
      ? uniqueSorted(input.weakLabelCardIds)
      : undefined,
    weakLabelRejectedCardIds: input.weakLabelRejectedCardIds
      ? uniqueSorted(input.weakLabelRejectedCardIds)
      : undefined
  };
  return {
    version: 1,
    traceId: `retrieval-${hashJson(stableInput).slice(0, 24)}`,
    ...stableInput
  };
}

function resolveSafePath(projectRoot: string, relativePath: string): string {
  const normalized = relativePath.replace(/\\/gu, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error("retrieval trace path must be a safe project-relative path");
  }
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(root, ...normalized.split("/"));
  const relative = path.relative(root, resolved);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("retrieval trace path resolves outside the project root");
  }
  return resolved;
}

const traceLocks = new Map<string, Promise<void>>();

/** Writes only the bounded trace protocol: no candidate/report body and no provider credentials. */
export async function saveCardRetrievalTrace(input: {
  projectRoot: string;
  traceRelativePath: string;
  trace: CardRetrievalTrace;
}): Promise<void> {
  const filePath = resolveSafePath(input.projectRoot, input.traceRelativePath);
  const previous = traceLocks.get(filePath) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(async () => {
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    let wroteTemp = false;
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(tempPath, `${JSON.stringify(input.trace, null, 2)}\n`, "utf8");
      wroteTemp = true;
      await fs.rename(tempPath, filePath);
    } catch (error) {
      if (wroteTemp) {
        await fs.unlink(tempPath).catch(() => undefined);
      }
      throw error;
    }
  });
  traceLocks.set(filePath, current);
  try {
    await current;
  } finally {
    if (traceLocks.get(filePath) === current) {
      traceLocks.delete(filePath);
    }
  }
}

/**
 * Reads a trace only for crash recovery of non-authoritative diagnostics.
 * Invalid or partial content is rejected so it can never be rewritten as a
 * trusted observation.
 */
export async function loadCardRetrievalTrace(input: {
  projectRoot: string;
  traceRelativePath: string;
}): Promise<CardRetrievalTrace | undefined> {
  const filePath = resolveSafePath(input.projectRoot, input.traceRelativePath);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<CardRetrievalTrace>;
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    parsed.version !== 1 ||
    typeof parsed.traceId !== "string" ||
    typeof parsed.candidateId !== "string" ||
    typeof parsed.reportIdentity !== "string" ||
    !Array.isArray(parsed.effectiveInputCardIds) ||
    !Array.isArray(parsed.selectedCardIds) ||
    !Array.isArray(parsed.excludedCardIds) ||
    !Array.isArray(parsed.channelResults) ||
    parsed.channelResults.some(
      (channel) =>
        typeof channel?.channel !== "string" ||
        !Array.isArray(channel.cardIds) ||
        !Array.isArray(channel.ranks)
    ) ||
    parsed.weakLabelStatus !== "pending"
  ) {
    throw new Error("retrieval trace is not a valid pending recovery record");
  }
  return parsed as CardRetrievalTrace;
}

export function withWeakLabelObservation(
  trace: CardRetrievalTrace,
  matchedCardIds: readonly string[]
): CardRetrievalTrace {
  const selected = new Set(trace.selectedCardIds);
  const { version: _version, traceId: _traceId, ...base } = trace;
  return createCardRetrievalTrace({
    ...base,
    weakLabelStatus: "accepted",
    weakLabelCardIds: uniqueSorted(matchedCardIds),
    weakLabelRejectedCardIds: undefined,
    weakLabelMissedCardIds: trace.fallbackReason
      ? undefined
      : uniqueSorted(matchedCardIds.filter((cardId) => !selected.has(cardId)))
  });
}

export function withPendingWeakLabelObservation(trace: CardRetrievalTrace): CardRetrievalTrace {
  const { version: _version, traceId: _traceId, ...base } = trace;
  return createCardRetrievalTrace({
    ...base,
    weakLabelStatus: "pending",
    weakLabelCardIds: undefined,
    weakLabelRejectedCardIds: undefined,
    weakLabelMissedCardIds: undefined
  });
}

export function withRejectedWeakLabelObservation(
  trace: CardRetrievalTrace,
  rejectedCardIds: readonly string[]
): CardRetrievalTrace {
  const { version: _version, traceId: _traceId, ...base } = trace;
  return createCardRetrievalTrace({
    ...base,
    weakLabelStatus: "rejected",
    weakLabelCardIds: undefined,
    weakLabelRejectedCardIds: uniqueSorted(rejectedCardIds),
    weakLabelMissedCardIds: undefined
  });
}
