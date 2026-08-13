import { describe, expect, it } from "vitest";
import type { CardRetrievalDocument } from "@novel-extractor/retrieval";
import { extractReportCardRelationshipEdges } from "./reportCardRelationshipExtraction";

function document(cardId: string, cardName: string): CardRetrievalDocument {
  return {
    cardId,
    cardHash: `hash-${cardId}`,
    cardName,
    normalizedNames: [cardName],
    summary: "",
    lexicalText: "",
    embeddingText: "",
    relationKeys: []
  };
}

const policy = {
  minTargetNameChars: 2,
  stopTargetNames: [],
  fieldRules: [
    {
      fieldNames: ["父级区域与层级"],
      relationType: "parent_place",
      direction: "outbound" as const
    },
    {
      fieldNames: ["成员构成", "成员规模与构成"],
      relationType: "has_member",
      direction: "outbound" as const
    }
  ]
};

describe("report-card relationship extraction", () => {
  it("extracts configured bold list fields and excludes the owner card", () => {
    const edges = extractReportCardRelationshipEdges({
      cardMarkdown: `### 望江峰典籍室\n\n- **父级区域与层级**：无空剑门 > 无空山 > 望江峰\n- **区域定位**：典籍建筑`,
      documents: [
        document("sect", "无空剑门"),
        document("mountain", "无空山"),
        document("peak", "望江峰"),
        document("self", "望江峰典籍室")
      ],
      policy,
      excludedCardIds: ["self"]
    });

    expect(edges.map((edge) => edge.neighbor.value)).toEqual([
      "无空剑门",
      "无空山",
      "望江峰"
    ]);
    expect(edges.every((edge) => edge.relationType === "parent_place")).toBe(true);
  });

  it("supports bare bold fields, aliases, and ignores unconfigured fields", () => {
    const edges = extractReportCardRelationshipEdges({
      cardMarkdown: `### 云海界战部体系\n\n**成员规模与构成**：包含朱雀营与金乌营。\n\n- **敌对势力**：明霄派`,
      documents: [
        document("vermilion", "朱雀营"),
        document("golden", "金乌营"),
        document("enemy", "明霄派")
      ],
      policy
    });

    expect(edges.map((edge) => edge.neighbor.value)).toEqual(["朱雀营", "金乌营"]);
  });

  it("does not scan fenced examples or invent names absent from the report", () => {
    const edges = extractReportCardRelationshipEdges({
      cardMarkdown: `### 示例\n\n\`\`\`md\n- **父级区域与层级**：无空山\n\`\`\`\n- **父级区域与层级**：不存在的区域`,
      documents: [document("mountain", "无空山")],
      policy
    });
    expect(edges).toEqual([]);
  });

  it("does not expand an ambiguous relationship target to same-name cards", () => {
    const edges = extractReportCardRelationshipEdges({
      cardMarkdown: `### 虚灵城\n\n- **父级区域与层级**：云海界`,
      documents: [
        document("cloud-early", "云海界"),
        document("cloud-late", "云海界"),
        document("city", "虚灵城")
      ],
      policy,
      excludedCardIds: ["city"]
    });

    expect(edges).toEqual([]);
  });
});
