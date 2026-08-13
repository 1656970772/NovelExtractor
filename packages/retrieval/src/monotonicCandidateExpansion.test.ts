import { describe, expect, it } from "vitest";
import { expandCandidatePoolMonotonically } from "./monotonicCandidateExpansion";
import type {
  CandidatePoolResult,
  CardRetrievalDocument,
  FusedCandidate
} from "./types";

function document(cardId: string): CardRetrievalDocument {
  return {
    cardId,
    cardHash: `hash-${cardId}`,
    cardName: cardId,
    normalizedNames: [cardId],
    summary: `summary-${cardId}`,
    lexicalText: cardId,
    embeddingText: cardId,
    relationKeys: []
  };
}

function fused(cardId: string, score: number): FusedCandidate {
  return { cardId, score, bestRank: 1, channelRanks: {}, channelScores: {} };
}

const baseline: CandidatePoolResult = {
  cards: [
    { cardId: "base-a", cardName: "base-a", summary: "summary-base-a", fusedScore: 2, retainedReasons: [] },
    { cardId: "base-b", cardName: "base-b", summary: "summary-base-b", fusedScore: 1, retainedReasons: [] }
  ],
  selectedCardIds: ["base-a", "base-b"],
  serializedChars: 1,
  stoppedBy: "max_candidates"
};

describe("monotonic candidate expansion", () => {
  it("appends auxiliary candidates without displacing or reordering the baseline", () => {
    const result = expandCandidatePoolMonotonically(
      [document("base-a"), document("base-b"), document("relation-x"), document("relation-y")],
      baseline,
      [fused("relation-y", 1), fused("relation-x", 2), fused("base-b", 99)],
      { maxAdditionalCandidates: 2, maxSerializedChars: 10_000 }
    );

    expect(result.baselineSelectedCardIds).toEqual(["base-a", "base-b"]);
    expect(result.expansionSelectedCardIds).toEqual(["relation-x", "relation-y"]);
    expect(result.selectedCardIds).toEqual(["base-a", "base-b", "relation-x", "relation-y"]);
  });

  it("honors the additional-count and total-character budgets without shrinking baseline", () => {
    const byCount = expandCandidatePoolMonotonically(
      [document("base-a"), document("base-b"), document("x"), document("y")],
      baseline,
      [fused("x", 2), fused("y", 1)],
      { maxAdditionalCandidates: 1, maxSerializedChars: 10_000 }
    );
    expect(byCount.selectedCardIds).toEqual(["base-a", "base-b", "x"]);
    expect(byCount.stoppedBy).toBe("max_additional_candidates");

    const baselineChars = JSON.stringify(
      baseline.cards.map(({ cardId, cardName, summary }) => ({ cardId, cardName, summary }))
    ).length;
    const byChars = expandCandidatePoolMonotonically(
      [document("base-a"), document("base-b"), document("x")],
      baseline,
      [fused("x", 2)],
      { maxAdditionalCandidates: 1, maxSerializedChars: baselineChars }
    );
    expect(byChars.selectedCardIds).toEqual(["base-a", "base-b"]);
    expect(byChars.stoppedBy).toBe("character_budget");
  });

  it("filters exclusions before auxiliary selection", () => {
    const result = expandCandidatePoolMonotonically(
      [document("base-a"), document("base-b"), document("x")],
      baseline,
      [fused("x", 2)],
      { maxAdditionalCandidates: 2, maxSerializedChars: 10_000, excludedCardIds: ["x"] }
    );
    expect(result.expansionSelectedCardIds).toEqual([]);
  });
});
