import { describe, expect, it } from "vitest";
import { recallLexicallyByQueries } from "./multiQueryLexicalRecall";
import { retrievalDocument } from "./testFixtures";

const options = { limit: 10, perQueryLimit: 10, rrfK: 60 };

describe("multi-query lexical recall", () => {
  it("fuses independent title, summary and body views deterministically", () => {
    const documents = [
      retrievalDocument({ cardId: "title", cardName: "青剑", summary: "普通法宝" }),
      retrievalDocument({ cardId: "summary", cardName: "护符", summary: "地底岩浆湖" }),
      retrievalDocument({ cardId: "body", cardName: "阵盘", lexicalText: "冷雾谷秘境" })
    ];
    const query = {
      views: [
        { queryId: "title", text: "青剑" },
        { queryId: "summary", text: "地底岩浆湖" },
        { queryId: "body", text: "冷雾谷秘境" }
      ],
      excludedCardIds: []
    };
    const forward = recallLexicallyByQueries(documents, query, options);
    const reversed = recallLexicallyByQueries([...documents].reverse(), {
      ...query,
      views: [...query.views].reverse()
    }, options);
    expect(forward.candidates.map(({ cardId }) => cardId).sort()).toEqual([
      "body",
      "summary",
      "title"
    ]);
    expect(reversed).toEqual(forward);
  });

  it("filters exclusions and returns an empty result for empty views", () => {
    const documents = [retrievalDocument({ cardId: "a", cardName: "青剑" })];
    expect(recallLexicallyByQueries(documents, {
      views: [{ queryId: "title", text: "青剑" }],
      excludedCardIds: ["a"]
    }, options).candidates).toEqual([]);
    expect(recallLexicallyByQueries(documents, {
      views: [{ queryId: "empty", text: "   " }],
      excludedCardIds: []
    }, options).candidates).toEqual([]);
  });

  it("validates query identities, weights and limits", () => {
    const query = { views: [{ queryId: "same", text: "a" }, { queryId: "same", text: "b" }], excludedCardIds: [] };
    expect(() => recallLexicallyByQueries([], query, options)).toThrow(/unique/);
    expect(() => recallLexicallyByQueries([], {
      views: [{ queryId: "a", text: "a", weight: -1 }],
      excludedCardIds: []
    }, options)).toThrow(/weight/);
    expect(() => recallLexicallyByQueries([], { views: [], excludedCardIds: [] }, {
      ...options,
      perQueryLimit: 0
    })).toThrow(/perQueryLimit/);
  });
});
