import { describe, expect, it } from "vitest";
import {
  buildCandidatePool,
  CandidatePoolBudgetExceededError
} from "./candidatePool";
import { retrievalDocument } from "./testFixtures";
import type { FusedCandidate, RetainedReason } from "./types";

function fused(cardId: string, score: number): FusedCandidate {
  return {
    cardId,
    score,
    bestRank: 1,
    channelRanks: { lexical: 1 },
    channelScores: { lexical: score }
  };
}

describe("dynamic candidate pool", () => {
  const documents = ["a", "b", "c", "d", "e"].map((cardId) =>
    retrievalDocument({ cardId, cardName: `卡片${cardId}`, summary: `摘要${cardId}` })
  );
  const ranking = [
    fused("a", 1),
    fused("b", 0.9),
    fused("c", 0.8),
    fused("d", 0.7),
    fused("e", 0.1)
  ];

  it("keeps every retained name/mention candidate even beyond the ordinary maximum", () => {
    const result = buildCandidatePool(
      documents,
      ranking,
      new Map<string, RetainedReason[]>([
        ["b", ["mention"]],
        ["c", ["exact_name"]],
        ["d", ["alias"]]
      ]),
      {
        minCandidates: 1,
        maxCandidates: 2,
        maxSerializedChars: 10_000
      }
    );
    expect(result.selectedCardIds).toEqual(["b", "c", "d"]);
    expect(result.stoppedBy).toBe("max_candidates");
  });

  it("obeys exclusions, minimum count and relative score floor deterministically", () => {
    const result = buildCandidatePool(documents, ranking, new Map(), {
      minCandidates: 2,
      maxCandidates: 5,
      maxSerializedChars: 10_000,
      relativeScoreFloor: 0.75,
      excludedCardIds: ["b"]
    });
    expect(result.selectedCardIds).toEqual(["a", "c"]);
    expect(result.stoppedBy).toBe("relative_score_floor");
  });

  it("throws a typed error instead of dropping retained candidates over hard budget", () => {
    expect(() =>
      buildCandidatePool(
        documents,
        ranking,
        new Map<string, RetainedReason[]>([
          ["a", ["mention"]],
          ["b", ["mention"]]
        ]),
        {
          minCandidates: 1,
          maxCandidates: 1,
          maxSerializedChars: 1,
          measureSerializedChars: (cards) => cards.length * 10
        }
      )
    ).toThrowError(CandidatePoolBudgetExceededError);
    try {
      buildCandidatePool(
        documents,
        ranking,
        new Map<string, RetainedReason[]>([["a", ["mention"]]]),
        {
        minCandidates: 1,
        maxCandidates: 2,
        maxSerializedChars: 5,
        measureSerializedChars: (cards) => cards.length * 10
        }
      );
    } catch (error) {
      expect(error).toMatchObject({
        code: "CANDIDATE_POOL_BUDGET_EXCEEDED",
        retainedCardIds: ["a"]
      });
    }
  });

  it("throws when the configured minimum itself cannot fit the hard budget", () => {
    expect(() =>
      buildCandidatePool(documents, ranking, new Map(), {
        minCandidates: 2,
        maxCandidates: 3,
        maxSerializedChars: 15,
        measureSerializedChars: (cards) => cards.length * 10
      })
    ).toThrow(/minimum candidate pool exceeds the hard character budget/);
  });

  it("returns retained candidates even when no fused ranking exists", () => {
    const result = buildCandidatePool(
      documents,
      [],
      new Map<string, RetainedReason[]>([
        ["c", ["mention"]],
        ["a", ["exact_name"]]
      ]),
      {
        minCandidates: 0,
        maxCandidates: 1,
        maxSerializedChars: 10_000
      }
    );
    expect(result.selectedCardIds).toEqual(["a", "c"]);
    expect(result.cards.map(({ fusedScore }) => fusedScore)).toEqual([0, 0]);
  });
});
