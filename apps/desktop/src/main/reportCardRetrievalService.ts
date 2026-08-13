import { createHash } from "node:crypto";
import type {
  CardRetrievalChannelsDefaults,
  CardRetrievalFallbackDefaults,
  CardRetrievalMode,
  CardRetrievalPoolDefaults
} from "@novel-extractor/config";
import type { EmbeddingClient, EmbeddingModelIdentity } from "@novel-extractor/llm";
import {
  buildCandidatePool,
  buildNormalizedNames,
  CandidatePoolBudgetExceededError,
  collectRetainedReasons,
  expandCandidatePoolMonotonically,
  recallByMention,
  recallByName,
  recallByRelationshipGraph,
  recallSemantically,
  recallLexically,
  recallLexicallyByQueries,
  reciprocalRankFusion,
  type FusedCandidate,
  type RecallChannelResult,
  type CardRetrievalRelationEdge,
  type RetainedReason
} from "@novel-extractor/retrieval";
import type { ReportCardIndex, ReportCardIndexCard } from "./reportCardIndex";
import {
  type CardRetrievalDocument
} from "./reportCardRetrievalIndex";
import {
  createCardRetrievalTrace,
  type CardRetrievalTrace,
  type ReportCardRetrievalChannelTrace,
  type ReportCardRetrievalEffectiveSource,
  type ReportCardRetrievalFallbackReason,
  type ReportCardRetrievalMode
} from "./reportCardRetrievalTrace";
import { extractReportCardRelationshipEdges } from "./reportCardRelationshipExtraction";

export interface ReportCardRetrievalQuery {
  candidateId: string;
  identityTexts: string[];
  mentionText: string;
  lexicalText: string;
  lexicalSources?: Partial<Record<"card_name" | "summary" | "card_markdown", string>>;
  embeddingTexts: string[];
  relationKeys: string[];
  relationEdges?: CardRetrievalRelationEdge[];
  excludedCardIds: string[];
}

export interface ReportCardRetrievalCandidateInput {
  candidateId: string;
  cardName: string;
  summary: string;
  cardMarkdown: string;
}

export interface ReportCardRetrievalQueryAdapter {
  buildQuery(input: {
    reportIdentity: string;
    candidate: ReportCardRetrievalCandidateInput;
    excludedCardIds: readonly string[];
  }): ReportCardRetrievalQuery;
}

export interface ReportCardRetrievalEngineCandidate {
  cardId: string;
  score: number;
  retainedReasons?: RetainedReason[];
}

export interface ReportCardRetrievalEngineResult {
  available: boolean;
  /** Stable baseline ranking built from deterministic name/mention/lexical channels. */
  candidates: ReportCardRetrievalEngineCandidate[];
  /** Experimental channels may only append these candidates after baseline pooling. */
  auxiliaryCandidates?: ReportCardRetrievalEngineCandidate[];
  channelResults: ReportCardRetrievalChannelTrace[];
  lowEvidence?: boolean;
}

export interface ReportCardRetrievalEngine {
  retrieve(input: {
    documents: readonly CardRetrievalDocument[];
    query: ReportCardRetrievalQuery;
    policy: ReportCardRetrievalPolicy;
    signal?: AbortSignal;
  }): Promise<ReportCardRetrievalEngineResult>;
}

export interface ReportCardRetrievalPolicy {
  mode: CardRetrievalMode;
  policyHash: string;
  pool: CardRetrievalPoolDefaults;
  fallback: CardRetrievalFallbackDefaults;
  channels: CardRetrievalChannelsDefaults;
}

export interface ReportCardRetrievalPromptCard {
  cardId: string;
  cardName: string;
  summary: string;
}

export interface ReportCardRetrievalServiceResult {
  requestedMode: ReportCardRetrievalMode;
  effectiveSource: ReportCardRetrievalEffectiveSource;
  cards: ReportCardRetrievalPromptCard[];
  policyHash: string;
  poolHash: string;
  fallbackReason?: ReportCardRetrievalFallbackReason;
  shadowSelectedIds?: string[];
  trace: CardRetrievalTrace;
}

export class ReportCardRetrievalServiceError extends Error {
  readonly code:
    | "REPORT_CARD_RETRIEVAL_INVALID"
    | "REPORT_CARD_RETRIEVAL_UNAVAILABLE"
    | "REPORT_CARD_RETRIEVAL_EMPTY"
    | "REPORT_CARD_RETRIEVAL_LOW_EVIDENCE"
    | "REPORT_CARD_RETRIEVAL_BUDGET_EXCEEDED";

  constructor(code: ReportCardRetrievalServiceError["code"], message: string) {
    super(message);
    this.name = "ReportCardRetrievalServiceError";
    this.code = code;
  }
}

export interface RetrieveReportCardCandidatesInput {
  reportIdentity: string;
  index: ReportCardIndex;
  documents: readonly CardRetrievalDocument[];
  candidate: ReportCardRetrievalCandidateInput;
  excludedCardIds?: readonly string[];
  policy: ReportCardRetrievalPolicy;
  now: () => string;
  engine?: ReportCardRetrievalEngine;
  queryAdapter?: ReportCardRetrievalQueryAdapter;
  signal?: AbortSignal;
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function uniqueRelationEdges(
  edges: readonly CardRetrievalRelationEdge[]
): CardRetrievalRelationEdge[] {
  const unique = new Map<string, CardRetrievalRelationEdge>();
  for (const edge of edges) {
    const identity = JSON.stringify([
      edge.neighbor.keyType ?? "",
      edge.neighbor.value,
      edge.relationType,
      edge.direction
    ]);
    unique.set(identity, edge);
  }
  return [...unique.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, edge]) => edge);
}

const defaultQueryAdapter: ReportCardRetrievalQueryAdapter = {
  buildQuery({ candidate, excludedCardIds }) {
    const combined = `${candidate.cardName}\n${candidate.summary}\n${candidate.cardMarkdown}`;
    const markdownBody = candidate.cardMarkdown.replace(
      /^\s*#{1,6}\s+[^\r\n]*(?:\r?\n)?/u,
      ""
    );
    return {
      candidateId: candidate.candidateId,
      identityTexts: buildNormalizedNames(candidate.cardName),
      mentionText: combined,
      lexicalText: combined,
      lexicalSources: {
        card_name: candidate.cardName,
        summary: candidate.summary,
        card_markdown: markdownBody
      },
      embeddingTexts: [combined],
      relationKeys: [],
      relationEdges: [],
      excludedCardIds: uniqueSorted(excludedCardIds)
    };
  }
};

function toChannelTrace(channel: RecallChannelResult): ReportCardRetrievalChannelTrace {
  return {
    channel: channel.channel,
    cardIds: channel.candidates.map((candidate) => candidate.cardId),
    ranks: channel.candidates.map((_, index) => index + 1)
  };
}

function unambiguousNameSeedCardIds(channels: readonly RecallChannelResult[]): string[] {
  const idsByMatchedText = new Map<string, Set<string>>();
  for (const channel of channels) {
    for (const candidate of channel.candidates) {
      for (const matchedText of candidate.matchedTexts ?? []) {
        const ids = idsByMatchedText.get(matchedText) ?? new Set<string>();
        ids.add(candidate.cardId);
        idsByMatchedText.set(matchedText, ids);
      }
    }
  }
  return uniqueSorted(
    [...idsByMatchedText.values()].flatMap((ids) => (ids.size === 1 ? [...ids] : []))
  );
}

export const defaultCoreReportCardRetrievalEngine: ReportCardRetrievalEngine = {
  async retrieve({ documents, query, policy }) {
    if (policy.channels.semantic.enabled) {
      // The core engine is deliberately local-only. A configured semantic channel
      // must be supplied by an injected engine; silently ignoring it would make
      // retrieval traces and policy identities dishonest.
      return { available: false, candidates: [], channelResults: [] };
    }
    const baselineChannels: RecallChannelResult[] = [];
    const auxiliaryChannels: RecallChannelResult[] = [];
    const nameSeedChannels: RecallChannelResult[] = [];
    const names = recallByName(documents, query);
    if (policy.channels.exactName.enabled) {
      baselineChannels.push(names.exactName);
      nameSeedChannels.push(names.exactName);
    }
    if (policy.channels.alias.enabled) {
      baselineChannels.push(names.alias);
      nameSeedChannels.push(names.alias);
    }
    if (policy.channels.mention.enabled) {
      baselineChannels.push(
        recallByMention(documents, query, {
          minNameChars: policy.channels.mention.minNameChars,
          stopNames: policy.channels.mention.stopNames
        })
      );
    }
    if (policy.channels.lexical.enabled) {
      baselineChannels.push(
        recallLexically(documents, query, {
          limit: policy.channels.lexical.limit,
          chineseNgrams: policy.channels.lexical.chineseNgrams,
          k1: policy.channels.lexical.k1,
          b: policy.channels.lexical.b,
          fieldWeights: policy.channels.lexical.fieldWeights
        })
      );
      const lexicalMulti = recallLexicallyByQueries(
        documents,
        {
          views: policy.channels.lexical.queryViews.map((view, index) => ({
            queryId: `view-${index + 1}`,
            text: view.sources
              .map((source) => query.lexicalSources?.[source] ?? "")
              .filter(Boolean)
              .join("\n\n"),
            weight: view.weight
          })),
          excludedCardIds: query.excludedCardIds
        },
        {
          limit: policy.channels.lexical.limit,
          perQueryLimit: policy.channels.lexical.limit,
          rrfK: policy.pool.rrfK,
          chineseNgrams: policy.channels.lexical.chineseNgrams,
          k1: policy.channels.lexical.k1,
          b: policy.channels.lexical.b,
          fieldWeights: policy.channels.lexical.fieldWeights
        }
      );
      auxiliaryChannels.push(lexicalMulti);
    }
    if (policy.channels.relationship.enabled) {
      const relationship = recallByRelationshipGraph(
        documents.map((document) => ({
          cardId: document.cardId,
          keys: [
            ...document.normalizedNames.map((value) => ({ value, keyType: "report_card" })),
            ...document.relationKeys.map((value) => ({ value }))
          ],
          edges: document.relationEdges ?? []
        })),
        {
          keys: [
            ...query.identityTexts.map((value) => ({ value, keyType: "report_card" })),
            ...query.relationKeys.map((value) => ({ value }))
          ],
          edges: query.relationEdges ?? [],
          excludedCardIds: query.excludedCardIds
        },
        {
          channelName: "relation",
          seedCardIds:
            policy.channels.relationship.maxHops > 1
              ? unambiguousNameSeedCardIds(nameSeedChannels)
              : [],
          maxHops: policy.channels.relationship.maxHops,
          hopDecay: policy.channels.relationship.hopDecay,
          limit: policy.channels.relationship.limit,
          keyTypeMatching: "compatible",
          allowedRelationTypes: Object.keys(policy.channels.relationship.relationTypes),
          relationTypeWeights: Object.fromEntries(
            Object.entries(policy.channels.relationship.relationTypes).map(([relationType, value]) => [
              relationType,
              value.weight
            ])
          )
        }
      );
      auxiliaryChannels.push({
        ...relationship,
        candidates: relationship.candidates
          .filter((candidate) => candidate.score >= policy.channels.relationship.minScore)
          .slice(0, policy.channels.relationship.limit)
      });
    }
    const weights: Record<string, number> = {
      exact_name: policy.channels.exactName.weight,
      alias: policy.channels.alias.weight,
      mention: policy.channels.mention.weight,
      lexical: policy.channels.lexical.weight,
      lexical_multi: policy.channels.lexical.weight,
      relation: policy.channels.relationship.weight
    };
    const baselineFused = reciprocalRankFusion(baselineChannels, {
      rrfK: policy.pool.rrfK,
      channelWeights: weights
    });
    const auxiliaryFused = reciprocalRankFusion([...baselineChannels, ...auxiliaryChannels], {
      rrfK: policy.pool.rrfK,
      channelWeights: weights
    });
    const retained = collectRetainedReasons(baselineChannels);
    return {
      available: true,
      candidates: baselineFused.map((candidate) => ({
        cardId: candidate.cardId,
        score: candidate.score,
        retainedReasons: [...(retained.get(candidate.cardId) ?? [])]
      })),
      auxiliaryCandidates: auxiliaryFused.map((candidate) => ({
        cardId: candidate.cardId,
        score: candidate.score
      })),
      channelResults: [...baselineChannels, ...auxiliaryChannels].map(toChannelTrace)
    };
  }
};

/**
 * Adds an optional embedding channel to the deterministic local engine. The
 * cache is process-local and keyed by card content, so it never becomes an
 * authoritative artifact and cannot outlive a report/policy change unnoticed.
 */
export function createEmbeddingReportCardRetrievalEngine(input: {
  embeddingClient: EmbeddingClient;
}): ReportCardRetrievalEngine {
  const vectorsByDocumentKey = new Map<string, number[]>();
  const expectedIdentity = structuredClone(input.embeddingClient.identity);
  const identityHash = hashJson(expectedIdentity);

  const throwIfAborted = (signal?: AbortSignal): void => {
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("retrieval was aborted", "AbortError");
  };
  const sameIdentity = (
    left: EmbeddingModelIdentity,
    right: EmbeddingModelIdentity
  ): boolean =>
    left.providerKind === right.providerKind &&
    left.providerId === right.providerId &&
    left.model === right.model &&
    left.dimensions === right.dimensions &&
    left.normalized === right.normalized;
  const assertPolicyIdentity = (policy: ReportCardRetrievalPolicy): void => {
    const semantic = policy.channels.semantic;
    if (
      semantic.providerId !== expectedIdentity.providerId ||
      semantic.model !== expectedIdentity.model ||
      semantic.dimensions !== expectedIdentity.dimensions ||
      semantic.normalized !== expectedIdentity.normalized
    ) {
      throw new ReportCardRetrievalServiceError(
        "REPORT_CARD_RETRIEVAL_INVALID",
        "semantic retrieval policy does not match the configured embedding client"
      );
    }
    if (!sameIdentity(input.embeddingClient.identity, expectedIdentity)) {
      throw new ReportCardRetrievalServiceError(
        "REPORT_CARD_RETRIEVAL_INVALID",
        "embedding client identity changed after engine construction"
      );
    }
  };

  return {
    async retrieve({ documents, query, policy, signal }) {
      throwIfAborted(signal);
      const localPolicy: ReportCardRetrievalPolicy = {
        ...policy,
        channels: {
          ...policy.channels,
          semantic: { ...policy.channels.semantic, enabled: false }
        }
      };
      const local = await defaultCoreReportCardRetrievalEngine.retrieve({
        documents,
        query,
        policy: localPolicy,
        signal
      });
      throwIfAborted(signal);
      if (!policy.channels.semantic.enabled) {
        return local;
      }
      assertPolicyIdentity(policy);

      const documentKeys = documents.map((document) =>
        hashJson([identityHash, document.cardId, document.cardHash, document.embeddingText])
      );
      const missingIndexes = documentKeys.flatMap((key, index) =>
        vectorsByDocumentKey.has(key) ? [] : [index]
      );
      const queryText = query.embeddingTexts.join("\n\n");
      if (!queryText.trim()) {
        throw new ReportCardRetrievalServiceError(
          "REPORT_CARD_RETRIEVAL_INVALID",
          "semantic retrieval query text must not be empty"
        );
      }
      const texts = [
        ...missingIndexes.map((index) => documents[index]!.embeddingText),
        queryText
      ];
      throwIfAborted(signal);
      const embedded = await input.embeddingClient.embed(texts, { signal });
      throwIfAborted(signal);
      if (!sameIdentity(embedded.identity, expectedIdentity)) {
        throw new ReportCardRetrievalServiceError(
          "REPORT_CARD_RETRIEVAL_INVALID",
          "embedding response identity does not match the configured embedding client"
        );
      }
      if (embedded.vectors.length !== texts.length) {
        throw new ReportCardRetrievalServiceError(
          "REPORT_CARD_RETRIEVAL_INVALID",
          "embedding response vector count does not match the request"
        );
      }
      if (embedded.vectors.some((vector) => vector.length !== expectedIdentity.dimensions)) {
        throw new ReportCardRetrievalServiceError(
          "REPORT_CARD_RETRIEVAL_INVALID",
          "embedding response vector dimension does not match the configured embedding client"
        );
      }
      const stagedVectors = new Map<string, number[]>();
      for (const [offset, documentIndex] of missingIndexes.entries()) {
        stagedVectors.set(documentKeys[documentIndex]!, embedded.vectors[offset]!);
      }
      const queryVector = embedded.vectors.at(-1);
      if (!queryVector) {
        throw new ReportCardRetrievalServiceError(
          "REPORT_CARD_RETRIEVAL_INVALID",
          "semantic retrieval did not produce a query vector"
        );
      }
      const semantic = recallSemantically(
        documents.map((document, index) => ({
          cardId: document.cardId,
          vector:
            stagedVectors.get(documentKeys[index]!) ??
            vectorsByDocumentKey.get(documentKeys[index]!)!,
          normalized: expectedIdentity.normalized
        })),
        {
          vector: queryVector,
          normalized: expectedIdentity.normalized,
          excludedCardIds: query.excludedCardIds
        },
        {
          limit: policy.channels.semantic.limit,
          minSimilarity: policy.channels.semantic.minSimilarity
        }
      );
      throwIfAborted(signal);
      const auxiliaryChannels: RecallChannelResult[] = [
        ...local.channelResults.map((channel) => ({
            channel: channel.channel,
            candidates: channel.cardIds.map((cardId, index) => ({
              cardId,
              score: 1 / (channel.ranks[index] ?? index + 1)
            }))
          })),
        semantic
      ];
      const auxiliaryFused = reciprocalRankFusion(auxiliaryChannels, {
        rrfK: policy.pool.rrfK,
        channelWeights: {
          exact_name: policy.channels.exactName.weight,
          alias: policy.channels.alias.weight,
          mention: policy.channels.mention.weight,
          lexical: policy.channels.lexical.weight,
          lexical_multi: policy.channels.lexical.weight,
          relation: policy.channels.relationship.weight,
          semantic: policy.channels.semantic.weight
        }
      });
      // Commit only after the entire response and semantic ranking have passed
      // validation, so a malformed provider response cannot poison later calls.
      throwIfAborted(signal);
      for (const [key, vector] of stagedVectors) {
        vectorsByDocumentKey.set(key, vector);
      }
      throwIfAborted(signal);
      return {
        available: true,
        candidates: local.candidates,
        auxiliaryCandidates: auxiliaryFused.map((candidate) => ({
          cardId: candidate.cardId,
          score: candidate.score
        })),
        channelResults: [...local.channelResults, toChannelTrace(semantic)]
      };
    }
  };
}

function assertPolicy(policy: ReportCardRetrievalPolicy): void {
  const { minCandidates, maxCandidates, maxAdditionalCandidates, maxSerializedChars } = policy.pool;
  if (
    !policy.policyHash ||
    !Number.isInteger(minCandidates) ||
    !Number.isInteger(maxCandidates) ||
    !Number.isInteger(maxAdditionalCandidates) ||
    !Number.isInteger(maxSerializedChars) ||
    minCandidates < 0 ||
    maxCandidates <= 0 ||
    maxAdditionalCandidates < 0 ||
    minCandidates > maxCandidates ||
    maxSerializedChars <= 0
  ) {
    throw new ReportCardRetrievalServiceError(
      "REPORT_CARD_RETRIEVAL_INVALID",
      "retrieval policy contains invalid identity or pool limits"
    );
  }
}

function toPromptCard(card: ReportCardIndexCard): ReportCardRetrievalPromptCard {
  return { cardId: card.cardId, cardName: card.cardName, summary: card.summary };
}

function serializedChars(cards: readonly ReportCardRetrievalPromptCard[]): number {
  return JSON.stringify(cards).length;
}

function poolHash(cards: readonly ReportCardIndexCard[]): string {
  return hashJson(cards.map((card) => [card.cardId, card.cardHash]));
}

function failOrFallback(
  behavior: "full_index" | "use_empty" | "use_pool" | "fail",
  reason: ReportCardRetrievalFallbackReason
): "full_index" | "use_empty" | "use_pool" {
  if (behavior !== "fail") {
    return behavior;
  }
  const code =
    reason === "empty_pool"
      ? "REPORT_CARD_RETRIEVAL_EMPTY"
      : reason === "low_evidence"
        ? "REPORT_CARD_RETRIEVAL_LOW_EVIDENCE"
        : "REPORT_CARD_RETRIEVAL_UNAVAILABLE";
  throw new ReportCardRetrievalServiceError(code, `report-card retrieval failed: ${reason}`);
}

const RETAINED_REASON_VALUES = new Set<RetainedReason>([
  "exact_name",
  "alias",
  "mention"
]);

const RETRIEVAL_CHANNEL_VALUES = new Set([
  "exact_name",
  "alias",
  "mention",
  "lexical",
  "lexical_multi",
  "semantic",
  "relation"
]);

function assertEngineResult(
  result: ReportCardRetrievalEngineResult,
  visibleCardIds: ReadonlySet<string>,
  excludedCardIds: ReadonlySet<string>
): void {
  if (
    typeof result.available !== "boolean" ||
    !Array.isArray(result.candidates) ||
    (result.auxiliaryCandidates !== undefined && !Array.isArray(result.auxiliaryCandidates)) ||
    !Array.isArray(result.channelResults) ||
    (result.lowEvidence !== undefined && typeof result.lowEvidence !== "boolean")
  ) {
    throw new ReportCardRetrievalServiceError(
      "REPORT_CARD_RETRIEVAL_INVALID",
      "retrieval engine returned an invalid result shape"
    );
  }
  const assertCandidateList = (
    candidates: readonly ReportCardRetrievalEngineCandidate[],
    allowRetainedReasons: boolean
  ): void => {
    const candidateIds = new Set<string>();
    for (const candidate of candidates) {
      if (
        !candidate ||
        typeof candidate.cardId !== "string" ||
        !candidate.cardId ||
        !Number.isFinite(candidate.score) ||
        candidate.score < 0 ||
        candidateIds.has(candidate.cardId) ||
        excludedCardIds.has(candidate.cardId) ||
        !visibleCardIds.has(candidate.cardId) ||
        (!allowRetainedReasons && candidate.retainedReasons !== undefined) ||
        (candidate.retainedReasons !== undefined &&
          (!Array.isArray(candidate.retainedReasons) ||
            new Set(candidate.retainedReasons).size !== candidate.retainedReasons.length ||
            candidate.retainedReasons.some((reason) => !RETAINED_REASON_VALUES.has(reason))))
      ) {
        throw new ReportCardRetrievalServiceError(
          "REPORT_CARD_RETRIEVAL_INVALID",
          "retrieval engine returned an invalid candidate pool"
        );
      }
      candidateIds.add(candidate.cardId);
    }
  };
  assertCandidateList(result.candidates, true);
  assertCandidateList(result.auxiliaryCandidates ?? [], false);
  const channelNames = new Set<string>();
  for (const channel of result.channelResults) {
    if (
      !channel ||
      typeof channel.channel !== "string" ||
      !RETRIEVAL_CHANNEL_VALUES.has(channel.channel) ||
      channelNames.has(channel.channel) ||
      !Array.isArray(channel.cardIds) ||
      !Array.isArray(channel.ranks) ||
      channel.cardIds.length !== channel.ranks.length ||
      new Set(channel.cardIds).size !== channel.cardIds.length ||
      channel.cardIds.some(
        (cardId) =>
          typeof cardId !== "string" ||
          !visibleCardIds.has(cardId) ||
          excludedCardIds.has(cardId)
      ) ||
      channel.ranks.some((rank) => !Number.isSafeInteger(rank) || rank <= 0) ||
      new Set(channel.ranks).size !== channel.ranks.length
    ) {
      throw new ReportCardRetrievalServiceError(
        "REPORT_CARD_RETRIEVAL_INVALID",
        "retrieval engine returned an invalid channel trace"
      );
    }
    channelNames.add(channel.channel);
  }
}

export async function retrieveReportCardCandidates(
  input: RetrieveReportCardCandidatesInput
): Promise<ReportCardRetrievalServiceResult> {
  const excludedCardIds = uniqueSorted(input.excludedCardIds ?? []);
  const excluded = new Set(excludedCardIds);
  const visibleIndexCards = input.index.cards.filter((card) => !excluded.has(card.cardId));
  const fullPromptCards = visibleIndexCards.map(toPromptCard);
  let queryHash = hashJson({ candidateId: input.candidate.candidateId, excludedCardIds });

  const makeResult = (state: {
    effectiveSource: ReportCardRetrievalEffectiveSource;
    outputCards: ReportCardRetrievalPromptCard[];
    selectedCards: ReportCardIndexCard[];
    channelResults?: ReportCardRetrievalChannelTrace[];
    retainedReasons?: Record<string, string[]>;
    baselineSelectedCardIds?: string[];
    expansionSelectedCardIds?: string[];
    fallbackReason?: ReportCardRetrievalFallbackReason;
    shadowSelectedIds?: string[];
  }): ReportCardRetrievalServiceResult => {
    const selectedPromptCards = state.selectedCards.map(toPromptCard);
    const selectedPoolHash = poolHash(state.selectedCards);
    const trace = createCardRetrievalTrace({
      candidateId: input.candidate.candidateId,
      reportIdentity: input.reportIdentity,
      requestedMode: input.policy.mode,
      effectiveSource: state.effectiveSource,
      policyHash: input.policy.policyHash,
      queryHash,
      poolHash: selectedPoolHash,
      effectiveInputCardIds: state.outputCards.map((card) => card.cardId),
      excludedCardIds,
      channelResults: state.channelResults ?? [],
      selectedCardIds: state.selectedCards.map((card) => card.cardId),
      baselineSelectedCardIds: state.baselineSelectedCardIds,
      expansionSelectedCardIds: state.expansionSelectedCardIds,
      retainedReasons: state.retainedReasons ?? {},
      fullIndexCount: fullPromptCards.length,
      selectedCount: selectedPromptCards.length,
      fullIndexChars: serializedChars(fullPromptCards),
      selectedChars: serializedChars(selectedPromptCards),
      fallbackReason: state.fallbackReason,
      createdAt: input.now()
    });
    return {
      requestedMode: input.policy.mode,
      effectiveSource: state.effectiveSource,
      cards: state.outputCards,
      policyHash: input.policy.policyHash,
      poolHash: selectedPoolHash,
      fallbackReason: state.fallbackReason,
      shadowSelectedIds: state.shadowSelectedIds,
      trace
    };
  };

  if (input.policy.mode === "full_index") {
    return makeResult({
      effectiveSource: "full_index",
      outputCards: fullPromptCards,
      selectedCards: visibleIndexCards
    });
  }
  try {
    assertPolicy(input.policy);
  } catch (error) {
    if (input.policy.mode === "shadow") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: [],
        fallbackReason: "invalid_candidate_pool"
      });
    }
    throw error;
  }

  let query: ReportCardRetrievalQuery;
  try {
    query = (input.queryAdapter ?? defaultQueryAdapter).buildQuery({
      reportIdentity: input.reportIdentity,
      candidate: input.candidate,
      excludedCardIds
    });
    query.excludedCardIds = excludedCardIds;
    if (input.policy.channels.relationship.enabled) {
      query.relationEdges = uniqueRelationEdges([
        ...(query.relationEdges ?? []),
        ...extractReportCardRelationshipEdges({
          cardMarkdown: input.candidate.cardMarkdown,
          documents: input.documents,
          policy: input.policy.channels.relationship,
          excludedCardIds
        })
      ]);
    }
    queryHash = hashJson({
      candidateId: query.candidateId,
      identityTexts: query.identityTexts,
      mentionTextHash: hashJson(query.mentionText),
      lexicalTextHash: hashJson(query.lexicalText),
      lexicalSourceHashes: Object.fromEntries(
        Object.entries(query.lexicalSources ?? {}).map(([source, value]) => [
          source,
          hashJson(value)
        ])
      ),
      embeddingTextHashes: query.embeddingTexts.map(hashJson),
      relationKeys: query.relationKeys,
      relationEdges: query.relationEdges ?? [],
      excludedCardIds
    });
  } catch {
    if (input.policy.mode === "shadow" || input.policy.fallback.onUnavailable === "full_index") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: [],
        fallbackReason: "retrieval_engine_error"
      });
    }
    throw new ReportCardRetrievalServiceError(
      "REPORT_CARD_RETRIEVAL_UNAVAILABLE",
      "retrieval query construction failed without a full-index fallback"
    );
  }

  const documentsById = new Map(input.documents.map((document) => [document.cardId, document] as const));
  if (visibleIndexCards.some((card) => !documentsById.has(card.cardId))) {
    if (input.policy.mode === "shadow") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: [],
        fallbackReason: "retrieval_unavailable"
      });
    }
    const behavior = failOrFallback(input.policy.fallback.onUnavailable, "retrieval_unavailable");
    if (behavior === "full_index") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: [],
        fallbackReason: "retrieval_unavailable"
      });
    }
  }

  let engineResult: ReportCardRetrievalEngineResult;
  try {
    engineResult = await (input.engine ?? defaultCoreReportCardRetrievalEngine).retrieve({
      // Recall channels receive exclusions explicitly. Keeping the stable
      // document-array identity lets BM25 reuse its compiled inverted index.
      documents: input.documents,
      query,
      policy: input.policy,
      signal: input.signal
    });
  } catch {
    if (input.signal?.aborted) {
      throw input.signal.reason instanceof Error
        ? input.signal.reason
        : new DOMException("retrieval was aborted", "AbortError");
    }
    if (input.policy.mode === "shadow") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: [],
        fallbackReason: "retrieval_engine_error"
      });
    }
    const behavior = failOrFallback(input.policy.fallback.onUnavailable, "retrieval_engine_error");
    if (behavior === "full_index") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: [],
        fallbackReason: "retrieval_engine_error"
      });
    }
    throw new ReportCardRetrievalServiceError(
      "REPORT_CARD_RETRIEVAL_UNAVAILABLE",
      "retrieval engine failed without a full-index fallback"
    );
  }
  try {
    assertEngineResult(engineResult, new Set(visibleIndexCards.map((card) => card.cardId)), excluded);
  } catch {
    if (input.policy.mode === "shadow" || input.policy.fallback.onUnavailable === "full_index") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: [],
        fallbackReason: "invalid_candidate_pool"
      });
    }
    throw new ReportCardRetrievalServiceError(
      "REPORT_CARD_RETRIEVAL_INVALID",
      "retrieval engine returned invalid output without a full-index fallback"
    );
  }
  if (!engineResult.available) {
    if (input.policy.mode === "shadow") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: [],
        channelResults: engineResult.channelResults,
        fallbackReason: "retrieval_unavailable"
      });
    }
    const behavior = failOrFallback(input.policy.fallback.onUnavailable, "retrieval_unavailable");
    if (behavior === "full_index") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: [],
        channelResults: engineResult.channelResults,
        fallbackReason: "retrieval_unavailable"
      });
    }
  }

  const cardsById = new Map(visibleIndexCards.map((card) => [card.cardId, card] as const));
  let selection: {
    cards: ReportCardIndexCard[];
    retainedReasons: Record<string, string[]>;
    baselineSelectedCardIds: string[];
    expansionSelectedCardIds: string[];
  };
  try {
    const fusedCandidates: FusedCandidate[] = engineResult.candidates.map((candidate, index) => ({
      cardId: candidate.cardId,
      score: candidate.score,
      bestRank: index + 1,
      channelRanks: {},
      channelScores: {}
    }));
    const retainedReasons = new Map<string, readonly RetainedReason[]>(
      engineResult.candidates
        .filter((candidate) => (candidate.retainedReasons?.length ?? 0) > 0)
        .map((candidate) => [candidate.cardId, candidate.retainedReasons!])
    );
    const pool = buildCandidatePool(input.documents, fusedCandidates, retainedReasons, {
      minCandidates: input.policy.pool.minCandidates,
      maxCandidates: input.policy.pool.maxCandidates,
      maxSerializedChars: input.policy.pool.maxSerializedChars,
      relativeScoreFloor: input.policy.pool.relativeScoreFloor,
      rankGapStop: input.policy.pool.rankGapStop,
      excludedCardIds
    });
    const auxiliaryFusedCandidates: FusedCandidate[] = (engineResult.auxiliaryCandidates ?? [])
      .map((candidate, index) => ({
        cardId: candidate.cardId,
        score: candidate.score,
        bestRank: index + 1,
        channelRanks: {},
        channelScores: {}
      }));
    const expanded = expandCandidatePoolMonotonically(
      input.documents,
      pool,
      auxiliaryFusedCandidates,
      {
        maxAdditionalCandidates: Math.min(
          input.policy.pool.maxAdditionalCandidates,
          Math.max(0, input.policy.pool.maxCandidates - pool.cards.length)
        ),
        maxSerializedChars: input.policy.pool.maxSerializedChars,
        excludedCardIds
      }
    );
    selection = {
      cards: expanded.selectedCardIds.map((cardId) => cardsById.get(cardId)!),
      baselineSelectedCardIds: expanded.baselineSelectedCardIds,
      expansionSelectedCardIds: expanded.expansionSelectedCardIds,
      retainedReasons: Object.fromEntries(
        pool.cards
          .filter((card) => card.retainedReasons.length > 0)
          .map((card) => [card.cardId, card.retainedReasons])
      )
    };
  } catch (error) {
    if (error instanceof CandidatePoolBudgetExceededError) {
      if (input.policy.mode === "shadow") {
        return makeResult({
          effectiveSource: "full_index",
          outputCards: fullPromptCards,
          selectedCards: [],
          channelResults: engineResult.channelResults,
          fallbackReason:
            error.retainedCardIds.length > 0
              ? "retained_candidates_over_budget"
              : "candidate_pool_over_budget"
        });
      }
      throw new ReportCardRetrievalServiceError(
        "REPORT_CARD_RETRIEVAL_BUDGET_EXCEEDED",
        `report-card retrieval candidate pool requires ${error.requiredChars} serialized characters but the hard budget is ${error.maxSerializedChars}`
      );
    }
    if (error instanceof RangeError || error instanceof ReportCardRetrievalServiceError) {
      const behavior = failOrFallback(input.policy.fallback.onUnavailable, "invalid_candidate_pool");
      if (behavior === "full_index") {
        return makeResult({
          effectiveSource: "full_index",
          outputCards: fullPromptCards,
          selectedCards: [],
          channelResults: engineResult.channelResults,
          fallbackReason: "invalid_candidate_pool"
        });
      }
    }
    throw error;
  }
  let emptyPoolExplicitlyAllowed = false;
  if (selection.cards.length === 0) {
    const behavior = failOrFallback(input.policy.fallback.onEmptyPool, "empty_pool");
    if (behavior === "full_index") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: selection.cards,
        channelResults: engineResult.channelResults,
        fallbackReason: "empty_pool"
      });
    }
    emptyPoolExplicitlyAllowed = behavior === "use_empty";
  }
  const lowEvidence =
    !emptyPoolExplicitlyAllowed &&
    (engineResult.lowEvidence === true ||
    (selection.cards.length < input.policy.pool.minCandidates &&
      selection.cards.length < visibleIndexCards.length));
  if (lowEvidence) {
    const behavior = failOrFallback(input.policy.fallback.onLowEvidence, "low_evidence");
    if (behavior === "full_index") {
      return makeResult({
        effectiveSource: "full_index",
        outputCards: fullPromptCards,
        selectedCards: selection.cards,
        channelResults: engineResult.channelResults,
        fallbackReason: "low_evidence"
      });
    }
  }

  const selectedIds = selection.cards.map((card) => card.cardId);
  if (input.policy.mode === "shadow") {
    return makeResult({
      effectiveSource: "full_index",
      outputCards: fullPromptCards,
      selectedCards: selection.cards,
      channelResults: engineResult.channelResults,
      retainedReasons: selection.retainedReasons,
      baselineSelectedCardIds: selection.baselineSelectedCardIds,
      expansionSelectedCardIds: selection.expansionSelectedCardIds,
      shadowSelectedIds: selectedIds
    });
  }
  return makeResult({
    effectiveSource: "retrieved_pool",
    outputCards: selection.cards.map(toPromptCard),
    selectedCards: selection.cards,
    channelResults: engineResult.channelResults,
    retainedReasons: selection.retainedReasons,
    baselineSelectedCardIds: selection.baselineSelectedCardIds,
    expansionSelectedCardIds: selection.expansionSelectedCardIds
  });
}
