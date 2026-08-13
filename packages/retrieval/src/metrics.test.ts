import { describe, expect, it } from "vitest";
import { computeGroupedRetrievalMetrics, computeRetrievalMetrics } from "./metrics";

describe("retrieval evaluation metrics", () => {
  const samples = [
    {
      sampleId: "new-card",
      expectedCardIds: [],
      retrievedCardIds: ["noise"],
      group: "entity"
    },
    {
      sampleId: "single",
      expectedCardIds: ["a"],
      retrievedCardIds: ["a", "a", "noise"],
      group: "entity"
    },
    {
      sampleId: "multi",
      expectedCardIds: ["b", "c", "d", "d"],
      retrievedCardIds: ["b", "d"],
      group: "system"
    }
  ];

  it("computes target recall and all-target coverage without zero-target inflation", () => {
    expect(computeRetrievalMetrics(samples)).toMatchObject({
      sampleCount: 3,
      zeroTargetSampleCount: 1,
      targetBearingSampleCount: 2,
      targetCount: 4,
      retrievedTargetCount: 3,
      targetRecall: 0.75,
      allTargetCoverageCount: 1,
      allTargetCoverage: 0.5,
      averageCandidateCount: 5 / 3,
      p50CandidateCount: 2,
      p95CandidateCount: 2,
      maxCandidateCount: 2
    });
  });

  it("groups metrics deterministically", () => {
    const result = computeGroupedRetrievalMetrics(samples);
    expect(Object.keys(result.byGroup)).toEqual(["entity", "system"]);
    expect(result.byGroup.system?.targetRecall).toBeCloseTo(2 / 3);
  });
});
