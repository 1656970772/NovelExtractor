import { describe, expect, it } from "vitest";
import { recallByName } from "./nameRecall";
import { retrievalDocument } from "./testFixtures";

describe("name and alias recall", () => {
  const documents = [
    retrievalDocument({ cardId: "stage-old", cardName: "沈青（少年期）", normalizedNames: ["小青"] }),
    retrievalDocument({ cardId: "stage-new", cardName: "沈青", normalizedNames: [] }),
    retrievalDocument({ cardId: "other", cardName: "沈蓝", normalizedNames: ["阿蓝"] })
  ];

  it("returns every exact duplicate instead of deciding which identity should merge", () => {
    const result = recallByName(documents, {
      identityTexts: ["沈青"],
      excludedCardIds: []
    });
    expect(result.exactName.candidates.map(({ cardId }) => cardId)).toEqual([
      "stage-new",
      "stage-old"
    ]);
  });

  it("recalls configured aliases and filters excluded cards inside both channels", () => {
    const result = recallByName(documents, {
      identityTexts: ["小青", "阿蓝"],
      excludedCardIds: ["stage-old"]
    });
    expect(result.alias.candidates).toMatchObject([
      { cardId: "other", matchedTexts: ["阿蓝"] }
    ]);
    expect(result.exactName.candidates).toEqual([]);
  });

  it("has stable output when document and query order changes", () => {
    const forward = recallByName(documents, {
      identityTexts: ["阿蓝", "沈青"],
      excludedCardIds: []
    });
    const reversed = recallByName([...documents].reverse(), {
      identityTexts: ["沈青", "阿蓝"],
      excludedCardIds: []
    });
    expect(reversed).toEqual(forward);
  });
});
