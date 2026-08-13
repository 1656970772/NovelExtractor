import { describe, expect, it } from "vitest";
import { recallByMention } from "./mentionRecall";
import { retrievalDocument } from "./testFixtures";

describe("direct mention recall", () => {
  const documents = [
    retrievalDocument({ cardId: "system", cardName: "金乌城大阵" }),
    retrievalDocument({ cardId: "component", cardName: "天环月鸣阵" }),
    retrievalDocument({ cardId: "short", cardName: "阵" }),
    retrievalDocument({ cardId: "nested", cardName: "月鸣阵" }),
    retrievalDocument({ cardId: "latin", cardName: "AI-7" }),
    retrievalDocument({ cardId: "latin-noise", cardName: "AI" }),
    retrievalDocument({ cardId: "latin-spaces", cardName: "Sword Sect" })
  ];

  it("retains multiple system/component targets explicitly named in Chinese prose", () => {
    const result = recallByMention(
      documents,
      {
        mentionText:
          "金乌城大阵由天环月鸣阵驱动。天环月鸣阵受损后，月鸣阵仍可独立维持。",
        excludedCardIds: []
      },
      { minNameChars: 2 }
    );
    expect(result.candidates.map(({ cardId }) => cardId)).toEqual([
      "component",
      "system",
      "nested"
    ]);
  });

  it("blocks single-character names unless explicitly allowed", () => {
    const blocked = recallByMention(documents, {
      mentionText: "此阵已经崩溃。",
      excludedCardIds: []
    });
    const allowed = recallByMention(
      documents,
      { mentionText: "此阵已经崩溃。", excludedCardIds: [] },
      { allowSingleCharacterNames: ["阵"] }
    );
    expect(blocked.candidates).toEqual([]);
    expect(allowed.candidates.map(({ cardId }) => cardId)).toEqual(["short"]);
  });

  it("requires latin/digit token boundaries and applies exclusions before matching", () => {
    expect(
      recallByMention(documents, {
        mentionText: "XAI-7B不是目标，AI-7才是组件。",
        excludedCardIds: ["latin"]
      }).candidates
    ).toEqual([]);
    expect(
      recallByMention(documents, {
        mentionText: "XAIY不是AI组件。",
        excludedCardIds: []
      }).candidates.map(({ cardId }) => cardId)
    ).toEqual(["latin-noise"]);
  });

  it("recognizes multi-word latin names without matching through surrounding tokens", () => {
    expect(
      recallByMention(documents, {
        mentionText: "The Sword   Sect arrived, but XSword SectY is unrelated.",
        excludedCardIds: []
      }).candidates.map(({ cardId }) => cardId)
    ).toEqual(["latin-spaces"]);
  });
});
