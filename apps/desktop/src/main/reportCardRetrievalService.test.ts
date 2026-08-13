import { describe, expect, it } from "vitest";
import { getDefaultConfig } from "@novel-extractor/config";
import type { EmbeddingClient } from "@novel-extractor/llm";
import { parseReportCards } from "@novel-extractor/tools";
import type { ReportCardIndex } from "./reportCardIndex";
import { buildReportCardRetrievalDocuments } from "./reportCardRetrievalIndex";
import {
  createEmbeddingReportCardRetrievalEngine,
  retrieveReportCardCandidates,
  type ReportCardRetrievalPolicy
} from "./reportCardRetrievalService";

const reportRelativePath = "assets/books/book-1/reports/objects.md";
const reportContent = [
  "### 青鲤舌剑（青鲤剑）",
  "",
  "- 类型：法宝",
  "- 持有者：韩立",
  "",
  "### 乌煞魔杀阵",
  "",
  "- 类型：复合阵法",
  "- 组件：玄水、月珠与金乌城墙",
  "",
  "### 金乌城墙",
  "",
  "- 类型：阵法组件",
  ""
].join("\n");

function fixture() {
  const parsed = parseReportCards({ content: reportContent, reportRelativePath });
  const index: ReportCardIndex = {
    version: 1,
    bookId: "book-1",
    reportIdentity: "report-objects",
    templateId: "template-objects",
    outputFileName: "objects.md",
    reportHash: parsed.reportHash,
    updatedAt: "2026-08-12T00:00:00.000Z",
    cards: parsed.cards.map((card) => ({
      cardId: card.cardId,
      ordinal: card.ordinal,
      cardName: card.cardName,
      summary: `${card.cardName}摘要`,
      cardHash: card.cardHash,
      boundaryProfile: card.boundaryProfile
    }))
  };
  const documents = buildReportCardRetrievalDocuments({
    reportIdentity: "report-objects",
    reportRelativePath,
    reportContent,
    index,
    policyHash: "policy-a"
  });
  const defaults = getDefaultConfig().stagedCardFlowDefaults.cardRetrieval;
  const policy: ReportCardRetrievalPolicy = {
    mode: "hybrid",
    policyHash: "policy-a",
    pool: { ...defaults.pool, minCandidates: 1, maxCandidates: 2 },
    fallback: defaults.fallback,
    channels: {
      ...defaults.channels,
      relationship: { ...defaults.channels.relationship, enabled: false }
    }
  };
  return { index, documents, policy };
}

describe("report-card retrieval service", () => {
  it("adds semantic cosine recall through an injected embedding client and reuses document vectors", async () => {
    const { index, documents, policy } = fixture();
    const calls: string[][] = [];
    const embeddingClient: EmbeddingClient = {
      identity: {
        providerKind: "test",
        providerId: "test",
        model: "test",
        dimensions: 2,
        normalized: false
      },
      async embed(texts) {
        calls.push([...texts]);
        return {
          identity: this.identity,
          vectors: texts.map((text) =>
            text.includes("乌煞魔杀阵") || text.includes("复合防御系统") ? [1, 0] : [0, 1]
          ),
          requestCount: 1
        };
      }
    };
    const engine = createEmbeddingReportCardRetrievalEngine({ embeddingClient });
    const semanticPolicy: ReportCardRetrievalPolicy = {
      ...policy,
      pool: { ...policy.pool, minCandidates: 1, maxCandidates: 1 },
      channels: {
        ...policy.channels,
        exactName: { ...policy.channels.exactName, enabled: false },
        alias: { ...policy.channels.alias, enabled: false },
        mention: { ...policy.channels.mention, enabled: false },
        lexical: { ...policy.channels.lexical, enabled: false },
        relationship: { ...policy.channels.relationship, enabled: false },
        semantic: {
          ...policy.channels.semantic,
          enabled: true,
          providerId: "test",
          model: "test",
          dimensions: 2,
          limit: 2,
          minSimilarity: 0.5
        }
      }
    };
    const retrieve = () => retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-semantic-vector",
        cardName: "新系统",
        summary: "复合防御系统",
        cardMarkdown: "### 新系统\n\n复合防御系统"
      },
      policy: semanticPolicy,
      engine,
      now: () => "2026-08-12T00:00:00.000Z"
    });

    await expect(retrieve()).resolves.toMatchObject({
      effectiveSource: "retrieved_pool",
      cards: [expect.objectContaining({ cardName: "乌煞魔杀阵" })]
    });
    await retrieve();
    expect(calls[0]).toHaveLength(documents.length + 1);
    expect(calls[1]).toHaveLength(1);
  });

  it("does not cache vectors from an invalid embedding response", async () => {
    const { index, documents, policy } = fixture();
    const calls: string[][] = [];
    let attempt = 0;
    const embeddingClient: EmbeddingClient = {
      identity: {
        providerKind: "test",
        providerId: "test",
        model: "test",
        dimensions: 2,
        normalized: false
      },
      async embed(texts) {
        calls.push([...texts]);
        attempt += 1;
        return {
          identity: this.identity,
          vectors:
            attempt === 1
              ? texts.map(() => [1, 0, 0])
              : texts.map((text) => text.includes("乌煞魔杀阵") ? [1, 0] : [0, 1]),
          requestCount: 1
        };
      }
    };
    const semanticPolicy: ReportCardRetrievalPolicy = {
      ...policy,
      pool: { ...policy.pool, minCandidates: 1, maxCandidates: 1 },
      channels: {
        ...policy.channels,
        exactName: { ...policy.channels.exactName, enabled: false },
        alias: { ...policy.channels.alias, enabled: false },
        mention: { ...policy.channels.mention, enabled: false },
        lexical: { ...policy.channels.lexical, enabled: false },
        relationship: { ...policy.channels.relationship, enabled: false },
        semantic: {
          ...policy.channels.semantic,
          enabled: true,
          providerId: "test",
          model: "test",
          dimensions: 2,
          limit: 2,
          minSimilarity: -1
        }
      }
    };
    const engine = createEmbeddingReportCardRetrievalEngine({ embeddingClient });
    const retrieve = () => retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-semantic-invalid-response",
        cardName: "新系统",
        summary: "复合防御系统",
        cardMarkdown: "### 新系统\n"
      },
      policy: semanticPolicy,
      engine,
      now: () => "2026-08-12T00:00:00.000Z"
    });

    await expect(retrieve()).resolves.toMatchObject({
      effectiveSource: "full_index",
      fallbackReason: "retrieval_engine_error"
    });
    await expect(retrieve()).resolves.toMatchObject({ effectiveSource: "retrieved_pool" });
    expect(calls[0]).toHaveLength(documents.length + 1);
    expect(calls[1]).toHaveLength(documents.length + 1);
  });

  it("checks cancellation after an embedding client that ignores its signal", async () => {
    const { documents, policy } = fixture();
    const controller = new AbortController();
    const cancellation = new Error("cancelled after provider response");
    const embeddingClient: EmbeddingClient = {
      identity: {
        providerKind: "test",
        providerId: "test",
        model: "test",
        dimensions: 2,
        normalized: false
      },
      async embed(texts) {
        controller.abort(cancellation);
        return {
          identity: this.identity,
          vectors: texts.map(() => [1, 0]),
          requestCount: 1
        };
      }
    };
    const semanticPolicy: ReportCardRetrievalPolicy = {
      ...policy,
      channels: {
        ...policy.channels,
        relationship: { ...policy.channels.relationship, enabled: false },
        semantic: {
          ...policy.channels.semantic,
          enabled: true,
          providerId: "test",
          model: "test",
          dimensions: 2
        }
      }
    };
    const engine = createEmbeddingReportCardRetrievalEngine({ embeddingClient });

    await expect(engine.retrieve({
      documents,
      query: {
        candidateId: "candidate-abort",
        identityTexts: [],
        mentionText: "",
        lexicalText: "",
        embeddingTexts: ["查询"],
        relationKeys: [],
        excludedCardIds: []
      },
      policy: semanticPolicy,
      signal: controller.signal
    })).rejects.toBe(cancellation);
  });

  it("recalls a system card through a configured component edge in shadow-safe core retrieval", async () => {
    const { index, policy } = fixture();
    const relationship = {
      ...policy.channels.relationship,
      enabled: true
    };
    const documents = buildReportCardRetrievalDocuments({
      reportIdentity: "report-objects",
      reportRelativePath,
      reportContent,
      index,
      policyHash: "policy-a",
      relationshipPolicy: relationship
    });
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-component",
        cardName: "金乌城墙",
        summary: "补充城墙组件信息",
        cardMarkdown: "### 金乌城墙\n\n- 类型：阵法组件\n"
      },
      policy: {
        ...policy,
        mode: "shadow",
        channels: {
          ...policy.channels,
          exactName: { ...policy.channels.exactName, enabled: false },
          alias: { ...policy.channels.alias, enabled: false },
          mention: { ...policy.channels.mention, enabled: false },
          lexical: { ...policy.channels.lexical, enabled: false },
          relationship
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result.cards.map((card) => card.cardName)).toContain("乌煞魔杀阵");
    expect(result.trace.channelResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ channel: "relation" })
      ])
    );
  });

  it("uses the retrieved pool when relationship recall is enabled in hybrid mode", async () => {
    const { index, documents, policy } = fixture();
    const excludedCardId = index.cards[0]!.cardId;
    const targetCard = index.cards[2]!;
    let engineCalls = 0;
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-hybrid-relation-guard",
        cardName: "金乌城墙",
        summary: "补充城墙组件信息",
        cardMarkdown: "### 金乌城墙\n"
      },
      policy: {
        ...policy,
        channels: {
          ...policy.channels,
          relationship: { ...policy.channels.relationship, enabled: true }
        }
      },
      excludedCardIds: [excludedCardId],
      engine: {
        async retrieve({ policy: effectivePolicy }) {
          engineCalls += 1;
          expect(effectivePolicy.channels.relationship.enabled).toBe(true);
          return {
            available: true,
            candidates: [{ cardId: targetCard.cardId, score: 1 }],
            auxiliaryCandidates: [{ cardId: targetCard.cardId, score: 1 }],
            channelResults: [{
              channel: "relation",
              cardIds: [targetCard.cardId],
              ranks: [1]
            }]
          };
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result.effectiveSource).toBe("retrieved_pool");
    expect(result.cards).toEqual([
      expect.objectContaining({ cardId: targetCard.cardId, cardName: "金乌城墙" })
    ]);
    expect(result.cards.map((card) => card.cardId)).not.toContain(excludedCardId);
    expect(result.fallbackReason).toBeUndefined();
    expect(result.trace.selectedCardIds).toEqual([targetCard.cardId]);
    expect(result.trace.effectiveInputCardIds).toEqual([targetCard.cardId]);
    expect(engineCalls).toBe(1);
  });

  it("returns the full index before touching invalid pool policy, query adapters, or engines", async () => {
    const { index, documents, policy } = fixture();
    let queryCalls = 0;
    let engineCalls = 0;
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-full-index",
        cardName: "任意候选",
        summary: "摘要",
        cardMarkdown: "### 任意候选\n"
      },
      policy: {
        ...policy,
        mode: "full_index",
        pool: { ...policy.pool, minCandidates: 10, maxCandidates: 1 }
      },
      queryAdapter: {
        buildQuery() {
          queryCalls += 1;
          throw new Error("must not build a retrieval query");
        }
      },
      engine: {
        async retrieve() {
          engineCalls += 1;
          throw new Error("must not invoke retrieval");
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result.cards).toHaveLength(index.cards.length);
    expect(result.effectiveSource).toBe("full_index");
    expect(result.trace.effectiveInputCardIds).toEqual(index.cards.map((card) => card.cardId));
    expect(queryCalls).toBe(0);
    expect(engineCalls).toBe(0);
  });

  it("uses the shared deterministic core in hybrid mode and filters rejected cards before recall", async () => {
    const { index, documents, policy } = fixture();
    const target = index.cards[0]!;
    const selected = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-1",
        cardName: "青鲤剑",
        summary: "补充青鲤剑的新持有者",
        cardMarkdown: "### 青鲤剑\n\n- 持有者：新主人\n"
      },
      policy,
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(selected.effectiveSource).toBe("retrieved_pool");
    expect(selected.cards.map((card) => card.cardId)).toContain(target.cardId);
    expect(selected.trace.retainedReasons[target.cardId]).toContain("alias");

    const excluded = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-1",
        cardName: "青鲤剑",
        summary: "补充青鲤剑的新持有者",
        cardMarkdown: "### 青鲤剑\n"
      },
      excludedCardIds: [target.cardId],
      policy,
      now: () => "2026-08-12T00:00:00.000Z"
    });
    expect(excluded.cards.map((card) => card.cardId)).not.toContain(target.cardId);
    expect(excluded.trace.excludedCardIds).toEqual([target.cardId]);
  });

  it("returns full cards plus shadow IDs in shadow mode without changing the LLM input", async () => {
    const { index, documents, policy } = fixture();
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-2",
        cardName: "乌煞魔杀阵",
        summary: "补充阵法组件",
        cardMarkdown: "### 乌煞魔杀阵\n\n- 组件：月珠\n"
      },
      policy: { ...policy, mode: "shadow" },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result.requestedMode).toBe("shadow");
    expect(result.effectiveSource).toBe("full_index");
    expect(result.cards).toHaveLength(index.cards.length);
    expect(result.shadowSelectedIds).toContain(index.cards[1]!.cardId);
    expect(result.trace.selectedCount).toBeLessThanOrEqual(policy.pool.maxCandidates);
  });

  it("uses the bounded expansion area for baseline results after an adaptive cutoff", async () => {
    const { index, documents, policy } = fixture();
    const baselineId = index.cards[0]!.cardId;
    const tailId = index.cards[1]!.cardId;
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-baseline-tail",
        cardName: "新对象",
        summary: "摘要",
        cardMarkdown: "### 新对象\n"
      },
      policy: {
        ...policy,
        mode: "shadow",
        pool: {
          ...policy.pool,
          minCandidates: 1,
          maxCandidates: 2,
          relativeScoreFloor: 0.75,
          maxAdditionalCandidates: 1
        }
      },
      engine: {
        async retrieve() {
          return {
            available: true,
            candidates: [
              { cardId: baselineId, score: 1 },
              { cardId: tailId, score: 0.5 }
            ],
            auxiliaryCandidates: [{ cardId: tailId, score: 0.5 }],
            channelResults: [{ channel: "lexical", cardIds: [baselineId, tailId], ranks: [1, 2] }]
          };
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result.trace.baselineSelectedCardIds).toEqual([baselineId]);
    expect(result.trace.expansionSelectedCardIds).toEqual([tailId]);
    expect(result.trace.selectedCardIds).toEqual([baselineId, tailId]);
  });

  it("appends auxiliary results without displacing or reordering the baseline pool", async () => {
    const { index, documents, policy } = fixture();
    const baselineId = index.cards[0]!.cardId;
    const auxiliaryId = index.cards[1]!.cardId;
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-monotonic-expansion",
        cardName: "新对象",
        summary: "摘要",
        cardMarkdown: "### 新对象\n"
      },
      policy: {
        ...policy,
        mode: "shadow",
        pool: {
          ...policy.pool,
          minCandidates: 1,
          maxCandidates: 2,
          maxAdditionalCandidates: 1
        },
        channels: {
          ...policy.channels,
          relationship: { ...policy.channels.relationship, enabled: true }
        }
      },
      engine: {
        async retrieve() {
          return {
            available: true,
            candidates: [{ cardId: baselineId, score: 0.01 }],
            auxiliaryCandidates: [{ cardId: auxiliaryId, score: 100 }],
            channelResults: [
              { channel: "lexical", cardIds: [baselineId], ranks: [1] },
              { channel: "relation", cardIds: [auxiliaryId], ranks: [1] }
            ]
          };
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result.trace.baselineSelectedCardIds).toEqual([baselineId]);
    expect(result.trace.expansionSelectedCardIds).toEqual([auxiliaryId]);
    expect(result.trace.selectedCardIds).toEqual([baselineId, auxiliaryId]);
    expect(result.shadowSelectedIds).toEqual([baselineId, auxiliaryId]);
    expect(result.cards).toHaveLength(index.cards.length);
  });

  it("keeps shadow retrieval failures diagnostic even when onUnavailable is fail", async () => {
    const { index, documents, policy } = fixture();
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-shadow-failure",
        cardName: "新阵法",
        summary: "摘要",
        cardMarkdown: "### 新阵法\n"
      },
      policy: {
        ...policy,
        mode: "shadow",
        fallback: { ...policy.fallback, onUnavailable: "fail" }
      },
      engine: {
        async retrieve() {
          throw new Error("diagnostic engine failed");
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result.cards).toHaveLength(index.cards.length);
    expect(result).toMatchObject({
      effectiveSource: "full_index",
      fallbackReason: "retrieval_engine_error"
    });
    expect(result.trace.effectiveInputCardIds).toEqual(index.cards.map((card) => card.cardId));
    expect(result.trace.selectedCardIds).toEqual([]);
  });

  it("propagates cancellation instead of disguising it as a retrieval fallback", async () => {
    const { index, documents, policy } = fixture();
    const controller = new AbortController();
    const cancellation = new Error("job cancelled during embedding");
    controller.abort(cancellation);

    await expect(
      retrieveReportCardCandidates({
        reportIdentity: "report-objects",
        index,
        documents,
        candidate: {
          candidateId: "candidate-aborted-retrieval",
          cardName: "新阵法",
          summary: "摘要",
          cardMarkdown: "### 新阵法\n"
        },
        policy: { ...policy, mode: "shadow" },
        signal: controller.signal,
        engine: {
          async retrieve() {
            throw cancellation;
          }
        },
        now: () => "2026-08-12T00:00:00.000Z"
      })
    ).rejects.toBe(cancellation);
  });

  it.each([
    {
      label: "duplicate IDs",
      candidates: [
        { cardId: "TARGET", score: 1 },
        { cardId: "TARGET", score: 0.5 }
      ]
    },
    { label: "NaN score", candidates: [{ cardId: "TARGET", score: Number.NaN }] },
    {
      label: "unknown retained reason",
      candidates: [{ cardId: "TARGET", score: 1, retainedReasons: ["semantic"] }]
    }
  ])("falls back safely for injected engine output with $label", async ({ candidates }) => {
    const { index, documents, policy } = fixture();
    const targetId = index.cards[0]!.cardId;
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-invalid-engine",
        cardName: "青鲤剑",
        summary: "摘要",
        cardMarkdown: "### 青鲤剑\n"
      },
      policy,
      engine: {
        async retrieve() {
          return {
            available: true,
            candidates: candidates.map((candidate) => ({
              ...candidate,
              cardId: candidate.cardId === "TARGET" ? targetId : candidate.cardId
            })) as never,
            channelResults: []
          };
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result).toMatchObject({
      effectiveSource: "full_index",
      fallbackReason: "invalid_candidate_pool"
    });
    expect(result.trace.selectedCardIds).toEqual([]);
  });

  it("rejects unknown injected channel names before they reach diagnostics", async () => {
    const { index, documents, policy } = fixture();
    const targetId = index.cards[0]!.cardId;
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-invalid-channel",
        cardName: "青鲤剑",
        summary: "摘要",
        cardMarkdown: "### 青鲤剑\n"
      },
      policy,
      engine: {
        async retrieve() {
          return {
            available: true,
            candidates: [{ cardId: targetId, score: 1 }],
            channelResults: [{
              channel: "semantic-secret-provider-output",
              cardIds: [targetId],
              ranks: [1]
            }]
          };
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result.fallbackReason).toBe("invalid_candidate_pool");
    expect(result.trace.channelResults).toEqual([]);
    expect(JSON.stringify(result.trace)).not.toContain("secret-provider-output");
  });

  it("raises a dedicated typed error when retained candidates exceed the hard pool budget", async () => {
    const { index, documents, policy } = fixture();
    await expect(
      retrieveReportCardCandidates({
        reportIdentity: "report-objects",
        index,
        documents,
        candidate: {
          candidateId: "candidate-over-budget",
          cardName: "青鲤剑",
          summary: "摘要",
          cardMarkdown: "### 青鲤剑\n"
        },
        policy: { ...policy, pool: { ...policy.pool, maxSerializedChars: 1 } },
        engine: {
          async retrieve() {
            return {
              available: true,
              candidates: [{
                cardId: index.cards[0]!.cardId,
                score: 1,
                retainedReasons: ["exact_name"]
              }],
              channelResults: []
            };
          }
        },
        now: () => "2026-08-12T00:00:00.000Z"
      })
    ).rejects.toMatchObject({ code: "REPORT_CARD_RETRIEVAL_BUDGET_EXCEEDED" });
  });

  it("emits a classified full-index fallback without persisting thrown secrets", async () => {
    const { index, documents, policy } = fixture();
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-3",
        cardName: "新阵法",
        summary: "新的阵法",
        cardMarkdown: "### 新阵法\n\n- 密钥：should-not-be-traced\n"
      },
      policy,
      engine: {
        async retrieve() {
          throw new Error("Authorization: Bearer secret-provider-key");
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result).toMatchObject({
      requestedMode: "hybrid",
      effectiveSource: "full_index",
      fallbackReason: "retrieval_engine_error"
    });
    const serialized = JSON.stringify(result.trace);
    expect(serialized).not.toContain("should-not-be-traced");
    expect(serialized).not.toContain("secret-provider-key");
  });

  it("does not silently ignore an enabled semantic channel when no semantic engine is injected", async () => {
    const { index, documents, policy } = fixture();
    const result = await retrieveReportCardCandidates({
      reportIdentity: "report-objects",
      index,
      documents,
      candidate: {
        candidateId: "candidate-semantic",
        cardName: "青鲤剑",
        summary: "补充持有者",
        cardMarkdown: "### 青鲤剑\n"
      },
      policy: {
        ...policy,
        channels: {
          ...policy.channels,
          semantic: {
            ...policy.channels.semantic,
            enabled: true,
            providerId: "provider-test",
            model: "embedding-test",
            dimensions: 8
          }
        }
      },
      now: () => "2026-08-12T00:00:00.000Z"
    });

    expect(result).toMatchObject({
      effectiveSource: "full_index",
      fallbackReason: "retrieval_unavailable"
    });
  });
});
