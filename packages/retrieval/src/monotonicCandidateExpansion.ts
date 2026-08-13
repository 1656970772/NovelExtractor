import { compareStable } from "./normalize";
import type {
  CandidatePoolCard,
  CandidatePoolResult,
  CardRetrievalDocument,
  FusedCandidate,
  MonotonicCandidateExpansionResult
} from "./types";

export interface MonotonicCandidateExpansionOptions {
  maxAdditionalCandidates: number;
  maxSerializedChars: number;
  excludedCardIds?: readonly string[];
  measureSerializedChars?: (cards: readonly CandidatePoolCard[]) => number;
}

function defaultMeasure(cards: readonly CandidatePoolCard[]): number {
  return JSON.stringify(
    cards.map(({ cardId, cardName, summary }) => ({ cardId, cardName, summary }))
  ).length;
}

function validateOptions(options: MonotonicCandidateExpansionOptions): void {
  if (!Number.isInteger(options.maxAdditionalCandidates) || options.maxAdditionalCandidates < 0) {
    throw new RangeError("maxAdditionalCandidates must be a non-negative integer");
  }
  if (!Number.isInteger(options.maxSerializedChars) || options.maxSerializedChars <= 0) {
    throw new RangeError("maxSerializedChars must be a positive integer");
  }
}

/**
 * Appends auxiliary retrieval results without ever reordering or removing the
 * baseline pool. This creates a monotonic safety boundary around experimental
 * channels such as relationship and semantic recall.
 */
export function expandCandidatePoolMonotonically(
  documents: readonly CardRetrievalDocument[],
  baseline: CandidatePoolResult,
  auxiliaryCandidates: readonly FusedCandidate[],
  options: MonotonicCandidateExpansionOptions
): MonotonicCandidateExpansionResult {
  validateOptions(options);
  const excluded = new Set(options.excludedCardIds ?? []);
  const documentsById = new Map(
    documents
      .filter((document) => !excluded.has(document.cardId))
      .map((document) => [document.cardId, document] as const)
  );
  const measure = options.measureSerializedChars ?? defaultMeasure;
  const cards = baseline.cards.map((card) => ({
    ...card,
    retainedReasons: [...card.retainedReasons]
  }));
  const baselineSelectedCardIds = cards.map((card) => card.cardId);
  const selectedIds = new Set(baselineSelectedCardIds);
  let serializedChars = measure(cards);
  if (serializedChars > options.maxSerializedChars) {
    throw new RangeError("baseline candidate pool exceeds the expansion character budget");
  }

  const uniqueAuxiliary = new Map<string, FusedCandidate>();
  for (const candidate of auxiliaryCandidates) {
    if (
      excluded.has(candidate.cardId) ||
      selectedIds.has(candidate.cardId) ||
      !documentsById.has(candidate.cardId)
    ) {
      continue;
    }
    const existing = uniqueAuxiliary.get(candidate.cardId);
    if (!existing || candidate.score > existing.score) {
      uniqueAuxiliary.set(candidate.cardId, candidate);
    }
  }
  const rankedAuxiliary = [...uniqueAuxiliary.values()].sort(
    (left, right) => right.score - left.score || compareStable(left.cardId, right.cardId)
  );

  const expansionSelectedCardIds: string[] = [];
  let stoppedBy: MonotonicCandidateExpansionResult["stoppedBy"] = "exhausted";
  for (const candidate of rankedAuxiliary) {
    if (expansionSelectedCardIds.length >= options.maxAdditionalCandidates) {
      stoppedBy = "max_additional_candidates";
      break;
    }
    const document = documentsById.get(candidate.cardId);
    if (!document) continue;
    const card: CandidatePoolCard = {
      cardId: candidate.cardId,
      cardName: document.cardName,
      summary: document.summary,
      fusedScore: candidate.score,
      retainedReasons: []
    };
    const nextCards = [...cards, card];
    const nextChars = measure(nextCards);
    if (nextChars > options.maxSerializedChars) {
      stoppedBy = "character_budget";
      break;
    }
    cards.push(card);
    selectedIds.add(card.cardId);
    expansionSelectedCardIds.push(card.cardId);
    serializedChars = nextChars;
  }

  return {
    cards,
    selectedCardIds: cards.map((card) => card.cardId),
    baselineSelectedCardIds,
    expansionSelectedCardIds,
    serializedChars,
    stoppedBy
  };
}
