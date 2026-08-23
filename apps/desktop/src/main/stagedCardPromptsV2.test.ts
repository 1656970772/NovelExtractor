import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  STAGED_CARD_BATCH_MATCH_TOOL_NAME,
  STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME
} from "@novel-extractor/tools";
import { buildToolCallCorrectionStageContext, type StagedStageContext } from "./stagedCardPrompts";
import { resolveStagedSensitiveInputScope } from "./stagedSensitiveRecovery";
import {
  buildBatchMatchStageContextV2,
  buildCandidateScopeReviewStageContextV2,
  buildExtractStageContextV2,
  buildFieldBatchMergeStageContextV2,
  buildIndexStageContextV2,
  buildIndexSummaryReevaluationStageContextV2,
  buildMatchStageContextV2,
  buildStructuredRepairStageContextV2,
  buildWholeCardMergeBatchStageContextV2,
  buildWholeCardMergeStageContextV2,
  type StagedJsonOutputContract
} from "./stagedCardPromptsV2";

const jsonContract: StagedJsonOutputContract = {
  kind: "json",
  schema: { type: "object", required: ["items"] }
};

const candidate = {
  candidateId: "candidate-internal-only",
  cardName: "韩立",
  summary: "谨慎务实的修炼者。",
  cardMarkdown: "### 韩立\n\n- 身份：修炼者\n",
  evidence: [{ chapterTitle: "第595章", excerpt: "韩立获得新的修炼机缘。" }]
};

const indexCards = [
  {
    cardId: "character:han-li:0001",
    cardName: "韩立",
    summary: "谨慎务实，长期隐藏实力。",
    cardHash: "card-hash-internal"
  }
];

function system(context: { messages: Array<{ role: string; content: unknown }> }): string {
  const message = context.messages.find((item) => item.role === "system");
  return typeof message?.content === "string" ? message.content : "";
}

function userPayload(context: { messages: Array<{ role: string; content: unknown }> }): Record<string, unknown> {
  const message = context.messages.find((item) => item.role === "user");
  return JSON.parse(typeof message?.content === "string" ? message.content : "{}") as Record<string, unknown>;
}

function occurrenceCount(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

function hasExactString(value: unknown, expected: string): boolean {
  if (typeof value === "string") return value === expected;
  if (Array.isArray(value)) return value.some((item) => hasExactString(item, expected));
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some((item) => hasExactString(item, expected));
}

function hasKey(value: unknown, expectedKey: string): boolean {
  if (Array.isArray(value)) return value.some((item) => hasKey(item, expectedKey));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, item]) => key === expectedKey || hasKey(item, expectedKey)
  );
}

function expectFullTemplateOnlyInSystem(context: StagedStageContext, templateFullText: string): void {
  const systemPrompt = system(context);
  const payload = userPayload(context);
  expect(systemPrompt).toContain(templateFullText);
  expect(occurrenceCount(systemPrompt, templateFullText)).toBe(1);
  expect(hasExactString(payload, templateFullText)).toBe(false);
  for (const legacyTemplateField of ["promptProfile", "templateRules", "mergeRules"]) {
    expect(hasKey(payload, legacyTemplateField)).toBe(false);
  }
  expect(context.manifest).toMatchObject({
    templateContentHash: createHash("sha256").update(templateFullText).digest("hex"),
    templateChars: Array.from(templateFullText).length,
    templatePlacement: "system_full_text",
    systemPromptHash: createHash("sha256").update(systemPrompt).digest("hex")
  });
}

describe("staged card v2 prompt contract", () => {
  it("puts the frozen full template exactly once in extract System and never in User", () => {
    const templateFullText = "  模板首部\n<<<TEMPLATE_FULL_TEXT_END>>>\n模板正文\n  ";
    const context = buildExtractStageContextV2({
      chapterRange: "第591-600章",
      chapterTitles: ["第591章", "第600章"],
      currentDate: "2026-08-10",
      templateFullText,
      rawNovelText: "原文-A",
      summaryTargetChars: 80,
      outputContract: jsonContract
    });

    expectFullTemplateOnlyInSystem(context, templateFullText);
    expect(context.manifest).toMatchObject({
      promptContractVersion: "staged-prompt-v2",
      promptKind: "extract",
      payloadProtocolVersion: "staged-prompt-v2"
    });
  });

  it("keeps a template System stable across data and changes it when the template changes", () => {
    const common = {
      chapterRange: "第1-10章",
      chapterTitles: ["第1章"],
      currentDate: "2026-08-10",
      templateFullText: "完整模板-A",
      summaryTargetChars: 80,
      outputContract: jsonContract
    };
    const first = buildExtractStageContextV2({ ...common, rawNovelText: "原文-A" });
    const second = buildExtractStageContextV2({ ...common, rawNovelText: "完全不同的原文-B" });
    const changedTemplate = buildExtractStageContextV2({
      ...common,
      templateFullText: "完整模板-B",
      rawNovelText: "原文-A"
    });

    expect(system(first)).toBe(system(second));
    expect(first.manifest.systemPromptHash).toBe(second.manifest.systemPromptHash);
    expect(system(changedTemplate)).not.toBe(system(first));
    expect(changedTemplate.manifest.systemPromptHash).not.toBe(first.manifest.systemPromptHash);
  });

  it("uses separate full-template Systems for whole-card and field-batch merge", () => {
    const templateFullText = "  合并模板首行\n<<<TEMPLATE_FULL_TEXT_END>>>\n合并模板正文  ";
    const whole = buildWholeCardMergeStageContextV2({
      candidate,
      matchedCards: [{ ...indexCards[0]!, cardMarkdown: "### 韩立\n\n- 身份：旧身份\n" }],
      templateFullText,
      summaryTargetChars: 200
    });
    const fieldManifest = [
      {
        fieldId: "character:han-li:identity",
        targetCardId: "character:han-li:0001",
        fieldName: "身份",
        source: "existing" as const,
        charCount: 12,
        status: "pending"
      }
    ];
    const field = buildFieldBatchMergeStageContextV2({
      candidate,
      matchedCards: indexCards,
      fieldManifest,
      completedBatches: [],
      batchId: "batch-0001",
      batchOrdinal: 0,
      totalBatchCount: 1,
      fields: [{ ...fieldManifest[0]!, fieldHash: "internal-field-hash", content: "- 身份：旧身份" }],
      templateFullText,
      summaryTargetChars: 200
    });

    expectFullTemplateOnlyInSystem(whole, templateFullText);
    expectFullTemplateOnlyInSystem(field, templateFullText);
    expect(system(whole)).not.toBe(system(field));
    expect(system(whole)).toContain("同一实体、同一正式卡身份");
    expect(system(whole)).toContain("单纯关系卡不是合法合并目标");
    expect(system(field)).toContain("单纯关系卡不是合法合并目标");
    expect(whole.manifest.systemPromptHash).not.toBe(field.manifest.systemPromptHash);
    expect(JSON.stringify(userPayload(whole))).not.toContain("card-hash-internal");
    expect(JSON.stringify(userPayload(field))).not.toContain("internal-field-hash");
    expect(JSON.stringify(userPayload(whole))).not.toContain(candidate.candidateId);
    expect(JSON.stringify(userPayload(field))).not.toContain(candidate.candidateId);
  });

  it("builds an independent full-template scope review with candidate evidence and caller contract", () => {
    const templateFullText = "候选准入完整模板-V2";
    const scopeContract: StagedJsonOutputContract = {
      kind: "json",
      schema: {
        type: "object",
        required: ["candidateId", "decision", "reason"]
      }
    };
    const context = buildCandidateScopeReviewStageContextV2({
      candidate,
      scopeReviewAttempt: 1,
      templateFullText,
      outputContract: scopeContract
    });
    const payload = userPayload(context) as {
      instruction?: {
        stage?: string;
        requiredCandidateIds?: string[];
        allowedDecisions?: string[];
        outputContract?: StagedJsonOutputContract;
      };
      control?: { scopeReviewAttempt?: number };
      data?: {
        candidate?: { candidateId?: string; cardMarkdown?: string };
        evidence?: Array<{ chapterTitle?: string; excerpt?: string }>;
      };
    };

    expectFullTemplateOnlyInSystem(context, templateFullText);
    expect(system(context)).toContain("独立的模板准入复审");
    expect(system(context)).toContain("不得修改、改写、删减或补充候选内容来使其符合模板");
    expect(payload.instruction).toMatchObject({
      stage: "scope_review",
      requiredCandidateIds: [candidate.candidateId],
      allowedDecisions: ["accept", "reject_out_of_scope", "uncertain"],
      outputContract: scopeContract
    });
    expect(payload.control).toEqual({ scopeReviewAttempt: 1 });
    expect(payload.data?.candidate).toEqual({
      candidateId: candidate.candidateId,
      cardName: candidate.cardName,
      summary: candidate.summary,
      cardMarkdown: candidate.cardMarkdown
    });
    expect(payload.data?.evidence).toEqual(candidate.evidence);
    expect(context.manifest).toMatchObject({
      stage: "scope_review",
      promptKind: "scope_review",
      candidateId: candidate.candidateId,
      scopeReviewAttempt: 1,
      containsRawNovelText: false,
      enabledTools: []
    });
    expect(resolveStagedSensitiveInputScope(context.manifest)).toBe("candidate_artifact");
    expect(() =>
      buildCandidateScopeReviewStageContextV2({
        candidate,
        scopeReviewAttempt: 0,
        templateFullText,
        outputContract: scopeContract
      })
    ).toThrow("scopeReviewAttempt must be a positive safe integer");
  });

  it("builds a template-free batch match payload with every candidate and no evidence or hashes", () => {
    const secondCandidate = {
      ...candidate,
      candidateId: "candidate-internal-second",
      cardName: "银月",
      cardMarkdown: "### 银月\n\n- 身份：器灵\n",
      evidence: [{ chapterTitle: "第596章", excerpt: "V2-BATCH-MATCH-EVIDENCE" }]
    };
    const context = buildBatchMatchStageContextV2({
      batchId: "v2-match-batch-0001",
      items: [
        { candidate, indexCards },
        {
          candidate: secondCandidate,
          indexCards: [
            {
              cardId: "character:yin-yue:0001",
              cardName: "银月",
              summary: "与韩立同行的器灵。"
            }
          ]
        }
      ]
    });

    const payload = userPayload(context) as {
      instruction?: { requiredCandidateIds?: string[] };
      data?: {
        items?: Array<{
          candidate: { candidateId: string; cardMarkdown: string };
          indexCards: Array<{ cardId: string }>;
        }>;
      };
    };
    const serializedPayload = JSON.stringify(payload);
    expect(payload.instruction?.requiredCandidateIds).toEqual([
      candidate.candidateId,
      secondCandidate.candidateId
    ]);
    expect(payload.data?.items?.map((item) => item.candidate.candidateId)).toEqual([
      candidate.candidateId,
      secondCandidate.candidateId
    ]);
    expect(payload.data?.items?.map((item) => item.candidate.cardMarkdown)).toEqual([
      candidate.cardMarkdown,
      secondCandidate.cardMarkdown
    ]);
    expect(payload.data?.items?.map((item) => item.indexCards.map((card) => card.cardId))).toEqual([
      [indexCards[0]!.cardId],
      ["character:yin-yue:0001"]
    ]);
    expect(hasKey(payload, "evidence")).toBe(false);
    expect(hasKey(payload, "cardHash")).toBe(false);
    expect(serializedPayload).not.toContain(candidate.evidence[0].excerpt);
    expect(serializedPayload).not.toContain("V2-BATCH-MATCH-EVIDENCE");
    expect(serializedPayload).not.toContain("card-hash-internal");
    expect(context.toolNames).toEqual([STAGED_CARD_BATCH_MATCH_TOOL_NAME]);
    expect(context.manifest).toMatchObject({
      stage: "match",
      batchId: "v2-match-batch-0001",
      enabledTools: [STAGED_CARD_BATCH_MATCH_TOOL_NAME]
    });
  });

  it("builds a full-template whole-card merge batch without evidence or internal hashes", () => {
    const templateFullText = "批量合并完整模板-V2";
    const secondCandidate = {
      ...candidate,
      candidateId: "candidate-internal-second",
      cardName: "韩立别名补充",
      cardMarkdown: "### 韩立别名补充\n\n- 经历：新增经历\n",
      evidence: [{ chapterTitle: "第596章", excerpt: "V2-MERGE-EVIDENCE-SECOND" }]
    };
    const thirdCandidate = {
      ...candidate,
      candidateId: "candidate-internal-third",
      cardName: "银月",
      cardMarkdown: "### 银月\n\n- 身份：器灵\n",
      evidence: [{ chapterTitle: "第597章", excerpt: "V2-MERGE-EVIDENCE-THIRD" }]
    };
    const context = buildWholeCardMergeBatchStageContextV2({
      batchId: "v2-merge-batch-0001",
      items: [
        {
          batchItemId: "v2-merge-item-han-li",
          candidates: [candidate, secondCandidate],
          matchedCards: [
            {
              ...indexCards[0]!,
              cardHash: "v2-private-card-hash-han-li",
              cardMarkdown: "### 韩立\n\n- 身份：旧身份\n"
            }
          ]
        },
        {
          batchItemId: "v2-merge-item-yin-yue",
          candidates: [thirdCandidate],
          matchedCards: [
            {
              cardId: "character:yin-yue:0001",
              cardName: "银月",
              summary: "与韩立同行的器灵。",
              cardHash: "v2-private-card-hash-yin-yue",
              cardMarkdown: "### 银月\n\n- 身份：旧器灵\n"
            }
          ]
        }
      ],
      templateFullText,
      summaryTargetChars: 200
    });

    const payload = userPayload(context) as {
      instruction?: { requiredBatchItemIds?: string[] };
      data?: {
        items?: Array<{
          batchItemId: string;
          candidates: Array<{ candidateId: string; cardMarkdown: string }>;
        }>;
      };
    };
    const serializedPayload = JSON.stringify(payload);
    expectFullTemplateOnlyInSystem(context, templateFullText);
    expect(payload.instruction?.requiredBatchItemIds).toEqual([
      "v2-merge-item-han-li",
      "v2-merge-item-yin-yue"
    ]);
    expect(payload.data?.items?.map((item) => item.batchItemId)).toEqual([
      "v2-merge-item-han-li",
      "v2-merge-item-yin-yue"
    ]);
    expect(payload.data?.items?.map((item) => item.candidates.map((item) => item.candidateId))).toEqual([
      [candidate.candidateId, secondCandidate.candidateId],
      [thirdCandidate.candidateId]
    ]);
    expect(payload.data?.items?.flatMap((item) => item.candidates.map((item) => item.cardMarkdown))).toEqual([
      candidate.cardMarkdown,
      secondCandidate.cardMarkdown,
      thirdCandidate.cardMarkdown
    ]);
    expect(hasKey(payload, "evidence")).toBe(false);
    expect(hasKey(payload, "cardHash")).toBe(false);
    expect(serializedPayload).not.toContain(candidate.evidence[0].excerpt);
    expect(serializedPayload).not.toContain("V2-MERGE-EVIDENCE-SECOND");
    expect(serializedPayload).not.toContain("V2-MERGE-EVIDENCE-THIRD");
    expect(serializedPayload).not.toContain("v2-private-card-hash-han-li");
    expect(serializedPayload).not.toContain("v2-private-card-hash-yin-yue");
    expect(context.toolNames).toEqual([STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME]);
    expect(context.manifest).toMatchObject({
      stage: "merge",
      mergeMode: "whole_card",
      batchId: "v2-merge-batch-0001",
      enabledTools: [STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME]
    });
  });

  it("keeps the v2 full-template System and manifest through a tool-call correction", () => {
    const templateFullText = "冻结合并模板\nCORRECTION_TEMPLATE_BODY\n  ";
    const original = buildWholeCardMergeStageContextV2({
      candidate,
      matchedCards: [{ ...indexCards[0]!, cardMarkdown: "### 韩立\n\n- 身份：旧身份\n" }],
      templateFullText,
      summaryTargetChars: 200
    });
    const corrected = buildToolCallCorrectionStageContext({
      previousContext: original,
      assistantContent: "错误地没有调用工具。",
      toolCalls: [],
      errorCode: "TOOL_CALL_MISSING",
      errorMessage: "merge must call one configured tool",
      parameterRules: { allowedTools: { skip_report_card_changes: { required: ["reason"] } } },
      budgetChars: 20_000
    });

    expect(system(corrected)).toBe(system(original));
    expectFullTemplateOnlyInSystem(corrected, templateFullText);
    expect(corrected.manifest).toMatchObject({
      promptContractVersion: "staged-prompt-v2",
      promptKind: "merge_whole_card",
      templateContentHash: original.manifest.templateContentHash,
      templateChars: original.manifest.templateChars,
      templatePlacement: "system_full_text",
      systemPromptHash: original.manifest.systemPromptHash
    });
    const userPayloads = corrected.messages
      .filter((message) => message.role === "user")
      .map((message) => JSON.parse(message.content) as Record<string, unknown>);
    expect(userPayloads).toHaveLength(2);
    for (const payload of userPayloads) {
      expect(payload).toMatchObject({
        protocolVersion: "staged-prompt-v2",
        instruction: expect.any(Object),
        data: expect.any(Object)
      });
    }
    expect(JSON.stringify(userPayloads[1])).toContain("TOOL_CALL_MISSING");
  });

  it("keeps all four template-free flows free of template content and independently routed", () => {
    const sentinel = "TEMPLATE-SENTINEL-MUST-NOT-APPEAR";
    const templateContexts = [
      buildExtractStageContextV2({
        chapterRange: "第1-10章",
        chapterTitles: ["第1章"],
        currentDate: "2026-08-10",
        templateFullText: sentinel,
        rawNovelText: "原文-A",
        summaryTargetChars: 80,
        outputContract: jsonContract
      }),
      buildWholeCardMergeStageContextV2({
        candidate,
        matchedCards: [{ ...indexCards[0]!, cardMarkdown: "### 韩立\n\n- 身份：旧身份\n" }],
        templateFullText: sentinel,
        summaryTargetChars: 80
      }),
      buildFieldBatchMergeStageContextV2({
        candidate,
        matchedCards: indexCards,
        fieldManifest: [
          {
            fieldId: "character:han-li:identity",
            targetCardId: "character:han-li:0001",
            fieldName: "身份",
            source: "existing" as const,
            charCount: 12,
            status: "pending"
          }
        ],
        completedBatches: [],
        batchId: "batch-0001",
        batchOrdinal: 0,
        totalBatchCount: 1,
        fields: [
          {
            fieldId: "character:han-li:identity",
            targetCardId: "character:han-li:0001",
            fieldName: "身份",
            source: "existing" as const,
            charCount: 12,
            status: "pending",
            fieldHash: "field-hash",
            content: "- 身份：旧身份"
          }
        ],
        templateFullText: sentinel,
        summaryTargetChars: 80
      })
    ];
    const contexts = [
      buildIndexStageContextV2({
        cards: [{ cardId: "card-1", cardName: "卡片", cardMarkdown: "### 卡片" }],
        summaryTargetChars: 80,
        outputContract: jsonContract
      }),
      buildIndexSummaryReevaluationStageContextV2({
        cardId: "card-1",
        cardName: "卡片",
        previousSummary: "旧摘要",
        candidateSummary: "候选摘要",
        summaryTargetChars: 80,
        outputContract: jsonContract
      }),
      buildMatchStageContextV2({ candidate, indexCards }),
      buildStructuredRepairStageContextV2({
        sourceStage: "extract",
        invalidOutput: "not-json",
        outputContract: jsonContract,
        validationErrors: ["invalid"],
        summaryTargetChars: 80
      })
    ];

    const matchBody = JSON.stringify(contexts[2]?.messages);
    expect(matchBody).toContain("matchedCardIds 只允许同一实体/同一正式卡身份");
    expect(matchBody).toContain("交易、因果等关系不得作为匹配");

    expect(contexts.map((context) => context.manifest.promptKind)).toEqual([
      "index_bootstrap",
      "index_summary_reevaluation",
      "match",
      "repair"
    ]);
    expect(
      new Set([...templateContexts, ...contexts].map((context) => context.manifest.systemPromptHash)).size
    ).toBe(7);
    for (const context of contexts) {
      expect(JSON.stringify(context.messages)).not.toContain(sentinel);
      expect(context.manifest.templatePlacement).toBeUndefined();
      expect(context.manifest.templateContentHash).toBeUndefined();
    }
  });
});
