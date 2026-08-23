import { createHash } from "node:crypto";
import {
  STAGED_TEMPLATE_FREE_SYSTEMS_V2,
  buildExtractSystemV2,
  buildFieldBatchMergeSystemV2,
  buildScopeReviewSystemV2,
  buildWholeCardMergeSystemV2
} from "@novel-extractor/config";
import type { ChatCompletionMessage } from "@novel-extractor/llm";
import {
  reportCardMergeToolNames,
  STAGED_CARD_BATCH_MATCH_TOOL_NAME,
  STAGED_CARD_MATCH_TOOL_NAME,
  STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME
} from "@novel-extractor/tools";
import {
  artifact,
  createContext,
  serialize,
  unicodeLength
} from "./stagedCardPrompts";
import type {
  StageContextOptions,
  StagedCandidatePromptCard,
  StagedContextManifest,
  StagedFieldManifestItem,
  StagedFieldPromptBody,
  StagedIndexPromptCard,
  StagedMatchIndexPromptCard,
  StagedStageContext,
  StagedWholeCardMergeBatchPromptItem
} from "./stagedCardPrompts";

export interface StagedJsonOutputContract {
  kind: "json";
  schema: Record<string, unknown>;
  validOutputExample?: unknown;
}

export interface StagedSingleToolCallOutputContract {
  kind: "single_tool_call";
}

export type StagedOutputContract =
  | StagedJsonOutputContract
  | StagedSingleToolCallOutputContract;

interface StagedPromptEnvelope<TInstruction, TData> {
  protocolVersion: "staged-prompt-v2";
  instruction: TInstruction;
  control?: Record<string, unknown>;
  data: TData;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function envelope<TInstruction, TData>(
  instruction: TInstruction,
  data: TData,
  control?: Record<string, unknown>
): StagedPromptEnvelope<TInstruction, TData> {
  return {
    protocolVersion: "staged-prompt-v2",
    instruction,
    ...(control === undefined ? {} : { control }),
    data
  };
}

function createV2Context(input: {
  stage: StagedContextManifest["stage"];
  promptKind: NonNullable<StagedContextManifest["promptKind"]>;
  system: string;
  payload: unknown;
  toolNames: string[];
  includedArtifacts: StagedContextManifest["includedArtifacts"];
  containsRawNovelText: boolean;
  candidateId?: string;
  scopeReviewAttempt?: number;
  mergeMode?: StagedContextManifest["mergeMode"];
  batchId?: string;
  templateFullText?: string;
  options?: StageContextOptions;
}): StagedStageContext {
  const messages: ChatCompletionMessage[] = [
    { role: "system", content: input.system },
    { role: "user", content: serialize(input.payload) }
  ];
  const context = createContext({
    stage: input.stage,
    messages,
    toolNames: input.toolNames,
    includedArtifacts: input.includedArtifacts,
    containsRawNovelText: input.containsRawNovelText,
    candidateId: input.candidateId,
    mergeMode: input.mergeMode,
    batchId: input.batchId,
    options: input.options
  });
  return {
    ...context,
    manifest: {
      ...context.manifest,
      promptContractVersion: "staged-prompt-v2",
      promptKind: input.promptKind,
      systemPromptHash: sha256(input.system),
      payloadProtocolVersion: "staged-prompt-v2",
      ...(input.scopeReviewAttempt === undefined
        ? {}
        : { scopeReviewAttempt: input.scopeReviewAttempt }),
      ...(input.templateFullText === undefined
        ? {}
        : {
            templateContentHash: sha256(input.templateFullText),
            templateChars: unicodeLength(input.templateFullText),
            templatePlacement: "system_full_text" as const
          })
    }
  };
}

export function buildExtractStageContextV2(
  input: {
    chapterRange: string;
    chapterTitles: string[];
    currentDate: string;
    templateFullText: string;
    rawNovelText: string;
    summaryTargetChars: number;
    outputContract: StagedJsonOutputContract;
  } & StageContextOptions
): StagedStageContext {
  const payload = envelope(
    {
      stage: "extract" as const,
      summaryTargetChars: input.summaryTargetChars,
      outputContract: input.outputContract
    },
    {
      chapterRange: input.chapterRange,
      chapterTitles: input.chapterTitles,
      currentDate: input.currentDate,
      rawNovelText: input.rawNovelText
    }
  );
  return createV2Context({
    stage: "extract",
    promptKind: "extract",
    system: buildExtractSystemV2(input.templateFullText),
    payload,
    toolNames: [],
    includedArtifacts: [
      artifact("templateFullText", input.templateFullText),
      artifact("rawNovelText", input.rawNovelText)
    ],
    containsRawNovelText: true,
    templateFullText: input.templateFullText,
    options: {
      ...input,
      estimatedOutputChars: input.estimatedOutputChars ?? unicodeLength(input.rawNovelText)
    }
  });
}

export function buildCandidateScopeReviewStageContextV2(
  input: {
    candidate: StagedCandidatePromptCard;
    scopeReviewAttempt: number;
    templateFullText: string;
    outputContract: StagedJsonOutputContract;
  } & StageContextOptions
): StagedStageContext {
  if (!Number.isSafeInteger(input.scopeReviewAttempt) || input.scopeReviewAttempt < 1) {
    throw new Error("scopeReviewAttempt must be a positive safe integer");
  }
  const candidate = {
    candidateId: input.candidate.candidateId,
    cardName: input.candidate.cardName,
    summary: input.candidate.summary,
    cardMarkdown: input.candidate.cardMarkdown
  };
  const evidence = input.candidate.evidence.map((item) => ({
    chapterTitle: item.chapterTitle,
    excerpt: item.excerpt
  }));
  const payload = envelope(
    {
      stage: "scope_review" as const,
      requiredCandidateIds: [input.candidate.candidateId],
      allowedDecisions: ["accept", "reject_out_of_scope", "uncertain"] as const,
      outputContract: input.outputContract
    },
    { candidate, evidence },
    { scopeReviewAttempt: input.scopeReviewAttempt }
  );
  return createV2Context({
    stage: "scope_review",
    promptKind: "scope_review",
    system: buildScopeReviewSystemV2(input.templateFullText),
    payload,
    toolNames: [],
    includedArtifacts: [
      artifact("templateFullText", input.templateFullText),
      artifact("candidate", candidate),
      artifact("candidateEvidence", evidence)
    ],
    // Evidence excerpts are already bound to one durable candidate artifact.
    // Sensitive recovery must skip/retry that candidate instead of bisecting
    // the original raw window again.
    containsRawNovelText: false,
    candidateId: input.candidate.candidateId,
    scopeReviewAttempt: input.scopeReviewAttempt,
    templateFullText: input.templateFullText,
    options: {
      ...input,
      estimatedOutputChars:
        input.estimatedOutputChars ??
        unicodeLength(input.candidate.candidateId) +
          evidence.reduce((total, item) => total + unicodeLength(item.excerpt), 0) +
          1_024
    }
  });
}

export function buildIndexStageContextV2(
  input: {
    cards: Array<{
      cardId: string;
      cardName: string;
      cardMarkdown: string;
      previousSummary?: string;
    }>;
    summaryTargetChars: number;
    outputContract: StagedJsonOutputContract;
  } & StageContextOptions
): StagedStageContext {
  const payload = envelope(
    {
      stage: "index" as const,
      operation: "bootstrap" as const,
      summaryTargetChars: input.summaryTargetChars,
      requiredCardIds: input.cards.map((card) => card.cardId),
      outputContract: input.outputContract
    },
    { cards: input.cards }
  );
  return createV2Context({
    stage: "index",
    promptKind: "index_bootstrap",
    system: STAGED_TEMPLATE_FREE_SYSTEMS_V2.index_bootstrap,
    payload,
    toolNames: [],
    includedArtifacts: [artifact("reportCardBatch", input.cards)],
    containsRawNovelText: false,
    options: {
      ...input,
      estimatedOutputChars:
        input.estimatedOutputChars ??
        input.cards.reduce(
          (total, card) => total + unicodeLength(card.cardId) + input.summaryTargetChars + 64,
          32
        )
    }
  });
}

export function buildIndexSummaryReevaluationStageContextV2(
  input: {
    cardId: string;
    cardName: string;
    previousSummary?: string;
    candidateSummary?: string;
    partialSummaries?: string[];
    cardChangeSummaries?: Array<{ summary: string; batchId?: string }>;
    summaryTargetChars: number;
    outputContract: StagedJsonOutputContract;
  } & StageContextOptions
): StagedStageContext {
  const summaryMaterial = {
    cardId: input.cardId,
    cardName: input.cardName,
    previousSummary: input.previousSummary,
    candidateSummary: input.candidateSummary,
    partialSummaries: input.partialSummaries,
    cardChangeSummaries: input.cardChangeSummaries
  };
  const payload = envelope(
    {
      stage: "index" as const,
      operation: "summary_reevaluation" as const,
      summaryTargetChars: input.summaryTargetChars,
      requiredCardIds: [input.cardId],
      outputContract: input.outputContract
    },
    summaryMaterial
  );
  return createV2Context({
    stage: "index",
    promptKind: "index_summary_reevaluation",
    system: STAGED_TEMPLATE_FREE_SYSTEMS_V2.index_summary_reevaluation,
    payload,
    toolNames: [],
    includedArtifacts: [artifact("summaryReevaluation", summaryMaterial)],
    containsRawNovelText: false,
    options: {
      ...input,
      estimatedOutputChars:
        input.estimatedOutputChars ?? unicodeLength(input.cardId) + input.summaryTargetChars + 96
    }
  });
}

export function buildMatchStageContextV2(
  input: {
    candidate: StagedCandidatePromptCard;
    indexCards: StagedMatchIndexPromptCard[];
  } & StageContextOptions
): StagedStageContext {
  const candidate = {
    cardName: input.candidate.cardName,
    summary: input.candidate.summary,
    cardMarkdown: input.candidate.cardMarkdown
  };
  const indexCards = input.indexCards.map((card) => ({
    cardId: card.cardId,
    cardName: card.cardName,
    summary: card.summary
  }));
  const payload = envelope(
    {
      stage: "match" as const,
      outputContract: { kind: "single_tool_call" as const }
    },
    {
      candidate,
      indexCards,
      protocolGuidance: "matchedCardIds 只允许同一实体/同一正式卡身份；单纯提及、上下游、所属/包含、地点邻近、交易、因果等关系不得作为匹配。result=new 时 createCandidateCard 必须为 true；matched 或 uncertain 时必须为 false。"
    }
  );
  return createV2Context({
    stage: "match",
    promptKind: "match",
    system: STAGED_TEMPLATE_FREE_SYSTEMS_V2.match,
    payload,
    toolNames: [STAGED_CARD_MATCH_TOOL_NAME],
    includedArtifacts: [artifact("candidate", candidate), artifact("cardIndex", indexCards)],
    containsRawNovelText: false,
    candidateId: input.candidate.candidateId,
    options: {
      ...input,
      estimatedOutputChars:
        input.estimatedOutputChars ??
        indexCards.reduce((total, card) => total + unicodeLength(card.cardId) + 4, 0) + 2_048
    }
  });
}

export function buildBatchMatchStageContextV2(
  input: {
    batchId: string;
    items: Array<{
      candidate: StagedCandidatePromptCard;
      indexCards: StagedMatchIndexPromptCard[];
    }>;
  } & StageContextOptions
): StagedStageContext {
  const items = input.items.map((item) => ({
    candidate: {
      candidateId: item.candidate.candidateId,
      cardName: item.candidate.cardName,
      summary: item.candidate.summary,
      cardMarkdown: item.candidate.cardMarkdown
    },
    indexCards: item.indexCards.map((card) => ({
      cardId: card.cardId,
      cardName: card.cardName,
      summary: card.summary
    }))
  }));
  const payload = envelope(
    {
      stage: "match" as const,
      operation: "batch" as const,
      requiredCandidateIds: items.map((item) => item.candidate.candidateId),
      outputContract: { kind: "single_tool_call" as const }
    },
    {
      items,
      protocolGuidance: "每个候选独立判断且恰好返回一次；matchedCardIds 只能来自该项 indexCards，并且只允许同一实体/同一正式卡身份。result=new 时 createCandidateCard 必须为 true；matched 或 uncertain 时必须为 false。"
    }
  );
  return createV2Context({
    stage: "match",
    promptKind: "match",
    system: [
      STAGED_TEMPLATE_FREE_SYSTEMS_V2.match,
      `这是批量筛选请求。必须且只能调用 ${STAGED_CARD_BATCH_MATCH_TOOL_NAME} 一次，为每个 candidateId 恰好返回一项结果，不能跨候选复用 cardId。`
    ].join("\n"),
    payload,
    toolNames: [STAGED_CARD_BATCH_MATCH_TOOL_NAME],
    includedArtifacts: [artifact("candidateMatchBatch", items)],
    containsRawNovelText: false,
    batchId: input.batchId,
    options: {
      ...input,
      estimatedOutputChars:
        input.estimatedOutputChars ??
        items.reduce(
          (total, item) =>
            total +
            unicodeLength(item.candidate.candidateId) +
            item.indexCards.reduce((sum, card) => sum + unicodeLength(card.cardId) + 4, 0) +
            768,
          128
        )
    }
  });
}

export function buildWholeCardMergeBatchStageContextV2(
  input: {
    batchId: string;
    items: StagedWholeCardMergeBatchPromptItem[];
    templateFullText: string;
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const items = input.items.map((item) => ({
    batchItemId: item.batchItemId,
    candidates: item.candidates.map((candidate) => ({
      candidateId: candidate.candidateId,
      cardName: candidate.cardName,
      summary: candidate.summary,
      cardMarkdown: candidate.cardMarkdown
    })),
    protectedCardTitles: item.matchedCards.map((card) => ({
      targetCardId: card.cardId,
      exactTitle: card.cardName
    })),
    matchedCards: item.matchedCards.map(({ cardHash: _cardHash, ...card }) => card)
  }));
  const payload = envelope(
    {
      stage: "merge" as const,
      mode: "whole_card_batch" as const,
      summaryTargetChars: input.summaryTargetChars,
      requiredBatchItemIds: items.map((item) => item.batchItemId),
      protectedTitlePolicy: "每张完整卡片必须逐字保留对应 protectedCardTitles 中的 exactTitle。",
      outputContract: { kind: "single_tool_call" as const }
    },
    { items }
  );
  return createV2Context({
    stage: "merge",
    promptKind: "merge_whole_card",
    system: [
      buildWholeCardMergeSystemV2(input.templateFullText),
      `这是互不冲突的整卡批量合并请求。必须且只能调用 ${STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME} 一次，为每个 batchItemId 独立返回 apply、skip 或 reject 决策；每个合并项只对应一张候选卡。`
    ].join("\n"),
    payload,
    toolNames: [STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME],
    includedArtifacts: [
      artifact("templateFullText", input.templateFullText),
      artifact("wholeCardMergeBatch", input.items)
    ],
    containsRawNovelText: false,
    mergeMode: "whole_card",
    batchId: input.batchId,
    templateFullText: input.templateFullText,
    options: {
      ...input,
      estimatedOutputChars:
        input.estimatedOutputChars ??
        input.items.reduce(
          (total, item) =>
            total +
            item.matchedCards.reduce((sum, card) => sum + unicodeLength(card.cardMarkdown), 0) +
            item.candidates.reduce((sum, candidate) => sum + unicodeLength(candidate.cardMarkdown), 0) +
            item.matchedCards.length * 512,
          256
        )
    }
  });
}

export function buildWholeCardMergeStageContextV2(
  input: {
    candidate: StagedCandidatePromptCard;
    matchedCards: Array<StagedIndexPromptCard & { cardMarkdown: string }>;
    candidateWillBeCreatedSeparately?: boolean;
    templateFullText: string;
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const { candidateId: _candidateId, ...candidate } = input.candidate;
  const matchedCards = input.matchedCards.map(({ cardHash: _cardHash, ...card }) => card);
  const payload = envelope(
    {
      stage: "merge" as const,
      mode: "whole_card" as const,
      summaryTargetChars: input.summaryTargetChars,
      protectedTitlePolicy: "每张完整卡片必须逐字保留 data.protectedCardTitles 中对应的正式标题。",
      outputContract: { kind: "single_tool_call" as const }
    },
    {
      candidate,
      ...(input.candidateWillBeCreatedSeparately === true
        ? { candidateWillBeCreatedSeparately: true }
        : {}),
      protectedCardTitles: input.matchedCards.map((card) => ({
        targetCardId: card.cardId,
        exactTitle: card.cardName
      })),
      matchedCards
    }
  );
  return createV2Context({
    stage: "merge",
    promptKind: "merge_whole_card",
    system: buildWholeCardMergeSystemV2(input.templateFullText),
    payload,
    toolNames: [...reportCardMergeToolNames("whole_card")],
    includedArtifacts: [
      artifact("templateFullText", input.templateFullText),
      artifact("candidate", input.candidate),
      artifact("matchedCards", input.matchedCards)
    ],
    containsRawNovelText: false,
    candidateId: input.candidate.candidateId,
    mergeMode: "whole_card",
    templateFullText: input.templateFullText,
    options: {
      ...input,
      estimatedOutputChars:
        input.estimatedOutputChars ??
        input.matchedCards.reduce((total, card) => total + unicodeLength(card.cardMarkdown), 0) +
          unicodeLength(input.candidate.cardMarkdown) +
          input.matchedCards.length * 512
    }
  });
}

export function buildFieldBatchMergeStageContextV2(
  input: {
    candidate: StagedCandidatePromptCard;
    matchedCards: StagedIndexPromptCard[];
    candidateWillBeCreatedSeparately?: boolean;
    fieldManifest: StagedFieldManifestItem[];
    completedBatches: Array<{
      batchId: string;
      changedFieldIds: string[];
      cardChangeSummaries: Array<{ targetCardId: string; summary: string }>;
      resultingReportHash: string;
    }>;
    batchId: string;
    batchOrdinal: number;
    totalBatchCount: number;
    fields: StagedFieldPromptBody[];
    templateFullText: string;
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const { candidateId: _candidateId, ...candidate } = input.candidate;
  const matchedCards = input.matchedCards.map(({ cardHash: _cardHash, ...card }) => card);
  const fieldManifest = input.fieldManifest.map((field) => {
    const { ...clean } = field;
    return clean;
  });
  const fields = input.fields.map(({ fieldHash: _fieldHash, ...field }) => field);
  const payload = envelope(
    {
      stage: "merge" as const,
      mode: "field_batch" as const,
      summaryTargetChars: input.summaryTargetChars,
      protectedTitlePolicy: "不得重建或修改正式卡片标题。",
      fieldScopePolicy: "只能处理 data.currentBatch.fields 中的当前批次字段。",
      outputContract: { kind: "single_tool_call" as const }
    },
    {
      candidate,
      ...(input.candidateWillBeCreatedSeparately === true
        ? { candidateWillBeCreatedSeparately: true }
        : {}),
      protectedCardTitles: input.matchedCards.map((card) => ({
        targetCardId: card.cardId,
        exactTitle: card.cardName
      })),
      matchedCards,
      fieldManifest,
      completedBatches: input.completedBatches.map(
        ({ resultingReportHash: _resultingReportHash, ...batch }) => batch
      ),
      currentBatch: {
        batchId: input.batchId,
        batchOrdinal: input.batchOrdinal,
        totalBatchCount: input.totalBatchCount,
        fields
      }
    }
  );
  return createV2Context({
    stage: "merge",
    promptKind: "merge_field_batch",
    system: buildFieldBatchMergeSystemV2(input.templateFullText),
    payload,
    toolNames: [...reportCardMergeToolNames("field_batch")],
    includedArtifacts: [
      artifact("templateFullText", input.templateFullText),
      artifact("candidate", input.candidate),
      artifact("fieldManifest", input.fieldManifest),
      artifact(`fieldBatch:${input.batchId}`, input.fields)
    ],
    containsRawNovelText: false,
    candidateId: input.candidate.candidateId,
    mergeMode: "field_batch",
    batchId: input.batchId,
    templateFullText: input.templateFullText,
    options: {
      ...input,
      estimatedOutputChars:
        input.estimatedOutputChars ??
        input.fields.reduce((total, field) => total + unicodeLength(field.content), 0) +
          unicodeLength(input.candidate.cardMarkdown) +
          input.fields.length * 512
    }
  });
}

export function buildStructuredRepairStageContextV2(
  input: {
    sourceStage: Exclude<StagedContextManifest["stage"], "repair">;
    invalidOutput: string;
    outputContract: StagedJsonOutputContract;
    validationErrors: string[];
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const payload = envelope(
    {
      stage: "repair" as const,
      sourceStage: input.sourceStage,
      summaryTargetChars: input.summaryTargetChars,
      outputContract: input.outputContract,
      validationErrors: input.validationErrors
    },
    { invalidOutput: input.invalidOutput }
  );
  const context = createV2Context({
    stage: "repair",
    promptKind: "repair",
    system: STAGED_TEMPLATE_FREE_SYSTEMS_V2.repair,
    payload,
    toolNames: [],
    includedArtifacts: [
      artifact("invalidOutput", input.invalidOutput),
      artifact("schema", input.outputContract.schema),
      artifact("validationErrors", input.validationErrors),
      ...(input.outputContract.validOutputExample === undefined
        ? []
        : [artifact("validOutputExample", input.outputContract.validOutputExample)])
    ],
    containsRawNovelText: false,
    options: {
      ...input,
      estimatedOutputChars:
        input.estimatedOutputChars ?? unicodeLength(input.invalidOutput) + 1_024
    }
  });
  return {
    ...context,
    manifest: {
      ...context.manifest,
      validationErrors: [...input.validationErrors]
    }
  };
}
