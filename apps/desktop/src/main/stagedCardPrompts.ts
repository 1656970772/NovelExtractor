import { createHash } from "node:crypto";
import type {
  StagedPromptContractVersion,
  StagedPromptKind
} from "@novel-extractor/config";
import type { ChatCompletionMessage, ToolCallArguments } from "@novel-extractor/llm";
import {
  reportCardMergeToolNames,
  STAGED_CARD_BATCH_MATCH_TOOL_NAME,
  STAGED_CARD_MATCH_TOOL_NAME,
  STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME
} from "@novel-extractor/tools";

export type StagedCardStage =
  | "extract"
  | "scope_review"
  | "index"
  | "match"
  | "merge"
  | "repair";
export type StagedMergeMode = "whole_card" | "field_batch";

export interface StagedCandidatePromptCard {
  candidateId: string;
  cardName: string;
  summary: string;
  cardMarkdown: string;
  evidence: Array<{ chapterTitle: string; excerpt: string }>;
}

export interface StagedMatchIndexPromptCard {
  cardId: string;
  cardName: string;
  summary: string;
}

export interface StagedBatchMatchPromptItem {
  candidate: StagedCandidatePromptCard;
  indexCards: StagedMatchIndexPromptCard[];
}

export interface StagedWholeCardMergeBatchPromptItem {
  batchItemId: string;
  candidates: StagedCandidatePromptCard[];
  matchedCards: Array<StagedIndexPromptCard & { cardMarkdown: string }>;
}

export interface StagedIndexPromptCard extends StagedMatchIndexPromptCard {
  cardHash: string;
}

export interface StagedFieldManifestItem {
  fieldId: string;
  targetCardId?: string;
  matchedCardIds?: string[];
  fieldName: string;
  source: "existing" | "incoming_only";
  charCount: number;
  status: string;
}

export interface StagedFieldPromptBody extends StagedFieldManifestItem {
  fieldHash?: string;
  content: string;
}

export interface StagedIncludedArtifact {
  name: string;
  hash: string;
  charCount: number;
}

export interface StagedContextManifest {
  stage: StagedCardStage;
  promptContractVersion?: StagedPromptContractVersion;
  promptKind?: StagedPromptKind;
  systemPromptHash?: string;
  payloadProtocolVersion?: "staged-prompt-v2";
  templateContentHash?: string;
  templateChars?: number;
  templatePlacement?: "system_full_text";
  windowId?: string;
  templateId?: string;
  candidateId?: string;
  scopeReviewAttempt?: number;
  mergeMode?: StagedMergeMode;
  batchId?: string;
  batchOrdinal?: number;
  totalBatchCount?: number;
  completedBatchCount?: number;
  matchedCardIds?: string[];
  fieldIds?: string[];
  fieldChars?: number;
  resultingReportHash?: string;
  /** Match-index provenance. These fields are diagnostic and never authorize report writes. */
  retrievalMode?: "full_index" | "shadow" | "hybrid";
  retrievalSource?: "full_index" | "retrieved_pool";
  retrievalPolicyHash?: string;
  retrievalPoolHash?: string;
  retrievalFullIndexCount?: number;
  retrievalCandidateCount?: number;
  retrievalFallbackReason?: string;
  validationErrors?: string[];
  includedArtifacts: StagedIncludedArtifact[];
  containsRawNovelText: boolean;
  enabledTools: string[];
  inputChars: number;
  estimatedOutputChars: number;
  interactionChars: number;
  budgetChars?: number;
}

export interface StagedStageContext {
  messages: ChatCompletionMessage[];
  toolNames: string[];
  manifest: StagedContextManifest;
}

export interface StageContextOptions {
  budgetChars?: number;
  estimatedOutputChars?: number;
}

export function unicodeLength(value: string): number {
  return Array.from(value).length;
}

export function serialize(value: unknown): string {
  return JSON.stringify(value, undefined, 2);
}

export function artifact(name: string, value: unknown): StagedIncludedArtifact {
  const serialized = typeof value === "string" ? value : serialize(value);
  return {
    name,
    hash: createHash("sha256").update(serialized).digest("hex"),
    charCount: unicodeLength(serialized)
  };
}

export function createContext(input: {
  stage: StagedCardStage;
  promptContractVersion?: NonNullable<StagedContextManifest["promptContractVersion"]>;
  promptKind?: NonNullable<StagedContextManifest["promptKind"]>;
  messages: ChatCompletionMessage[];
  toolNames: string[];
  includedArtifacts: StagedIncludedArtifact[];
  containsRawNovelText: boolean;
  candidateId?: string;
  mergeMode?: StagedMergeMode;
  batchId?: string;
  options?: StageContextOptions;
}): StagedStageContext {
  const systemContent = input.messages.find((message) => message.role === "system")?.content;
  const systemPromptHash = typeof systemContent === "string"
    ? createHash("sha256").update(systemContent).digest("hex")
    : undefined;
  const inputChars = input.messages.reduce(
    (total, message) => {
      const contentChars = unicodeLength(typeof message.content === "string" ? message.content : "");
      if (message.role === "assistant") {
        return total + contentChars + unicodeLength(serialize(message.toolCalls ?? []));
      }
      if (message.role === "tool") {
        return total + contentChars + unicodeLength(message.toolCallId) + unicodeLength(message.name ?? "");
      }
      return total + contentChars;
    },
    0
  );
  const estimatedOutputChars = input.options?.estimatedOutputChars ?? 0;
  return {
    messages: input.messages,
    toolNames: [...input.toolNames],
    manifest: {
      stage: input.stage,
      ...(input.promptContractVersion === undefined
        ? {}
        : { promptContractVersion: input.promptContractVersion }),
      ...(input.promptKind === undefined ? {} : { promptKind: input.promptKind }),
      ...(systemPromptHash === undefined ? {} : { systemPromptHash }),
      ...(input.candidateId === undefined ? {} : { candidateId: input.candidateId }),
      ...(input.mergeMode === undefined ? {} : { mergeMode: input.mergeMode }),
      ...(input.batchId === undefined ? {} : { batchId: input.batchId }),
      includedArtifacts: input.includedArtifacts,
      containsRawNovelText: input.containsRawNovelText,
      enabledTools: [...input.toolNames],
      inputChars,
      estimatedOutputChars,
      interactionChars: inputChars + estimatedOutputChars,
      ...(input.options?.budgetChars === undefined ? {} : { budgetChars: input.options.budgetChars }),
    }
  };
}

export function buildMergeToolCorrectionStageContext(input: {
  previousContext: StagedStageContext;
  assistantContent: string;
  toolCall: { id: string; name: string; arguments: unknown };
  errorCode: string;
  errorMessage: string;
  parameterRules: Record<string, unknown>;
} & StageContextOptions): StagedStageContext {
  return buildToolCallCorrectionStageContext({
    previousContext: input.previousContext,
    assistantContent: input.assistantContent,
    toolCalls: [input.toolCall],
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    parameterRules: input.parameterRules,
    instruction: "上一次工具调用参数错误。请按 parameterRules 修正业务参数，并重新选择当前允许的变更或跳过工具；不要用正文代替工具调用。",
    ...(input.budgetChars === undefined ? {} : { budgetChars: input.budgetChars }),
    ...(input.estimatedOutputChars === undefined ? {} : { estimatedOutputChars: input.estimatedOutputChars })
  });
}

export function buildToolCallCorrectionStageContext(input: {
  previousContext: StagedStageContext;
  assistantContent: string;
  toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
  errorCode: string;
  errorMessage: string;
  parameterRules: Record<string, unknown>;
  instruction?: string;
} & StageContextOptions): StagedStageContext {
  const toolError = {
    ok: false,
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    instruction:
      input.instruction ??
      "上一次工具调用无效。请按 parameterRules 修正，并且只调用当前阶段允许的一个工具一次；不要用正文代替工具调用。",
    parameterRules: input.parameterRules
  };
  const assistantMessage: ChatCompletionMessage = {
    role: "assistant",
    content: input.assistantContent,
    ...(input.toolCalls.length === 0
      ? {}
      : {
          toolCalls: input.toolCalls.map((toolCall) => ({
            id: toolCall.id,
            name: toolCall.name,
            arguments: toolCall.arguments as ToolCallArguments
          }))
        })
  };
  const correctionMessages: ChatCompletionMessage[] = input.toolCalls.length === 0
    ? [{
        role: "user",
        content: serialize(
          input.previousContext.manifest.promptContractVersion === "staged-prompt-v2"
            ? {
                protocolVersion: "staged-prompt-v2",
                instruction: toolError,
                data: {}
              }
            : toolError
        )
      }]
    : input.toolCalls.map((toolCall) => ({
        role: "tool",
        toolCallId: toolCall.id,
        name: toolCall.name,
        content: serialize(toolError)
      }));
  const messages: ChatCompletionMessage[] = [
    ...input.previousContext.messages,
    assistantMessage,
    ...correctionMessages
  ];
  const corrected = createContext({
    stage: input.previousContext.manifest.stage,
    promptContractVersion: input.previousContext.manifest.promptContractVersion,
    promptKind: input.previousContext.manifest.promptKind,
    messages,
    toolNames: [...input.previousContext.toolNames],
    includedArtifacts: [
      ...input.previousContext.manifest.includedArtifacts,
      artifact(`${input.previousContext.manifest.stage}ToolCallError`, toolError)
    ],
    containsRawNovelText: input.previousContext.manifest.containsRawNovelText,
    candidateId: input.previousContext.manifest.candidateId,
    mergeMode: input.previousContext.manifest.mergeMode,
    batchId: input.previousContext.manifest.batchId,
    options: {
      ...input,
      estimatedOutputChars: input.estimatedOutputChars ?? input.previousContext.manifest.estimatedOutputChars
    }
  });
  return {
    ...corrected,
    manifest: {
      ...input.previousContext.manifest,
      ...corrected.manifest
    }
  };
}

export function buildExtractStageContext(
  input: {
    bookId: string;
    windowId: string;
    chapterRange: string;
    chapterTitles: string[];
    currentDate: string;
    templateId: string;
    outputFileName: string;
    promptProfile: string;
    rawNovelText: string;
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const system = [
    "你负责把当前窗口小说证据提取为独立中间卡片。",
    "只能使用本请求中的当前窗口原文；禁止根据后续章节、全书先验或常识补写。",
    "敏感内容用中性、事实化措辞记录，不扩写刺激性细节。",
    "输出严格 JSON：{cards:[{cardName,summary,cardMarkdown,evidence:[{chapterTitle,excerpt}]}]}。",
    `summary 应控制在 ${input.summaryTargetChars} 个 Unicode 字符以内；cardMarkdown 必须且只能包含一张以 ### 开头的卡片。`,
    "evidence 只用于内部合并和审计，不得写进 cardMarkdown。",
    "不要生成 candidateId 或 ordinal，它们由宿主按返回顺序生成。"
  ].join("\n");
  const userPayload = {
    bookId: input.bookId,
    windowId: input.windowId,
    chapterRange: input.chapterRange,
    chapterTitles: input.chapterTitles,
    currentDate: input.currentDate,
    template: {
      templateId: input.templateId,
      outputFileName: input.outputFileName,
      promptProfile: input.promptProfile
    },
    rawNovelText: input.rawNovelText
  };
  const messages: ChatCompletionMessage[] = [
    { role: "system", content: system },
    { role: "user", content: serialize(userPayload) }
  ];
  return createContext({
    stage: "extract",
    promptContractVersion: "staged-prompt-v1",
    promptKind: "extract",
    messages,
    toolNames: [],
    includedArtifacts: [
      artifact("templatePromptProfile", input.promptProfile),
      artifact("rawNovelText", input.rawNovelText)
    ],
    containsRawNovelText: true,
    options: {
      ...input,
      estimatedOutputChars: unicodeLength(input.rawNovelText)
    }
  });
}

export function buildIndexStageContext(
  input: {
    outputFileName: string;
    reportHash: string;
    cards: Array<{
      cardId: string;
      cardName: string;
      cardMarkdown: string;
      previousSummary?: string;
    }>;
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const system = [
    "你负责为同一份正式报告中的旧卡片生成当前内容摘要。",
    `每张摘要应控制在 ${input.summaryTargetChars} 个 Unicode 字符以内。`,
    "只概括所提供卡片，不补充小说原文、其他报告或外部知识。",
    "输出严格 JSON：{summaries:[{cardId,summary}]}，不得调用工具。"
  ].join("\n");
  const payload = {
    outputFileName: input.outputFileName,
    reportHash: input.reportHash,
    cards: input.cards
  };
  const messages: ChatCompletionMessage[] = [
    { role: "system", content: system },
    { role: "user", content: serialize(payload) }
  ];
  return createContext({
    stage: "index",
    promptContractVersion: "staged-prompt-v1",
    promptKind: "index_bootstrap",
    messages,
    toolNames: [],
    includedArtifacts: [artifact("reportCardBatch", input.cards)],
    containsRawNovelText: false,
    options: {
      ...input,
      estimatedOutputChars: input.cards.reduce(
        (total, card) => total + unicodeLength(card.cardId) + input.summaryTargetChars + 64,
        32
      )
    }
  });
}

export function buildIndexSummaryReevaluationStageContext(
  input: {
    outputFileName: string;
    reportHash: string;
    cardId: string;
    cardName: string;
    previousSummary?: string;
    /** The immutable candidate's compact intermediate summary, never its full card body. */
    candidateSummary?: string;
    partialSummaries?: string[];
    cardChangeSummaries?: Array<{ summary: string; batchId?: string }>;
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const payload = {
    outputFileName: input.outputFileName,
    reportHash: input.reportHash,
    cardId: input.cardId,
    cardName: input.cardName,
    previousSummary: input.previousSummary,
    candidateSummary: input.candidateSummary,
    partialSummaries: input.partialSummaries,
    cardChangeSummaries: input.cardChangeSummaries
  };
  const messages: ChatCompletionMessage[] = [
    {
      role: "system",
      content: [
        "你负责根据分段摘要或本轮卡片变更摘要，重新评估索引中的一句话摘要。",
        `摘要应控制在 ${input.summaryTargetChars} 个 Unicode 字符以内。`,
        "旧摘要不是固定事实：仍准确时可以原样保留，需要变化时必须更新。",
        "只使用所提供的摘要材料，不得补充小说原文、完整卡片或外部知识。",
        "输出严格 JSON：{summaries:[{cardId,summary}]}，不得调用工具。"
      ].join("\n")
    },
    { role: "user", content: serialize(payload) }
  ];
  return createContext({
    stage: "index",
    promptContractVersion: "staged-prompt-v1",
    promptKind: "index_summary_reevaluation",
    messages,
    toolNames: [],
    includedArtifacts: [artifact("summaryReevaluation", payload)],
    containsRawNovelText: false,
    options: {
      ...input,
      estimatedOutputChars: unicodeLength(input.cardId) + input.summaryTargetChars + 96
    }
  });
}

export function buildMatchStageContext(
  input: {
    outputFileName: string;
    indexHash: string;
    candidate: StagedCandidatePromptCard;
    indexCards: StagedMatchIndexPromptCard[];
  } & StageContextOptions
): StagedStageContext {
  const system = [
    "你负责判断当前一张中间候选卡片与目标正式报告索引的对应关系。",
    "同名不必然是同一对象，异名也可能是别名；必须结合名称、摘要和卡片内容判断。",
    `必须且只能调用 ${STAGED_CARD_MATCH_TOOL_NAME} 一次提交结果，不得用正文或 JSON 正文代替工具调用。`,
    "matched 或 uncertain 只能完整返回与候选表示同一实体、同一正式卡身份的 cardId；new 的 matchedCardIds 必须为空。",
    "单纯提及、上下游、所属/包含、地点邻近、交易、因果或其他关系只说明卡片有关联，不构成同一实体，绝不能放入 matchedCardIds。",
    "result=new 时 createCandidateCard 必须为 true；matched 或 uncertain 时必须为 false。关系影响不能通过 createCandidateCard 授权更新其他卡；多个 matchedCardIds 也必须分别与候选保持同一身份。",
    "只能引用本请求 indexCards 中真实存在的 cardId，不能重复。"
  ].join("\n");
  const candidateWithoutEvidence = {
    candidateId: input.candidate.candidateId,
    cardName: input.candidate.cardName,
    summary: input.candidate.summary,
    cardMarkdown: input.candidate.cardMarkdown
  };
  const indexCards = input.indexCards.map((card) => ({
    cardId: card.cardId,
    cardName: card.cardName,
    summary: card.summary
  }));
  const payload = {
    outputFileName: input.outputFileName,
    indexHash: input.indexHash,
    candidate: candidateWithoutEvidence,
    indexCards
  };
  const messages: ChatCompletionMessage[] = [
    { role: "system", content: system },
    { role: "user", content: serialize(payload) }
  ];
  return createContext({
    stage: "match",
    promptContractVersion: "staged-prompt-v1",
    promptKind: "match",
    messages,
    toolNames: [STAGED_CARD_MATCH_TOOL_NAME],
    includedArtifacts: [artifact("candidate", candidateWithoutEvidence), artifact("cardIndex", indexCards)],
    containsRawNovelText: false,
    candidateId: input.candidate.candidateId,
    options: {
      ...input,
      estimatedOutputChars:
        indexCards.reduce((total, card) => total + unicodeLength(card.cardId) + 4, 0) + 2_048
    }
  });
}

export function buildBatchMatchStageContext(
  input: {
    outputFileName: string;
    indexHash: string;
    batchId: string;
    items: StagedBatchMatchPromptItem[];
  } & StageContextOptions
): StagedStageContext {
  const system = [
    "你负责批量判断多张中间候选卡片与各自可见正式报告索引的对应关系。",
    "每个候选必须独立判断；不得因为同批另一个候选命中了某张卡，就复制或排除当前候选的结论。",
    "同名不必然是同一对象，异名也可能是别名；必须结合名称、摘要和卡片内容判断。",
    `必须且只能调用 ${STAGED_CARD_BATCH_MATCH_TOOL_NAME} 一次，并为输入中的每个 candidateId 恰好返回一项结果。`,
    "matched 或 uncertain 只能返回与该候选表示同一实体、同一正式卡身份的 cardId；new 的 matchedCardIds 必须为空。",
    "单纯提及、所属、地点邻近、交易、因果或其他关系不构成同一实体。",
    "result=new 时 createCandidateCard 必须为 true；matched 或 uncertain 时必须为 false。",
    "每项只能引用该项 indexCards 中真实存在且不重复的 cardId。"
  ].join("\n");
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
  const payload = {
    outputFileName: input.outputFileName,
    indexHash: input.indexHash,
    items
  };
  return createContext({
    stage: "match",
    promptContractVersion: "staged-prompt-v1",
    promptKind: "match",
    messages: [
      { role: "system", content: system },
      { role: "user", content: serialize(payload) }
    ],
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

function mergeSystem(
  templateRules: string,
  mergeMode: StagedMergeMode,
  summaryTargetChars: number
): string {
  const [applyTool, skipTool, rejectTool] = reportCardMergeToolNames(mergeMode);
  return [
    "你负责把当前唯一一张中间候选卡片合并进它已匹配的正式报告卡片。",
    "保留仍有效的旧事实，只用当前候选证据补充或修正；不得写入内部证据摘录、运行路径、candidateId、Hash 或流程状态。",
    "正式卡片标题是宿主保护字段：宿主从 matchedCards 中每张正式卡的 cardName 生成 user payload 的 protectedCardTitles，逐项给出 targetCardId 与 exactTitle 的唯一精确映射，exactTitle 是对应目标卡片的唯一标题。处理任何目标卡片时，必须按 targetCardId 使用对应 exactTitle 并逐字保留，不得同义改写、纠正或引入错别字，也不得用 candidate.cardName 覆盖；whole_card 返回的完整卡片标题必须与 exactTitle 完全一致，field_batch 不得重建或修改卡片标题。",
    `当前模式：${mergeMode}。本阶段只能在 ${applyTool}、${skipTool} 与 ${rejectTool} 中选择一个，不能调用任何通用文件工具。`,
    mergeMode === "field_batch"
      ? "只能修改 currentBatch.fields 中确实需要变化的完整字段；未进入当前批次的字段禁止修改。字段的操作类型、字段名、批次边界和 Hash 由宿主根据 fieldId 自动确定。"
      : "必须在一次调用中处理本候选固定的全部匹配集合，可只修改其中确实需要变化的卡片。",
    `先复核 matchedCards 是否真是合法合并目标。目标匹配错误时调用 ${rejectTool}；匹配正确但确实无需修改时调用 ${skipTool}；需要修改时调用 ${applyTool}。必须且只能调用其中一个工具一次，不得用正文返回处理结果。`,
    "candidateWillBeCreatedSeparately 为 true 时，候选自身会由宿主另行新增；这里只处理与候选属于同一实体/同一正式卡身份的旧卡，关系卡不是合法目标，不能拿关系卡代替候选自身。",
    "只有实际发生变更时才提交变化摘要：整卡变更必须为每张实际更新卡片提供基于结果正文重评的一句话摘要；字段批次必须按实际变更的 cardId 提供 cardChangeSummaries。",
    `所有变化摘要均应控制在 ${summaryTargetChars} 个 Unicode 字符以内。`,
    "模板合并规则：",
    templateRules
  ].join("\n");
}

export function buildWholeCardMergeBatchStageContext(
  input: {
    outputFileName: string;
    reportHash: string;
    indexHash: string;
    batchId: string;
    items: StagedWholeCardMergeBatchPromptItem[];
    templateRules: string;
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const system = [
    "你负责在一个请求中处理多个互不冲突的整卡合并项。",
    "每个 batchItemId 必须独立给出 apply、skip 或 reject 决策；不得遗漏、重复或跨项使用 targetCardId。",
    "每个合并项只对应一张候选卡；不同合并项的目标互不冲突，必须分别判断并生成各自的完整整卡结果。",
    "apply 的 changes 只包含确实变化的完整正式卡片；标题必须逐字保留 protectedCardTitles 中对应的 exactTitle。",
    "skip 表示该项所有候选均无须更新；reject 只用于该项匹配目标不是同一核心实体。",
    `必须且只能调用 ${STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME} 一次，并为每个 batchItemId 恰好返回一项 decision。`,
    `每条 apply 变化摘要应控制在 ${input.summaryTargetChars} 个 Unicode 字符以内。`,
    "模板合并规则：",
    input.templateRules
  ].join("\n");
  const items = input.items.map((item) => ({
    batchItemId: item.batchItemId,
    candidates: item.candidates.map(({ candidateId, ...candidate }) => ({ candidateId, ...candidate })),
    protectedCardTitles: item.matchedCards.map((card) => ({
      targetCardId: card.cardId,
      exactTitle: card.cardName
    })),
    matchedCards: item.matchedCards.map(({ cardHash: _cardHash, ...card }) => card)
  }));
  return createContext({
    stage: "merge",
    promptContractVersion: "staged-prompt-v1",
    promptKind: "merge_whole_card",
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: serialize({
          outputFileName: input.outputFileName,
          reportHash: input.reportHash,
          indexHash: input.indexHash,
          items
        })
      }
    ],
    toolNames: [STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME],
    includedArtifacts: [artifact("wholeCardMergeBatch", input.items)],
    containsRawNovelText: false,
    mergeMode: "whole_card",
    batchId: input.batchId,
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

export function buildWholeCardMergeStageContext(
  input: {
    outputFileName: string;
    reportHash: string;
    indexHash: string;
    candidate: StagedCandidatePromptCard;
    matchedCards: Array<StagedIndexPromptCard & { cardMarkdown: string }>;
    candidateWillBeCreatedSeparately?: boolean;
    templateRules: string;
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const { candidateId: _candidateId, ...candidate } = input.candidate;
  const payload = {
    candidate,
    ...(input.candidateWillBeCreatedSeparately === true
      ? { candidateWillBeCreatedSeparately: true }
      : {}),
    protectedCardTitles: input.matchedCards.map((card) => ({
      targetCardId: card.cardId,
      exactTitle: card.cardName
    })),
    matchedCards: input.matchedCards.map(({ cardHash: _cardHash, ...card }) => card)
  };
  const messages: ChatCompletionMessage[] = [
    {
      role: "system",
      content: mergeSystem(input.templateRules, "whole_card", input.summaryTargetChars)
    },
    { role: "user", content: serialize(payload) }
  ];
  return createContext({
    stage: "merge",
    promptContractVersion: "staged-prompt-v1",
    promptKind: "merge_whole_card",
    messages,
    toolNames: [...reportCardMergeToolNames("whole_card")],
    includedArtifacts: [artifact("candidate", input.candidate), artifact("matchedCards", input.matchedCards)],
    containsRawNovelText: false,
    candidateId: input.candidate.candidateId,
    mergeMode: "whole_card",
    options: {
      ...input,
      estimatedOutputChars:
        input.matchedCards.reduce((total, card) => total + unicodeLength(card.cardMarkdown), 0) +
        unicodeLength(input.candidate.cardMarkdown) +
        input.matchedCards.length * 512
    }
  });
}

export function buildFieldBatchMergeStageContext(
  input: {
    outputFileName: string;
    reportHash: string;
    indexHash: string;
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
    templateRules: string;
    summaryTargetChars: number;
  } & StageContextOptions
): StagedStageContext {
  const { candidateId: _candidateId, ...candidate } = input.candidate;
  const payload = {
    candidate,
    ...(input.candidateWillBeCreatedSeparately === true
      ? { candidateWillBeCreatedSeparately: true }
      : {}),
    protectedCardTitles: input.matchedCards.map((card) => ({
      targetCardId: card.cardId,
      exactTitle: card.cardName
    })),
    matchedCards: input.matchedCards,
    fieldManifest: input.fieldManifest,
    completedBatches: input.completedBatches.map(({ resultingReportHash: _resultingReportHash, ...batch }) => batch),
    currentBatch: {
      batchId: input.batchId,
      batchOrdinal: input.batchOrdinal,
      totalBatchCount: input.totalBatchCount,
      fields: input.fields.map(({ fieldHash: _fieldHash, ...field }) => field)
    }
  };
  const messages: ChatCompletionMessage[] = [
    {
      role: "system",
      content: mergeSystem(input.templateRules, "field_batch", input.summaryTargetChars)
    },
    { role: "user", content: serialize(payload) }
  ];
  return createContext({
    stage: "merge",
    promptContractVersion: "staged-prompt-v1",
    promptKind: "merge_field_batch",
    messages,
    toolNames: [...reportCardMergeToolNames("field_batch")],
    includedArtifacts: [
      artifact("candidate", input.candidate),
      artifact("fieldManifest", input.fieldManifest),
      artifact(`fieldBatch:${input.batchId}`, input.fields)
    ],
    containsRawNovelText: false,
    candidateId: input.candidate.candidateId,
    mergeMode: "field_batch",
    batchId: input.batchId,
    options: {
      ...input,
      estimatedOutputChars:
        input.fields.reduce((total, field) => total + unicodeLength(field.content), 0) +
        unicodeLength(input.candidate.cardMarkdown) +
        input.fields.length * 512
    }
  });
}

export function buildStructuredRepairStageContext(input: {
  stage: Exclude<StagedCardStage, "repair">;
  invalidOutput: string;
  schema: unknown;
  validOutputExample?: unknown;
  validationErrors: string[];
  summaryTargetChars: number;
} & StageContextOptions): StagedStageContext {
  const payload = {
    sourceStage: input.stage,
    invalidOutput: input.invalidOutput,
    schema: input.schema,
    ...(input.validOutputExample === undefined ? {} : { validOutputExample: input.validOutputExample }),
    validationErrors: input.validationErrors
  };
  const messages: ChatCompletionMessage[] = [
    {
      role: "system",
      content:
        `只修复所提供输出，使其同时满足完整 Schema、validOutputExample（如果提供）与全部校验错误；字段名和嵌套层级必须严格遵循 Schema，不得自行改用同义字段。必须一次修复 validationErrors 中列出的每一项。若是摘要长度超限，重写并压缩所有被点名的摘要到 ${input.summaryTargetChars} 个 Unicode 字符以内；必须保留并返回每个请求对象且恰好一次，不得遗漏、重复或照抄示例中的占位内容。禁止补充小说原文或重新执行语义提取。不得调用工具。`
    },
    { role: "user", content: serialize(payload) }
  ];
  const context = createContext({
    stage: "repair",
    promptContractVersion: "staged-prompt-v1",
    promptKind: "repair",
    messages,
    toolNames: [],
    includedArtifacts: [
      artifact("invalidOutput", input.invalidOutput),
      artifact("schema", input.schema),
      artifact("validationErrors", input.validationErrors),
      ...(input.validOutputExample === undefined
        ? []
        : [artifact("validOutputExample", input.validOutputExample)])
    ],
    containsRawNovelText: false,
    options: {
      ...input,
      estimatedOutputChars: unicodeLength(input.invalidOutput) + 1_024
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

function stripStagedJsonFence(content: string): string {
  return content
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "")
    .trim();
}

function extractStagedReasoningPayloads(content: string): string[] {
  const startsWithOpeningTag = /^<(?:[a-z][\w.-]*:)?think\b[^>]*>/iu.test(content);
  const startsWithClosingTag = /^<\/(?:[a-z][\w.-]*:)?think\s*>/iu.test(content);
  if (!startsWithOpeningTag && !startsWithClosingTag) {
    return [];
  }

  const payloads = Array.from(
    content.matchAll(/<\/(?:[a-z][\w.-]*:)?think\s*>/giu),
    (match) => content.slice((match.index ?? 0) + match[0].length).trim()
  ).reverse();
  return startsWithClosingTag
    ? [content.replace(/^(?:<\/(?:[a-z][\w.-]*:)?think\s*>\s*)+/iu, "").trim(), ...payloads]
    : payloads;
}

function extractStagedJsonFences(content: string): string[] {
  return Array.from(content.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/giu), (match) =>
    (match[1] ?? "").trim()
  ).reverse();
}

export function parseStagedJsonResponse(content: string): unknown {
  const trimmed = content.trim();
  const reasoningPayloads = extractStagedReasoningPayloads(trimmed);
  const candidates = [
    trimmed,
    stripStagedJsonFence(trimmed),
    ...reasoningPayloads.flatMap((payload) => [
      payload,
      stripStagedJsonFence(payload),
      ...extractStagedJsonFences(payload)
    ]),
    ...extractStagedJsonFences(trimmed)
  ];
  let lastError: unknown;

  for (const candidate of new Set(candidates)) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `STAGED_RESPONSE_INVALID_JSON: ${lastError instanceof Error ? lastError.message : String(lastError)}`
  );
}

export type MergeContextDecision =
  | { mode: "whole_card" }
  | { mode: "field_batch"; reason: "model_interaction_budget" };

export function decideMergeContextMode(input: {
  wholeCardInteractionChars: number;
  maxInteractionChars: number;
}): MergeContextDecision {
  if (input.wholeCardInteractionChars > input.maxInteractionChars) {
    return { mode: "field_batch", reason: "model_interaction_budget" };
  }
  return { mode: "whole_card" };
}
