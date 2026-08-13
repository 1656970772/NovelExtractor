import { describe, expect, it } from "vitest";
import { reciprocalRankFusion } from "./reciprocalRankFusion";
import {
  recallByRelationship,
  type RelationshipRecallDocument
} from "./relationshipRecall";

const key = (value: string, keyType?: string) => ({
  value,
  ...(keyType ? { keyType } : {})
});

describe("relationship recall", () => {
  it("recalls through query edges, filters exclusions in-channel, and stays stable", () => {
    const documents: RelationshipRecallDocument[] = [
      {
        cardId: "b",
        keys: [
          key("青云宗", "organization"),
          key(" 青云宗 ", "ORGANIZATION")
        ]
      },
      { cardId: "wrong-type", keys: [key("青云宗", "place")] },
      { cardId: "a", keys: [key(" 青云宗 ", "ORGANIZATION")] },
      { cardId: "excluded", keys: [key("青云宗", "organization")] }
    ];
    const query = {
      keys: [],
      edges: [
        {
          neighbor: key("青云宗", "organization"),
          relationType: "member_of",
          direction: "outbound" as const
        },
        {
          neighbor: key(" 青云宗 ", "ORGANIZATION"),
          relationType: "MEMBER_OF",
          direction: "outbound" as const
        }
      ],
      excludedCardIds: ["excluded"]
    };

    const expected = recallByRelationship(documents, query);
    expect(expected.candidates.map(({ cardId }) => cardId)).toEqual(["a", "b"]);
    expect(expected.candidates[0]?.reasons).toEqual([
      {
        kind: "query_edge_to_document_key",
        keyType: "organization",
        relationType: "member_of",
        edgeOwner: "query",
        direction: "outbound",
        evidenceCount: 1,
        contribution: 1
      }
    ]);
    expect(recallByRelationship([...documents].reverse(), query)).toEqual(expected);
  });

  it("traverses query edges to document keys with configurable type and direction", () => {
    const documents: RelationshipRecallDocument[] = [
      { cardId: "city", keys: [key("金乌城", "place")] },
      { cardId: "sect", keys: [key("青云宗", "organization")] }
    ];
    const result = recallByRelationship(
      documents,
      {
        keys: [],
        edges: [
          {
            neighbor: key("金乌城", "place"),
            relationType: "located_in",
            direction: "outbound"
          },
          {
            neighbor: key("青云宗", "organization"),
            relationType: "member_of",
            direction: "outbound"
          }
        ],
        excludedCardIds: []
      },
      {
        allowedRelationTypes: ["located_in"],
        allowedDirections: ["outbound"],
        relationTypeWeights: { located_in: 2 },
        directionWeights: { outbound: 1.5 }
      }
    );

    expect(result.candidates).toEqual([
      {
        cardId: "city",
        score: 3,
        reasons: [
          {
            kind: "query_edge_to_document_key",
            keyType: "place",
            relationType: "located_in",
            edgeOwner: "query",
            direction: "outbound",
            evidenceCount: 1,
            contribution: 3
          }
        ]
      }
    ]);
  });

  it("traverses document edges back to query keys while preserving owner-relative direction", () => {
    const result = recallByRelationship(
      [
        {
          cardId: "component",
          keys: [key("阵眼", "component")],
          edges: [
            {
              neighbor: key("天环月鸣阵", "system"),
              relationType: "component_of",
              direction: "outbound"
            }
          ]
        }
      ],
      {
        keys: [key("天环月鸣阵", "system")],
        excludedCardIds: []
      }
    );

    expect(result.candidates[0]).toMatchObject({
      cardId: "component",
      score: 1,
      reasons: [
        {
          kind: "query_key_to_document_edge",
          relationType: "component_of",
          edgeOwner: "document",
          direction: "outbound",
          evidenceCount: 1
        }
      ]
    });
  });

  it("supports compatible untyped keys and feeds directly into RRF", () => {
    const relationship = recallByRelationship(
      [
        {
          cardId: "related",
          keys: [],
          edges: [{
            neighbor: key("第12层", "stage"),
            relationType: "belongs_to",
            direction: "outbound"
          }]
        },
        {
          cardId: "other",
          keys: [],
          edges: [{
            neighbor: key("第12层", "location"),
            relationType: "belongs_to",
            direction: "outbound"
          }]
        }
      ],
      { keys: [key("第１２层")], excludedCardIds: [] },
      { keyTypeMatching: "compatible", channelName: "configured_relationship" }
    );
    expect(relationship.candidates.map(({ cardId }) => cardId)).toEqual([
      "other",
      "related"
    ]);

    const fused = reciprocalRankFusion([
      relationship,
      { channel: "lexical", candidates: [{ cardId: "other", score: 10 }] }
    ]);
    expect(fused[0]?.cardId).toBe("other");
    expect(fused[0]?.channelRanks.configured_relationship).toBe(1);
  });

  it("rejects invalid scoring configuration", () => {
    expect(() =>
      recallByRelationship([], { keys: [], excludedCardIds: [] }, {
        matchWeights: { query_edge_to_document_key: Number.NaN }
      })
    ).toThrow(/finite non-negative/);
  });
});
