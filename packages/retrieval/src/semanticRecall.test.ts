import { describe, expect, it } from "vitest";
import { reciprocalRankFusion } from "./reciprocalRankFusion";
import {
  recallSemantically,
  SemanticRecallValidationError,
  type SemanticRecallDocument
} from "./semanticRecall";

describe("semantic cosine recall", () => {
  it("ranks cosine similarity, applies exclusions and threshold, and feeds RRF", () => {
    const semantic = recallSemantically(
      [
        { cardId: "same", vector: [2, 0], normalized: false },
        { cardId: "near", vector: [1, 1], normalized: false },
        { cardId: "below", vector: [0, 1], normalized: true },
        { cardId: "excluded", vector: [1, 0], normalized: true }
      ],
      { vector: [1, 0], normalized: true, excludedCardIds: ["excluded"] },
      { limit: 3, minSimilarity: 0.5 }
    );

    expect(semantic.channel).toBe("semantic");
    expect(semantic.candidates[0]).toEqual({ cardId: "same", score: 1 });
    expect(semantic.candidates[1]?.cardId).toBe("near");
    expect(semantic.candidates[1]?.score).toBeCloseTo(Math.SQRT1_2);
    expect(
      reciprocalRankFusion([
        semantic,
        { channel: "lexical", candidates: [{ cardId: "near", score: 100 }] }
      ])[0]?.cardId
    ).toBe("near");
  });

  it("breaks cosine ties by cardId and is stable when documents are reordered", () => {
    const documents: SemanticRecallDocument[] = [
      { cardId: "b", vector: [1, 1], normalized: false },
      { cardId: "a", vector: [1, 1], normalized: false }
    ];
    const query = { vector: [1, 0], normalized: true, excludedCardIds: [] };
    const options = { limit: 2, minSimilarity: -1 };
    const first = recallSemantically(documents, query, options);
    expect(first.candidates.map(({ cardId }) => cardId)).toEqual(["a", "b"]);
    expect(recallSemantically([...documents].reverse(), query, options)).toEqual(first);
  });

  it("fails the whole call on an invalid index vector, including an excluded one", () => {
    expect(() =>
      recallSemantically(
        [
          { cardId: "valid", vector: [1, 0], normalized: true },
          { cardId: "broken", vector: [Number.NaN, 0], normalized: false }
        ],
        { vector: [1, 0], normalized: true, excludedCardIds: ["broken"] },
        { limit: 2, minSimilarity: 0 }
      )
    ).toThrowError(
      expect.objectContaining({
        name: "SemanticRecallValidationError",
        code: "NON_FINITE_COMPONENT",
        cardId: "broken",
        componentIndex: 0
      })
    );
  });

  it("computes finite cosine scores without overflowing large components", () => {
    const result = recallSemantically(
      [{ cardId: "large", vector: [1e308, 0], normalized: false }],
      { vector: [1e308, 0], normalized: false, excludedCardIds: [] },
      { limit: 1, minSimilarity: 1 }
    );
    expect(result.candidates).toEqual([{ cardId: "large", score: 1 }]);
  });

  it.each([
    {
      name: "empty query",
      documents: [],
      query: { vector: [], normalized: false, excludedCardIds: [] },
      options: { limit: 1, minSimilarity: 0 },
      code: "EMPTY_VECTOR"
    },
    {
      name: "zero query norm",
      documents: [],
      query: { vector: [0, 0], normalized: false, excludedCardIds: [] },
      options: { limit: 1, minSimilarity: 0 },
      code: "ZERO_NORM"
    },
    {
      name: "dimension mismatch",
      documents: [{ cardId: "card", vector: [1], normalized: true }],
      query: { vector: [1, 0], normalized: true, excludedCardIds: [] },
      options: { limit: 1, minSimilarity: 0 },
      code: "DIMENSION_MISMATCH"
    },
    {
      name: "false normalized marker",
      documents: [{ cardId: "card", vector: [2, 0], normalized: true }],
      query: { vector: [1, 0], normalized: true, excludedCardIds: [] },
      options: { limit: 1, minSimilarity: 0 },
      code: "NORMALIZED_NORM_MISMATCH"
    },
    {
      name: "duplicate id",
      documents: [
        { cardId: "card", vector: [1, 0], normalized: true },
        { cardId: "card", vector: [0, 1], normalized: true }
      ],
      query: { vector: [1, 0], normalized: true, excludedCardIds: [] },
      options: { limit: 1, minSimilarity: 0 },
      code: "DUPLICATE_CARD_ID"
    },
    {
      name: "invalid limit",
      documents: [],
      query: { vector: [1], normalized: true, excludedCardIds: [] },
      options: { limit: 0, minSimilarity: 0 },
      code: "INVALID_LIMIT"
    },
    {
      name: "invalid threshold",
      documents: [],
      query: { vector: [1], normalized: true, excludedCardIds: [] },
      options: { limit: 1, minSimilarity: 2 },
      code: "INVALID_MIN_SIMILARITY"
    }
  ])("returns a typed error for $name", ({ documents, query, options, code }) => {
    try {
      recallSemantically(documents, query, options);
      throw new Error("expected semantic recall to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(SemanticRecallValidationError);
      expect(error).toMatchObject({ code });
      expect(JSON.stringify(error)).not.toContain("[1,0]");
    }
  });
});
