import { createHash } from "node:crypto";
import {
  STAGED_TEMPLATE_FREE_SYSTEMS_V2,
  buildExtractSystemV2,
  buildFieldBatchMergeSystemV2,
  buildWholeCardMergeSystemV2
} from "@novel-extractor/config";
import type { ChatCompletionMessage } from "@novel-extractor/llm";
import { reportCardMergeToolNames, STAGED_CARD_MATCH_TOOL_NAME } from "@novel-extractor/tools";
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
  StagedStageContext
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
  data: TData;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function envelope<TInstruction, TData>(
  instruction: TInstruction,
  data: TData
): StagedPromptEnvelope<TInstruction, TData> {
  return {
    protocolVersion: "staged-prompt-v2",
    instruction,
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
      protocolGuidance: "matchedCardIds 只允许同一实体/同一正式卡身份；单纯提及、上下游、所属/包含、地点邻近、交易、因果等关系不得作为匹配。createCandidateCard 与匹配独立，但不能把关系卡变成匹配目标。"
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
