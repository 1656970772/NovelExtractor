import type {
  CandidatePoolCard,
  CandidatePoolResult,
  CardRetrievalDocument,
  FusedCandidate,
  RetainedReasons
} from "./types";
import { compareStable } from "./normalize";

export interface CandidatePoolOptions {
  minCandidates: number;
  maxCandidates: number;
  maxSerializedChars: number;
  relativeScoreFloor?: number;
  rankGapStop?: number;
  excludedCardIds?: readonly string[];
  measureSerializedChars?: (cards: readonly CandidatePoolCard[]) => number;
}

export class CandidatePoolBudgetExceededError extends Error {
  readonly code = "CANDIDATE_POOL_BUDGET_EXCEEDED";
  readonly requiredChars: number;
  readonly maxSerializedChars: number;
  readonly retainedCardIds: string[];

  constructor(input: {
    requiredChars: number;
    maxSerializedChars: number;
    retainedCardIds: readonly string[];
    detail: string;
  }) {
    super(
      `${input.detail}: requires ${input.requiredChars} serialized characters, budget is ${input.maxSerializedChars}`
    );
    this.name = "CandidatePoolBudgetExceededError";
    this.requiredChars = input.requiredChars;
    this.maxSerializedChars = input.maxSerializedChars;
    this.retainedCardIds = [...input.retainedCardIds];
  }
}

function defaultMeasure(cards: readonly CandidatePoolCard[]): number {
  return JSON.stringify(
    cards.map(({ cardId, cardName, summary }) => ({ cardId, cardName, summary }))
  ).length;
}

function validateOptions(options: CandidatePoolOptions): void {
  if (
    !Number.isInteger(options.minCandidates) ||
    !Number.isInteger(options.maxCandidates) ||
    options.minCandidates < 0 ||
    options.maxCandidates <= 0 ||
    options.minCandidates > options.maxCandidates
  ) {
    throw new RangeError(
      "candidate pool requires 0 <= minCandidates <= maxCandidates and maxCandidates > 0"
    );
  }
  if (!Number.isInteger(options.maxSerializedChars) || options.maxSerializedChars <= 0) {
    throw new RangeError("maxSerializedChars must be a positive integer");
  }
  if (
    options.relativeScoreFloor !== undefined &&
    (options.relativeScoreFloor < 0 || options.relativeScoreFloor > 1)
  ) {
    throw new RangeError("relativeScoreFloor must be between 0 and 1");
  }
  if (
    options.rankGapStop !== undefined &&
    (options.rankGapStop < 0 || options.rankGapStop > 1)
  ) {
    throw new RangeError("rankGapStop must be between 0 and 1");
  }
}

export function buildCandidatePool(
  documents: readonly CardRetrievalDocument[],
  fusedCandidates: readonly FusedCandidate[],
  retainedReasons: RetainedReasons,
  options: CandidatePoolOptions
): CandidatePoolResult {
  validateOptions(options);
  const excluded = new Set(options.excludedCardIds ?? []);
  const documentsById = new Map(
    documents
      .filter((document) => !excluded.has(document.cardId))
      .map((document) => [document.cardId, document] as const)
  );
  const scoresById = new Map(
    fusedCandidates
      .filter((candidate) => !excluded.has(candidate.cardId))
      .map((candidate) => [candidate.cardId, candidate] as const)
  );
  const measure = options.measureSerializedChars ?? defaultMeasure;
  const toPoolCard = (cardId: string): CandidatePoolCard | undefined => {
    const document = documentsById.get(cardId);
    if (!document) {
      return undefined;
    }
    return {
      cardId,
      cardName: document.cardName,
      summary: document.summary,
      fusedScore: scoresById.get(cardId)?.score ?? 0,
      retainedReasons: [...(retainedReasons.get(cardId) ?? [])].sort(compareStable)
    };
  };
  const ranked = fusedCandidates
    .filter((candidate) => !excluded.has(candidate.cardId) && documentsById.has(candidate.cardId))
    .slice()
    .sort(
      (left, right) => right.score - left.score || compareStable(left.cardId, right.cardId)
    );
  const rankById = new Map(ranked.map((candidate, index) => [candidate.cardId, index]));
  const retainedIds = [...retainedReasons.keys()]
    .filter((cardId) => !excluded.has(cardId) && documentsById.has(cardId))
    .sort((left, right) => {
      const leftRank = rankById.get(left) ?? Number.POSITIVE_INFINITY;
      const rightRank = rankById.get(right) ?? Number.POSITIVE_INFINITY;
      return leftRank - rightRank || compareStable(left, right);
    });
  const selected = retainedIds.map(toPoolCard).filter((card): card is CandidatePoolCard => Boolean(card));
  let serializedChars = measure(selected);
  if (serializedChars > options.maxSerializedChars) {
    throw new CandidatePoolBudgetExceededError({
      requiredChars: serializedChars,
      maxSerializedChars: options.maxSerializedChars,
      retainedCardIds: retainedIds,
      detail: "retained candidates exceed the hard character budget"
    });
  }

  const selectedIds = new Set(selected.map((card) => card.cardId));
  const topScore = ranked[0]?.score ?? 0;
  let previousScore: number | undefined;
  let stoppedBy: CandidatePoolResult["stoppedBy"] = "exhausted";
  for (const candidate of ranked) {
    if (selectedIds.has(candidate.cardId)) {
      previousScore = candidate.score;
      continue;
    }
    if (selected.length >= options.maxCandidates) {
      stoppedBy = "max_candidates";
      break;
    }
    const satisfyingMinimum = selected.length < options.minCandidates;
    if (
      !satisfyingMinimum &&
      options.relativeScoreFloor !== undefined &&
      topScore > 0 &&
      candidate.score / topScore < options.relativeScoreFloor
    ) {
      stoppedBy = "relative_score_floor";
      break;
    }
    if (
      !satisfyingMinimum &&
      options.rankGapStop !== undefined &&
      previousScore !== undefined &&
      previousScore > 0 &&
      (previousScore - candidate.score) / previousScore >= options.rankGapStop
    ) {
      stoppedBy = "rank_gap";
      break;
    }
    const poolCard = toPoolCard(candidate.cardId);
    if (!poolCard) {
      continue;
    }
    const nextCards = [...selected, poolCard];
    const nextChars = measure(nextCards);
    if (nextChars > options.maxSerializedChars) {
      if (satisfyingMinimum) {
        throw new CandidatePoolBudgetExceededError({
          requiredChars: nextChars,
          maxSerializedChars: options.maxSerializedChars,
          retainedCardIds: retainedIds,
          detail: "minimum candidate pool exceeds the hard character budget"
        });
      }
      stoppedBy = "character_budget";
      break;
    }
    selected.push(poolCard);
    selectedIds.add(candidate.cardId);
    serializedChars = nextChars;
    previousScore = candidate.score;
  }

  selected.sort((left, right) => {
    const leftRank = rankById.get(left.cardId) ?? Number.POSITIVE_INFINITY;
    const rightRank = rankById.get(right.cardId) ?? Number.POSITIVE_INFINITY;
    return leftRank - rightRank || compareStable(left.cardId, right.cardId);
  });
  serializedChars = measure(selected);
  return {
    cards: selected,
    selectedCardIds: selected.map((card) => card.cardId),
    serializedChars,
    stoppedBy
  };
}
