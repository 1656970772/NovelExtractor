import { describe, expect, it } from "vitest";
import {
  applyFieldBatchChanges,
  applyWholeCardChanges,
  buildReportFieldManifest,
  hashReportContent,
  parseReportCards,
  planReportFieldBatches
} from "./reportCards";

function requireCard(
  cards: ReturnType<typeof parseReportCards>["cards"],
  cardName: string,
  occurrence = 0
) {
  const card = cards.filter((candidate) => candidate.cardName === cardName)[occurrence];
  if (card === undefined) {
    throw new Error("缺少测试卡片：" + cardName);
  }
  return card;
}

function requireField(
  fields: ReturnType<typeof buildReportFieldManifest>["fields"],
  fieldName: string,
  source: "existing" | "incoming_only" = "existing"
) {
  const field = fields.find((candidate) => candidate.fieldName === fieldName && candidate.source === source);
  if (field === undefined) {
    throw new Error("缺少测试字段：" + fieldName);
  }
  return field;
}

describe("reportCards", () => {
  it("按 ### 读取完整卡片，保留原始行尾并忽略 fenced code 内的伪标题", () => {
    const content = [
      "# 角色报告",
      "",
      "### 韩立",
      "",
      "- 身份：修士",
      "",
      "~~~markdown",
      "### 代码中的伪标题",
      "- 伪字段：不应被解析",
      "~~~",
      "",
      "### 韩立",
      "",
      "- 身份：同名的另一张卡",
      ""
    ].join("\r\n");

    const parsed = parseReportCards({
      content,
      reportRelativePath: "reports/角色报告.md"
    });
    const first = requireCard(parsed.cards, "韩立");
    const second = requireCard(parsed.cards, "韩立", 1);

    expect(parsed.cards).toHaveLength(2);
    expect(first.cardMarkdown).toContain("### 代码中的伪标题\r\n");
    expect(first.cardMarkdown).toContain("\r\n");
    expect(first.cardId).not.toBe(second.cardId);
    expect(parseReportCards({
      content: content.replace("- 身份：修士", "- 身份：已更新"),
      reportRelativePath: "reports/角色报告.md"
    }).cards[0]?.cardId).toBe(first.cardId);
  });

  it("支持新增卡片、按 cardId 替换及多卡原子替换", () => {
    const content = [
      "# 角色报告",
      "",
      "### 甲",
      "",
      "- 状态：旧甲",
      "",
      "### 乙",
      "",
      "- 状态：旧乙",
      ""
    ].join("\n");
    const parsed = parseReportCards({ content, reportRelativePath: "reports/角色报告.md" });
    const first = requireCard(parsed.cards, "甲");
    const second = requireCard(parsed.cards, "乙");

    const added = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [],
      changes: [{ operation: "add_card", cardName: "丙", content: "### 丙\n\n- 状态：新增" }]
    });
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.changedCardIds).toHaveLength(1);
      expect(added.content).toContain("### 丙\n\n- 状态：新增\n");
    }

    const replaced = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [first.cardId, second.cardId],
      changes: [
        {
          operation: "replace_card",
          targetCardId: first.cardId,
          expectedCardHash: first.cardHash,
          content: "### 甲\n\n- 状态：新甲"
        },
        {
          operation: "replace_card",
          targetCardId: second.cardId,
          expectedCardHash: second.cardHash,
          content: "### 乙\n\n- 状态：新乙"
        }
      ]
    });
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect(replaced.changedCardIds).toEqual([first.cardId, second.cardId]);
      expect(replaced.content).toContain("- 状态：新甲");
      expect(replaced.content).toContain("- 状态：新乙");
      expect(replaced.newReportHash).toBe(hashReportContent(replaced.content));
    }
  });

  it("整卡写入可安全恢复一层字面量换行", () => {
    const content = "### 甲\n\n- 状态：旧甲\n";
    const card = requireCard(parseReportCards({ content, reportRelativePath: "reports/角色报告.md" }).cards, "甲");

    const result = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [card.cardId],
      changes: [
        {
          operation: "replace_card",
          targetCardId: card.cardId,
          expectedCardHash: card.cardHash,
          content: "### 甲\\n\\n- 状态：新甲"
        }
      ]
    });

    expect(result).toMatchObject({ ok: true, changed: true });
    if (result.ok) {
      expect(result.content).toBe("### 甲\n\n- 状态：新甲\n");
    }

    const added = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [],
      changes: [{ operation: "add_card", cardName: "乙", content: "### 乙\\n\\n- 状态：新增" }]
    });
    expect(added).toMatchObject({ ok: true, changed: true });
    if (added.ok) {
      expect(added.content).toContain("### 乙\n\n- 状态：新增\n");
    }
  });

  it("整卡写入不会用字面量换行恢复错误标题", () => {
    const content = "### 甲\n\n- 状态：旧甲\n";
    const card = requireCard(parseReportCards({ content, reportRelativePath: "reports/角色报告.md" }).cards, "甲");
    const result = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [card.cardId],
      changes: [
        {
          operation: "replace_card",
          targetCardId: card.cardId,
          expectedCardHash: card.cardHash,
          content: "### 乙\\n\\n- 状态：不应写入"
        }
      ]
    });

    expect(result).toMatchObject({ ok: false, changed: false, code: "INVALID_CARD_TITLE", content });
  });

  it.each([
    ["多卡", "### 甲\\n\\n- 状态：新甲\\n\\n### 乙\\n\\n- 状态：新增"],
    ["卡外正文", "前言\\n\\n### 甲\\n\\n- 状态：新甲"]
  ])("整卡写入不会恢复含%s的字面量换行内容", (_label, escapedContent) => {
    const content = "### 甲\n\n- 状态：旧甲\n";
    const card = requireCard(parseReportCards({ content, reportRelativePath: "reports/角色报告.md" }).cards, "甲");
    const result = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [card.cardId],
      changes: [
        {
          operation: "replace_card",
          targetCardId: card.cardId,
          expectedCardHash: card.cardHash,
          content: escapedContent
        }
      ]
    });

    expect(result).toMatchObject({ ok: false, changed: false, content });
  });

  it("整卡写入不会改写已合法内容中的字面量换行", () => {
    const content = "### 甲\n\n- 状态：旧甲\n";
    const card = requireCard(parseReportCards({ content, reportRelativePath: "reports/角色报告.md" }).cards, "甲");
    const result = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [card.cardId],
      changes: [
        {
          operation: "replace_card",
          targetCardId: card.cardId,
          expectedCardHash: card.cardHash,
          content: "### 甲\n\n- 示例：保留字面量 \\n"
        }
      ]
    });

    expect(result).toMatchObject({ ok: true, changed: true });
    if (result.ok) {
      expect(result.content).toContain("- 示例：保留字面量 \\n");
    }
  });

  it("整卡写入在 Hash 冲突或任一标题非法时整批不写", () => {
    const content = "### 甲\n\n- 状态：旧甲\n\n### 乙\n\n- 状态：旧乙\n";
    const parsed = parseReportCards({ content, reportRelativePath: "reports/角色报告.md" });
    const first = requireCard(parsed.cards, "甲");
    const second = requireCard(parsed.cards, "乙");

    const conflicted = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: "stale",
      matchedCardIds: [first.cardId, second.cardId],
      changes: [
        {
          operation: "replace_card",
          targetCardId: first.cardId,
          expectedCardHash: first.cardHash,
          content: "### 甲\n\n- 状态：不应写入"
        }
      ]
    });
    expect(conflicted).toMatchObject({ ok: false, code: "REPORT_HASH_CONFLICT", changed: false, content });

    const invalidTitle = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [first.cardId, second.cardId],
      changes: [
        {
          operation: "replace_card",
          targetCardId: first.cardId,
          expectedCardHash: first.cardHash,
          content: "### 甲\n\n- 状态：本可替换"
        },
        {
          operation: "replace_card",
          targetCardId: second.cardId,
          expectedCardHash: second.cardHash,
          content: "### 错误标题\n\n- 状态：不应写入"
        }
      ]
    });
    expect(invalidTitle).toMatchObject({ ok: false, code: "INVALID_CARD_TITLE", changed: false, content });
  });

  it("整卡写入拒绝未闭合代码围栏，避免后续新增卡片在结果中失踪", () => {
    const content = "### 甲\n\n- 状态：原始\n";
    const result = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [],
      changes: [
        {
          operation: "add_card",
          cardName: "乙",
          content: "### 乙\n\n- 状态：新增\n\n```\n\n- **证据**：[{“chapterTitle”:“第一章”}]"
        }
      ]
    });

    expect(result).toMatchObject({
      ok: false,
      code: "INVALID_CARD_CONTENT",
      changed: false,
      recoverableByModel: true,
      content
    });
  });

  it("多命中卡片允许只替换其中一张，未操作卡片保持原样", () => {
    const content = "### 甲\n\n- 状态：旧甲\n\n### 乙\n\n- 状态：旧乙\n";
    const parsed = parseReportCards({ content, reportRelativePath: "reports/角色报告.md" });
    const first = requireCard(parsed.cards, "甲");
    const second = requireCard(parsed.cards, "乙");

    const result = applyWholeCardChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [first.cardId, second.cardId],
      changes: [
        {
          operation: "replace_card",
          targetCardId: first.cardId,
          expectedCardHash: first.cardHash,
          content: "### 甲\n\n- 状态：新甲"
        }
      ]
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changedCardIds).toEqual([first.cardId]);
      expect(result.content).toContain("- 状态：新甲");
      expect(result.content).toContain("- 状态：旧乙");
    }
  });

  it("将模型提交的重复整卡和字段变更标记为可纠错", () => {
    const content = "### 甲\n\n- 身份：旧身份\n";
    const reportRelativePath = "reports/角色报告.md";
    const parsed = parseReportCards({ content, reportRelativePath });
    const card = requireCard(parsed.cards, "甲");
    const duplicateCard = applyWholeCardChanges({
      content,
      reportRelativePath,
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [card.cardId],
      changes: [
        {
          operation: "replace_card",
          targetCardId: card.cardId,
          expectedCardHash: card.cardHash,
          content: "### 甲\n\n- 身份：新身份"
        },
        {
          operation: "replace_card",
          targetCardId: card.cardId,
          expectedCardHash: card.cardHash,
          content: "### 甲\n\n- 身份：另一个新身份"
        }
      ]
    });
    expect(duplicateCard).toMatchObject({
      ok: false,
      code: "DUPLICATE_CARD_CHANGE",
      recoverableByModel: true,
      content
    });

    const manifest = buildReportFieldManifest({
      content,
      reportRelativePath,
      matchedCardIds: [card.cardId]
    });
    const identity = requireField(manifest.fields, "身份");
    const duplicateField = applyFieldBatchChanges({
      content,
      reportRelativePath,
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [card.cardId],
      allowedFieldIds: [identity.fieldId],
      fieldManifest: manifest.fields,
      changes: [
        {
          operation: "replace_field",
          targetCardId: card.cardId,
          fieldId: identity.fieldId,
          fieldName: identity.fieldName,
          expectedFieldHash: identity.fieldHash,
          content: "- 身份：新身份"
        },
        {
          operation: "replace_field",
          targetCardId: card.cardId,
          fieldId: identity.fieldId,
          fieldName: identity.fieldName,
          expectedFieldHash: identity.fieldHash,
          content: "- 身份：另一个新身份"
        }
      ]
    });
    expect(duplicateField).toMatchObject({
      ok: false,
      code: "DUPLICATE_FIELD_CHANGE",
      recoverableByModel: true,
      content
    });
  });

  it("建立完整字段清单，包含候选新增字段并按完整字段规划稳定批次", () => {
    const content = [
      "### 甲",
      "",
      "- 已有：旧信息",
      "  - 子项：完整保留",
      "- 仅甲：甲的字段",
      "",
      "### 乙",
      "",
      "- 仅乙：乙的字段",
      ""
    ].join("\n");
    const parsed = parseReportCards({ content, reportRelativePath: "reports/角色报告.md" });
    const first = requireCard(parsed.cards, "甲");
    const second = requireCard(parsed.cards, "乙");
    const manifest = buildReportFieldManifest({
      content,
      reportRelativePath: "reports/角色报告.md",
      matchedCardIds: [first.cardId, second.cardId],
      incomingCardMarkdown: "### 当前候选\n\n- 已有：候选补充\n- 候选新增：完整新事实"
    });
    const incoming = requireField(manifest.fields, "候选新增", "incoming_only");

    expect(manifest.fields).toHaveLength(4);
    expect(requireField(manifest.fields, "已有").content).toContain("子项：完整保留");
    expect(incoming.targetCardIds).toEqual([first.cardId, second.cardId]);
    expect(manifest.fields.some((field) => field.fieldName === "已有" && field.source === "incoming_only")).toBe(false);

    const oversizedContent = [
      "### 大卡",
      "- 字段一：" + "甲".repeat(9000),
      "- 字段二：" + "乙".repeat(9000),
      "- 超大字段：" + "丙".repeat(21000)
    ].join("\n");
    const oversizedParsed = parseReportCards({
      content: oversizedContent,
      reportRelativePath: "reports/大卡.md"
    });
    const oversizedManifest = buildReportFieldManifest({
      content: oversizedContent,
      reportRelativePath: "reports/大卡.md",
      matchedCardIds: [oversizedParsed.cards[0]?.cardId ?? ""]
    });
    const plan = planReportFieldBatches({
      fields: oversizedManifest.fields,
      targetChars: 16_000,
      maxChars: 20_000
    });

    expect(plan.batches).toHaveLength(3);
    expect(plan.batches[0]?.charCount).toBeLessThanOrEqual(20_000);
    expect(plan.batches[1]?.charCount).toBeLessThanOrEqual(20_000);
    expect(plan.batches[2]?.fields[0]?.charCount).toBeGreaterThan(20_000);
    expect(plan.batches.flatMap((batch) => batch.fieldIds)).toEqual(oversizedManifest.fields.map((field) => field.fieldId));
  });

  it("支持 level-four-sections 字段边界策略", () => {
    const content = [
      "### 修炼历程",
      "",
      "#### 筑基",
      "完整段落一",
      "##### 子说明",
      "仍属于筑基",
      "#### 结丹",
      "完整段落二"
    ].join("\n");
    const parsed = parseReportCards({
      content,
      reportRelativePath: "reports/修炼历程.md",
      boundaryProfile: { cardHeadingLevel: 3, fieldStrategy: "level-four-sections" }
    });
    const manifest = buildReportFieldManifest({
      content,
      reportRelativePath: "reports/修炼历程.md",
      boundaryProfile: { cardHeadingLevel: 3, fieldStrategy: "level-four-sections" },
      matchedCardIds: [parsed.cards[0]?.cardId ?? ""]
    });

    expect(manifest.fields.map((field) => field.fieldName)).toEqual(["筑基", "结丹"]);
    expect(manifest.fields[0]?.content).toContain("##### 子说明");
  });

  it("字段批次只修改 allowedFieldIds，以最新报告 Hash 连续写入且不覆盖相邻字段", () => {
    const content = [
      "### 甲",
      "",
      "- 字段甲：旧甲",
      "- 字段乙：旧乙",
      "",
      "### 乙",
      "",
      "- 相邻字段：保持不变",
      ""
    ].join("\n");
    const parsed = parseReportCards({ content, reportRelativePath: "reports/角色报告.md" });
    const first = requireCard(parsed.cards, "甲");
    const manifest = buildReportFieldManifest({
      content,
      reportRelativePath: "reports/角色报告.md",
      matchedCardIds: [first.cardId]
    });
    const fieldA = requireField(manifest.fields, "字段甲");
    const fieldB = requireField(manifest.fields, "字段乙");

    const firstBatch = applyFieldBatchChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [first.cardId],
      allowedFieldIds: [fieldA.fieldId],
      fieldManifest: manifest.fields,
      changes: [
        {
          operation: "replace_field",
          targetCardId: first.cardId,
          fieldId: fieldA.fieldId,
          fieldName: fieldA.fieldName,
          expectedFieldHash: fieldA.fieldHash,
          content: "- 字段甲：新甲"
        }
      ]
    });
    expect(firstBatch.ok).toBe(true);
    if (!firstBatch.ok) return;

    const staleSecondBatch = applyFieldBatchChanges({
      content: firstBatch.content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [first.cardId],
      allowedFieldIds: [fieldB.fieldId],
      fieldManifest: manifest.fields,
      changes: [
        {
          operation: "replace_field",
          targetCardId: first.cardId,
          fieldId: fieldB.fieldId,
          fieldName: fieldB.fieldName,
          expectedFieldHash: fieldB.fieldHash,
          content: "- 字段乙：新乙"
        }
      ]
    });
    expect(staleSecondBatch).toMatchObject({
      ok: false,
      code: "REPORT_HASH_CONFLICT",
      content: firstBatch.content
    });

    const secondBatch = applyFieldBatchChanges({
      content: firstBatch.content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: firstBatch.newReportHash,
      matchedCardIds: [first.cardId],
      allowedFieldIds: [fieldB.fieldId],
      fieldManifest: manifest.fields,
      changes: [
        {
          operation: "replace_field",
          targetCardId: first.cardId,
          fieldId: fieldB.fieldId,
          fieldName: fieldB.fieldName,
          expectedFieldHash: fieldB.fieldHash,
          content: "- 字段乙：新乙"
        }
      ]
    });
    expect(secondBatch.ok).toBe(true);
    if (!secondBatch.ok) return;
    expect(secondBatch.content).toContain("- 字段甲：新甲");
    expect(secondBatch.content).toContain("- 字段乙：新乙");
    expect(secondBatch.content).toContain("- 相邻字段：保持不变");

    const disallowed = applyFieldBatchChanges({
      content,
      reportRelativePath: "reports/角色报告.md",
      expectedReportHash: hashReportContent(content),
      matchedCardIds: [first.cardId],
      allowedFieldIds: [fieldA.fieldId],
      fieldManifest: manifest.fields,
      changes: [
        {
          operation: "replace_field",
          targetCardId: first.cardId,
          fieldId: fieldB.fieldId,
          fieldName: fieldB.fieldName,
          expectedFieldHash: fieldB.fieldHash,
          content: "- 字段乙：不应写入"
        }
      ]
    });
    expect(disallowed).toMatchObject({ ok: false, code: "FIELD_NOT_ALLOWED", changed: false, content });
  });
});
