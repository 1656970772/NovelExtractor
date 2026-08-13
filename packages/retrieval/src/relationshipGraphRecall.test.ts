import { describe, expect, it } from "vitest";
import { recallByRelationshipGraph } from "./relationshipGraphRecall";

describe("bounded relationship graph recall", () => {
  it("finds a two-hop child through an unambiguous seed and applies hop decay", () => {
    const result = recallByRelationshipGraph(
      [
        {
          cardId: "root",
          keys: [{ value: "无空剑门", keyType: "report_card" }],
          edges: [{
            neighbor: { value: "无空山", keyType: "report_card" },
            relationType: "located_in",
            direction: "outbound"
          }]
        },
        {
          cardId: "hub",
          keys: [{ value: "无空山", keyType: "report_card" }]
        },
        {
          cardId: "child",
          keys: [{ value: "东峰", keyType: "report_card" }],
          edges: [{
            neighbor: { value: "无空山", keyType: "report_card" },
            relationType: "located_in",
            direction: "outbound"
          }]
        }
      ],
      {
        keys: [{ value: "无空剑门", keyType: "report_card" }],
        excludedCardIds: []
      },
      {
        seedCardIds: ["root"],
        maxHops: 2,
        hopDecay: 0.5,
        allowedRelationTypes: ["located_in"],
        relationTypeWeights: { located_in: 2 },
        keyTypeMatching: "compatible"
      }
    );

    expect(result.candidates.map(({ cardId }) => cardId)).toEqual(["hub", "child"]);
    expect(result.candidates.find(({ cardId }) => cardId === "child")?.score).toBe(1);
  });

  it("validates traversal bounds", () => {
    expect(() => recallByRelationshipGraph([], { keys: [], excludedCardIds: [] }, {
      maxHops: 0,
      hopDecay: 0.5
    })).toThrow(/maxHops/);
    expect(() => recallByRelationshipGraph([], { keys: [], excludedCardIds: [] }, {
      maxHops: 1,
      hopDecay: 0
    })).toThrow(/hopDecay/);
  });
});
