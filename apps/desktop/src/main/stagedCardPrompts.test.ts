import { describe, expect, it } from "vitest";
import {
  STAGED_CARD_BATCH_MATCH_TOOL_NAME,
  STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME
} from "@novel-extractor/tools";
import {
  buildBatchMatchStageContext,
  buildExtractStageContext,
  buildFieldBatchMergeStageContext,
  buildIndexStageContext,
  buildIndexSummaryReevaluationStageContext,
  buildMatchStageContext,
  buildToolCallCorrectionStageContext,
  buildWholeCardMergeBatchStageContext,
  buildWholeCardMergeStageContext,
  decideMergeContextMode,
  parseStagedJsonResponse
} from "./stagedCardPrompts";

const RAW_NOVEL_SENTINEL = "十章原文专用标记-RAW-NOVEL";

const candidate = {
  candidateId: "candidate-0001",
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
    cardHash: "card-hash-1"
  },
  {
    cardId: "character:yin-yue:0001",
    cardName: "银月",
    summary: "与韩立同行的器灵。",
    cardHash: "card-hash-2"
  }
];

describe("staged card prompt contexts", () => {
  it("builds extract context with raw novel text and no tools or report/index content", () => {
    const context = buildExtractStageContext({
      bookId: "book-1",
      windowId: "591-600",
      chapterRange: "第591-600章",
      chapterTitles: ["第591章", "第600章"],
      currentDate: "2026-08-08",
      templateId: "character",
      outputFileName: "[报告]角色卡.md",
      promptProfile: "角色卡模板字段：身份、性格。",
      rawNovelText: RAW_NOVEL_SENTINEL,
      summaryTargetChars: 80
    });

    const body = JSON.stringify(context.messages);
    expect(body).toContain(RAW_NOVEL_SENTINEL);
    expect(body).toContain("角色卡模板字段");
    expect(body).toContain("应控制在 80 个 Unicode 字符以内");
    expect(body).not.toContain("reportHash");
    expect(body).not.toContain("card-index");
    expect(context.toolNames).toEqual([]);
    expect(context.manifest).toMatchObject({ stage: "extract", containsRawNovelText: true, enabledTools: [] });
  });

  it("builds index context from only one report card batch", () => {
    const context = buildIndexStageContext({
      outputFileName: "[报告]角色卡.md",
      reportHash: "report-hash",
      cards: [
        {
          cardId: "character:han-li:0001",
          cardName: "韩立",
          cardMarkdown: "### 韩立\n\n- 身份：修炼者\n"
        }
      ],
      summaryTargetChars: 80
    });

    const body = JSON.stringify(context.messages);
    expect(body).toContain("### 韩立");
    expect(body).toContain("应控制在 80 个 Unicode 字符以内");
    expect(body).not.toContain("cardHash");
    expect(body).not.toContain("card-hash-1");
    expect(body).not.toContain(RAW_NOVEL_SENTINEL);
    expect(context.toolNames).toEqual([]);
    expect(context.manifest).toMatchObject({ stage: "index", containsRawNovelText: false, enabledTools: [] });
  });

  it("builds match context with exactly one candidate and the complete target index", () => {
    const context = buildMatchStageContext({
      outputFileName: "[报告]角色卡.md",
      indexHash: "index-hash",
      candidate,
      indexCards
    });

    const body = context.messages.map((message) => message.content).join("\n");
    const payload = JSON.parse(context.messages[1]?.content ?? "{}") as {
      candidate?: { cardMarkdown?: string };
      indexCards?: Array<Record<string, unknown>>;
    };
    expect(payload.candidate?.cardMarkdown).toBe(candidate.cardMarkdown);
    expect(payload.indexCards).toEqual([
      {
        cardId: "character:han-li:0001",
        cardName: "韩立",
        summary: "谨慎务实，长期隐藏实力。"
      },
      {
        cardId: "character:yin-yue:0001",
        cardName: "银月",
        summary: "与韩立同行的器灵。"
      }
    ]);
    expect(body).toContain("character:han-li:0001");
    expect(body).toContain("character:yin-yue:0001");
    expect(body).not.toContain("cardHash");
    expect(body).not.toContain("card-hash-1");
    expect(body).not.toContain("card-hash-2");
    expect(body).not.toContain(candidate.evidence[0].excerpt);
    expect(body).not.toContain(RAW_NOVEL_SENTINEL);
    expect(body).toContain("submit_match_result");
    expect(body).toContain("不得用正文或 JSON 正文代替工具调用");
    expect(body).toContain("单纯提及、上下游、所属/包含、地点邻近、交易、因果");
    expect(body).toContain("不构成同一实体");
    expect(context.toolNames).toEqual(["submit_match_result"]);
    expect(context.manifest).toMatchObject({
      stage: "match",
      candidateId: candidate.candidateId,
      enabledTools: ["submit_match_result"]
    });
  });

  it("builds one batch match request containing every candidate and its own index pool", () => {
    const secondCandidate = {
      ...candidate,
      candidateId: "candidate-0002",
      cardName: "银月",
      cardMarkdown: "### 银月\n\n- 身份：器灵\n",
      evidence: [{ chapterTitle: "第596章", excerpt: "BATCH-MATCH-EVIDENCE-MUST-STAY-OUT" }]
    };
    const context = buildBatchMatchStageContext({
      outputFileName: "[报告]角色卡.md",
      indexHash: "batch-index-hash",
      batchId: "match-batch-0001",
      items: [
        { candidate, indexCards: [indexCards[0]!] },
        { candidate: secondCandidate, indexCards: [indexCards[1]!] }
      ]
    });

    const body = context.messages.map((message) => message.content).join("\n");
    const payload = JSON.parse(context.messages[1]?.content ?? "{}") as {
      items?: Array<{
        candidate: { candidateId: string; cardMarkdown: string };
        indexCards: Array<{ cardId: string }>;
      }>;
    };
    expect(payload.items?.map((item) => item.candidate.candidateId)).toEqual([
      candidate.candidateId,
      secondCandidate.candidateId
    ]);
    expect(payload.items?.map((item) => item.candidate.cardMarkdown)).toEqual([
      candidate.cardMarkdown,
      secondCandidate.cardMarkdown
    ]);
    expect(payload.items?.map((item) => item.indexCards.map((card) => card.cardId))).toEqual([
      [indexCards[0]!.cardId],
      [indexCards[1]!.cardId]
    ]);
    expect(body).not.toContain(candidate.evidence[0].excerpt);
    expect(body).not.toContain("BATCH-MATCH-EVIDENCE-MUST-STAY-OUT");
    expect(body).not.toContain("card-hash-1");
    expect(body).not.toContain("card-hash-2");
    expect(context.toolNames).toEqual([STAGED_CARD_BATCH_MATCH_TOOL_NAME]);
    expect(context.manifest).toMatchObject({
      stage: "match",
      batchId: "match-batch-0001",
      enabledTools: [STAGED_CARD_BATCH_MATCH_TOOL_NAME]
    });
  });

  it("keeps the v1 missing-tool correction payload on the legacy shape", () => {
    const previousContext = buildMatchStageContext({
      outputFileName: "[报告]角色卡.md",
      indexHash: "index-hash",
      candidate,
      indexCards
    });
    const corrected = buildToolCallCorrectionStageContext({
      previousContext,
      assistantContent: "错误地没有调用工具。",
      toolCalls: [],
      errorCode: "TOOL_CALL_MISSING",
      errorMessage: "match must call one configured tool",
      parameterRules: { allowedTools: ["submit_match_result"] }
    });

    const correctionPayload = JSON.parse(corrected.messages.at(-1)?.content ?? "{}") as {
      ok?: boolean;
      errorCode?: string;
      protocolVersion?: string;
      data?: unknown;
    };
    expect(correctionPayload).toMatchObject({
      ok: false,
      errorCode: "TOOL_CALL_MISSING"
    });
    expect(correctionPayload.protocolVersion).toBeUndefined();
    expect(correctionPayload.data).toBeUndefined();
  });

  it("builds whole-card merge context with host-bound metadata and dedicated apply-or-skip tools", () => {
    const context = buildWholeCardMergeStageContext({
      outputFileName: "[报告]角色卡.md",
      reportHash: "report-hash",
      indexHash: "index-hash",
      candidate: {
        ...candidate,
        cardName: "韩立候选补充",
        cardMarkdown: "### 韩立候选补充\n\n- 身份：修炼者\n"
      },
      matchedCards: [
        { ...indexCards[0], cardMarkdown: "### 韩立\n\n- 身份：旧身份\n" },
        { ...indexCards[1], cardMarkdown: "### 银月\n\n- 关系：旧关系\n" }
      ],
      templateRules: "保留仍有效旧事实，并用当前证据补充。",
      summaryTargetChars: 200
    });

    const body = JSON.stringify(context.messages);
    const systemPrompt = context.messages[0]?.content ?? "";
    const payload = JSON.parse(context.messages[1]?.content ?? "{}") as {
      candidate?: { cardName?: string };
      protectedCardTitles?: Array<{ targetCardId: string; exactTitle: string }>;
    };
    expect(payload.candidate?.cardName).toBe("韩立候选补充");
    expect(payload.protectedCardTitles).toEqual([
      { targetCardId: "character:han-li:0001", exactTitle: "韩立" },
      { targetCardId: "character:yin-yue:0001", exactTitle: "银月" }
    ]);
    expect(systemPrompt).toContain("protectedCardTitles");
    expect(systemPrompt).toContain("targetCardId 与 exactTitle 的唯一精确映射");
    expect(systemPrompt).toContain("不得用 candidate.cardName 覆盖");
    expect(systemPrompt).toContain("whole_card 返回的完整卡片标题必须与 exactTitle 完全一致");
    expect(systemPrompt).toContain("同一实体/同一正式卡身份");
    expect(systemPrompt).toContain("关系卡不是合法目标");
    expect(body).toContain("旧身份");
    expect(body).toContain("旧关系");
    expect(body).toContain(candidate.evidence[0].excerpt);
    expect(body).not.toContain(RAW_NOVEL_SENTINEL);
    expect(body).not.toContain("report-hash");
    expect(body).not.toContain("index-hash");
    expect(body).not.toContain("card-hash-1");
    expect(body).not.toContain(candidate.candidateId);
    expect(body).toContain("只有实际发生变更时才提交变化摘要");
    expect(body).toContain("变化摘要均应控制在 200 个 Unicode 字符以内");
    expect(body).toContain("apply_whole_card_changes");
    expect(body).toContain("skip_report_card_changes");
    expect(context.toolNames).toEqual(["apply_whole_card_changes", "skip_report_card_changes", "reject_report_card_match"]);
    expect(context.manifest).toMatchObject({
      stage: "merge",
      mergeMode: "whole_card",
      candidateId: candidate.candidateId,
      enabledTools: ["apply_whole_card_changes", "skip_report_card_changes", "reject_report_card_match"]
    });
  });

  it("builds one whole-card merge batch with every batch item and candidate", () => {
    const relatedCandidate = {
      ...candidate,
      candidateId: "candidate-0002",
      cardName: "韩立别名补充",
      cardMarkdown: "### 韩立别名补充\n\n- 经历：新增经历\n"
    };
    const thirdCandidate = {
      ...candidate,
      candidateId: "candidate-0003",
      cardName: "银月",
      cardMarkdown: "### 银月\n\n- 身份：器灵\n"
    };
    const context = buildWholeCardMergeBatchStageContext({
      outputFileName: "[报告]角色卡.md",
      reportHash: "batch-report-hash",
      indexHash: "batch-index-hash",
      batchId: "merge-batch-0001",
      items: [
        {
          batchItemId: "merge-item-han-li",
          candidates: [candidate, relatedCandidate],
          matchedCards: [
            { ...indexCards[0]!, cardMarkdown: "### 韩立\n\n- 身份：旧身份\n" }
          ]
        },
        {
          batchItemId: "merge-item-yin-yue",
          candidates: [thirdCandidate],
          matchedCards: [
            { ...indexCards[1]!, cardMarkdown: "### 银月\n\n- 身份：旧器灵\n" }
          ]
        }
      ],
      templateRules: "保留旧事实并批量合并。",
      summaryTargetChars: 200
    });

    const payload = JSON.parse(context.messages[1]?.content ?? "{}") as {
      items?: Array<{
        batchItemId: string;
        candidates: Array<{ candidateId: string; cardMarkdown: string }>;
        matchedCards: Array<Record<string, unknown>>;
      }>;
    };
    expect(payload.items?.map((item) => item.batchItemId)).toEqual([
      "merge-item-han-li",
      "merge-item-yin-yue"
    ]);
    expect(payload.items?.map((item) => item.candidates.map((item) => item.candidateId))).toEqual([
      [candidate.candidateId, relatedCandidate.candidateId],
      [thirdCandidate.candidateId]
    ]);
    expect(payload.items?.flatMap((item) => item.candidates.map((item) => item.cardMarkdown))).toEqual([
      candidate.cardMarkdown,
      relatedCandidate.cardMarkdown,
      thirdCandidate.cardMarkdown
    ]);
    expect(payload.items?.flatMap((item) => item.matchedCards)).toEqual([
      {
        cardId: indexCards[0]!.cardId,
        cardName: indexCards[0]!.cardName,
        summary: indexCards[0]!.summary,
        cardMarkdown: "### 韩立\n\n- 身份：旧身份\n"
      },
      {
        cardId: indexCards[1]!.cardId,
        cardName: indexCards[1]!.cardName,
        summary: indexCards[1]!.summary,
        cardMarkdown: "### 银月\n\n- 身份：旧器灵\n"
      }
    ]);
    expect(context.toolNames).toEqual([STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME]);
    expect(context.manifest).toMatchObject({
      stage: "merge",
      mergeMode: "whole_card",
      batchId: "merge-batch-0001",
      enabledTools: [STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME]
    });
  });

  it("builds field batches with one candidate, a complete manifest, and only current field bodies", () => {
    const fieldManifest = [
      {
        fieldId: "character:han-li:identity",
        targetCardId: "character:han-li:0001",
        fieldName: "身份",
        source: "existing" as const,
        charCount: 12,
        status: "pending" as const
      },
      {
        fieldId: "character:han-li:relation",
        targetCardId: "character:han-li:0001",
        fieldName: "关系",
        source: "existing" as const,
        charCount: 12,
        status: "pending" as const
      }
    ];
    const common = {
      outputFileName: "[报告]角色卡.md",
      reportHash: "report-hash",
      indexHash: "index-hash",
      candidate,
      matchedCards: indexCards,
      fieldManifest,
      completedBatches: [],
      totalBatchCount: 2,
      templateRules: "只修改当前允许字段。",
      summaryTargetChars: 200
    };
    const first = buildFieldBatchMergeStageContext({
      ...common,
      batchId: "batch-0001",
      batchOrdinal: 0,
      fields: [
        {
          ...fieldManifest[0],
          fieldHash: "field-hash-1",
          content: "- 身份：旧身份正文-ONLY-FIRST"
        }
      ]
    });
    const second = buildFieldBatchMergeStageContext({
      ...common,
      batchId: "batch-0002",
      batchOrdinal: 1,
      fields: [
        {
          ...fieldManifest[1],
          fieldHash: "field-hash-2",
          content: "- 关系：旧关系正文-ONLY-SECOND"
        }
      ]
    });

    const firstBody = first.messages.map((message) => message.content).join("\n");
    const secondBody = second.messages.map((message) => message.content).join("\n");
    const firstPayload = JSON.parse(first.messages[1]?.content ?? "{}") as {
      candidate?: { cardMarkdown?: string };
      protectedCardTitles?: Array<{ targetCardId: string; exactTitle: string }>;
    };
    const secondPayload = JSON.parse(second.messages[1]?.content ?? "{}") as {
      candidate?: { cardMarkdown?: string };
      protectedCardTitles?: Array<{ targetCardId: string; exactTitle: string }>;
    };
    expect(firstPayload.candidate?.cardMarkdown).toBe(candidate.cardMarkdown);
    expect(secondPayload.candidate?.cardMarkdown).toBe(candidate.cardMarkdown);
    expect(firstPayload.protectedCardTitles).toEqual([
      { targetCardId: "character:han-li:0001", exactTitle: "韩立" },
      { targetCardId: "character:yin-yue:0001", exactTitle: "银月" }
    ]);
    expect(secondPayload.protectedCardTitles).toEqual(firstPayload.protectedCardTitles);
    expect(first.messages[0]?.content).toContain("field_batch 不得重建或修改卡片标题");
    expect(first.messages[0]?.content).toContain("不得同义改写、纠正或引入错别字");
    expect(firstBody).toContain("character:han-li:relation");
    expect(firstBody).toContain("ONLY-FIRST");
    expect(firstBody).not.toContain("ONLY-SECOND");
    expect(secondBody).toContain("ONLY-SECOND");
    expect(secondBody).not.toContain("ONLY-FIRST");
    expect(firstBody).not.toContain("report-hash");
    expect(firstBody).not.toContain("index-hash");
    expect(firstBody).not.toContain("field-hash-1");
    expect(firstBody).toContain("操作类型、字段名、批次边界和 Hash 由宿主");
    expect(first.toolNames).toEqual(["apply_field_batch_changes", "skip_report_card_changes", "reject_report_card_match"]);
    expect(first.manifest).toMatchObject({ stage: "merge", mergeMode: "field_batch", batchId: "batch-0001" });
  });

  it("selects whole-card or field-batch mode from the unified interaction limit", () => {
    expect(
      decideMergeContextMode({
        wholeCardInteractionChars: 30_000,
        maxInteractionChars: 20_000
      })
    ).toEqual({ mode: "field_batch", reason: "model_interaction_budget" });

    expect(
      decideMergeContextMode({
        wholeCardInteractionChars: 19_999,
        maxInteractionChars: 20_000
      })
    ).toEqual({ mode: "whole_card" });
  });

  it("passes the candidate intermediate summary into final field-summary re-evaluation without a full card", () => {
    const context = buildIndexSummaryReevaluationStageContext({
      outputFileName: "[报告]角色卡.md",
      reportHash: "report-hash",
      cardId: "character:han-li:0001",
      cardName: "韩立",
      previousSummary: "旧的一句话摘要。",
      candidateSummary: "候选中间摘要-ONLY-SUMMARY",
      cardChangeSummaries: [{ batchId: "batch-0001", summary: "身份字段已更新。" }],
      summaryTargetChars: 80
    });

    const body = context.messages.map((message) => message.content).join("\n");
    const payload = JSON.parse(context.messages[1]?.content ?? "{}") as { candidateSummary?: string };
    expect(payload.candidateSummary).toBe("候选中间摘要-ONLY-SUMMARY");
    expect(body).not.toContain("cardHash");
    expect(body).not.toContain(candidate.cardMarkdown);
    expect(body).not.toContain(RAW_NOVEL_SENTINEL);
  });
});

describe("parseStagedJsonResponse", () => {
  it("parses JSON after a model reasoning block and markdown fence", () => {
    expect(
      parseStagedJsonResponse(`
<think>Analyze the requested summaries before returning them.</think>

\`\`\`json
{"summaries":[{"cardId":"card-1","summary":"摘要"}]}
\`\`\`
`)
    ).toEqual({ summaries: [{ cardId: "card-1", summary: "摘要" }] });
  });

  it("ignores fenced examples inside reasoning and parses only the final JSON", () => {
    expect(
      parseStagedJsonResponse(`
<think>
The invalid output contains this example:
Remove the literal \`<think>...</think>\` wrapper before parsing.
\`\`\`json
{"summaries":[{"cardId":"wrong","summary":"错误示例"}]}
\`\`\`
Return the corrected output next.
</think>
\`\`\`json
{"summaries":[{"cardId":"card-1","summary":"最终摘要"}]}
\`\`\`
`)
    ).toEqual({ summaries: [{ cardId: "card-1", summary: "最终摘要" }] });
  });

  it("uses raw JSON after the actual closing reasoning tag when reasoning mentions a literal closing tag", () => {
    expect(
      parseStagedJsonResponse(`
<think>
The fix is to remove the literal \`<think>...</think>\` block.
The validation error also quoted an unmatched \`\`\`json delimiter.
</think>
{"summaries":[{"cardId":"card-1","summary":"含\\\"引号\\\"的最终摘要"}]}
`)
    ).toEqual({ summaries: [{ cardId: "card-1", summary: '含"引号"的最终摘要' }] });
  });

  it("accepts raw JSON after an orphan namespaced reasoning closing tag", () => {
    expect(
      parseStagedJsonResponse(
        '</mm:think>\n{"summaries":[{"cardId":"card-1","summary":"最终摘要"}]}'
      )
    ).toEqual({ summaries: [{ cardId: "card-1", summary: "最终摘要" }] });
  });

  it("does not remove think-like text from otherwise valid JSON", () => {
    expect(parseStagedJsonResponse('{"summary":"保留 <think>原样</think> 文本"}')).toEqual({
      summary: "保留 <think>原样</think> 文本"
    });
  });

  it("still rejects content without a valid JSON payload", () => {
    expect(() => parseStagedJsonResponse("<think>only reasoning</think>")).toThrow(
      "STAGED_RESPONSE_INVALID_JSON"
    );
  });
});
