import { describe, expect, it } from "vitest";
import { recallLexically, tokenizeLexicalText } from "./lexicalRecall";
import { retrievalDocument } from "./testFixtures";

describe("Chinese lexical recall", () => {
  it("emits Chinese 2/3-grams plus whole latin/digit tokens", () => {
    expect(tokenizeLexicalText("天环月鸣阵 AI7-2026")).toEqual([
      "天环",
      "环月",
      "月鸣",
      "鸣阵",
      "天环月",
      "环月鸣",
      "月鸣阵",
      "ai7",
      "2026"
    ]);
  });

  it("ranks a shared rare proper noun above cards sharing only generic wording", () => {
    const documents = [
      retrievalDocument({
        cardId: "component",
        cardName: "月轮阵基",
        summary: "天环月鸣阵的核心组件",
        lexicalText: "阵法能够汇聚灵气并保护城池"
      }),
      retrievalDocument({
        cardId: "generic-a",
        cardName: "护城阵",
        summary: "阵法能够汇聚灵气并保护城池",
        lexicalText: "大型阵法"
      }),
      retrievalDocument({
        cardId: "generic-b",
        cardName: "聚灵阵",
        summary: "阵法能够汇聚灵气",
        lexicalText: "小型阵法"
      })
    ];
    const result = recallLexically(
      documents,
      {
        lexicalText: "金乌城大阵借助天环月鸣阵汇聚灵气",
        excludedCardIds: []
      },
      { limit: 3 }
    );
    expect(result.candidates[0]?.cardId).toBe("component");
  });

  it("filters exclusions before corpus scoring and breaks exact score ties by cardId", () => {
    const documents = [
      retrievalDocument({ cardId: "b", cardName: "青石", summary: "矿石" }),
      retrievalDocument({ cardId: "a", cardName: "青石", summary: "矿石" }),
      retrievalDocument({ cardId: "excluded", cardName: "青石", summary: "矿石" })
    ];
    const result = recallLexically(
      documents,
      { lexicalText: "青石矿石", excludedCardIds: ["excluded"] },
      { limit: 10 }
    );
    expect(result.candidates.map(({ cardId }) => cardId)).toEqual(["a", "b"]);
  });

  it("is stable for reordered mixed Chinese, full-width latin and numeric documents", () => {
    const documents = [
      retrievalDocument({ cardId: "b", cardName: "阵眼 X7", summary: "第１２层核心" }),
      retrievalDocument({ cardId: "a", cardName: "阵眼 X7", summary: "第１２层核心" })
    ];
    const query = { lexicalText: "阵眼 ｘ７ 第12层", excludedCardIds: [] };
    const options = { limit: 10 };
    expect(recallLexically(documents, query, options)).toEqual(
      recallLexically([...documents].reverse(), query, options)
    );
    expect(recallLexically(documents, query, options).candidates.map(({ cardId }) => cardId)).toEqual([
      "a",
      "b"
    ]);
  });

  it("validates Chinese n-gram configuration even for latin-only text", () => {
    expect(() => tokenizeLexicalText("AI7", [0])).toThrow(/positive integers/);
  });
});
