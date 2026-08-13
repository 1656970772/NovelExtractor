import { describe, expect, it } from "vitest";
import { collectRetainedReasons, reciprocalRankFusion } from "./reciprocalRankFusion";

describe("reciprocal rank fusion", () => {
  it("deduplicates candidates across channels and uses ranks instead of raw score units", () => {
    const channels = [
      {
        channel: "exact_name",
        candidates: [
          { cardId: "b", score: 1 },
          { cardId: "a", score: 1 }
        ]
      },
      {
        channel: "lexical",
        candidates: [
          { cardId: "a", score: 9000 },
          { cardId: "c", score: 8000 }
        ]
      }
    ];
    const result = reciprocalRankFusion(channels, { rrfK: 10 });
    expect(result.map(({ cardId }) => cardId)).toEqual(["a", "b", "c"]);
    expect(result[0]?.channelRanks).toEqual({ exact_name: 2, lexical: 1 });
    expect(collectRetainedReasons(channels)).toEqual(
      new Map([
        ["a", ["exact_name"]],
        ["b", ["exact_name"]]
      ])
    );
  });

  it("only treats exact name, alias and direct mention as retained evidence", () => {
    const reasons = collectRetainedReasons([
      { channel: "lexical", candidates: [{ cardId: "lexical", score: 10 }] },
      { channel: "semantic", candidates: [{ cardId: "semantic", score: 1 }] },
      { channel: "mention", candidates: [{ cardId: "mentioned", score: 2 }] }
    ]);
    expect(reasons).toEqual(new Map([["mentioned", ["mention"]]]));
  });

  it("breaks equal fused scores by stable cardId regardless of input order", () => {
    const first = reciprocalRankFusion([
      {
        channel: "lexical",
        candidates: [
          { cardId: "b", score: 1 },
          { cardId: "a", score: 1 }
        ]
      }
    ]);
    expect(first.map(({ cardId }) => cardId)).toEqual(["b", "a"]);

    const tied = reciprocalRankFusion([
      { channel: "one", candidates: [{ cardId: "b", score: 1 }] },
      { channel: "two", candidates: [{ cardId: "a", score: 999 }] }
    ]);
    expect(tied.map(({ cardId }) => cardId)).toEqual(["a", "b"]);
  });
});
