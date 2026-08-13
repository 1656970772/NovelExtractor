import { compareStable } from "./normalize";
import { recallLexically, type LexicalRecallOptions } from "./lexicalRecall";
import { reciprocalRankFusion } from "./reciprocalRankFusion";
import type { CardRetrievalDocument, RecallChannelResult } from "./types";

export interface LexicalQueryView {
  queryId: string;
  text: string;
  weight?: number;
  limit?: number;
}

export interface MultiQueryLexicalRecallOptions
  extends Omit<LexicalRecallOptions, "limit"> {
  limit: number;
  perQueryLimit: number;
  rrfK: number;
  channelName?: string;
}

export function recallLexicallyByQueries(
  documents: readonly CardRetrievalDocument[],
  query: { views: readonly LexicalQueryView[]; excludedCardIds: readonly string[] },
  options: MultiQueryLexicalRecallOptions
): RecallChannelResult {
  const channelName = options.channelName ?? "lexical_multi";
  if (!channelName.trim()) throw new RangeError("multi-query lexical channel name must not be empty");
  if (!Number.isInteger(options.limit) || options.limit <= 0) {
    throw new RangeError("multi-query lexical limit must be a positive integer");
  }
  if (!Number.isInteger(options.perQueryLimit) || options.perQueryLimit <= 0) {
    throw new RangeError("multi-query lexical perQueryLimit must be a positive integer");
  }
  if (!Number.isFinite(options.rrfK) || options.rrfK <= 0) {
    throw new RangeError("multi-query lexical rrfK must be a positive finite number");
  }
  const ids = new Set<string>();
  const views = query.views
    .map((view) => ({ ...view, queryId: view.queryId.trim() }))
    .sort((left, right) => compareStable(left.queryId, right.queryId));
  for (const view of views) {
    if (!view.queryId || ids.has(view.queryId)) {
      throw new RangeError("multi-query lexical queryId values must be non-empty and unique");
    }
    ids.add(view.queryId);
    if (view.weight !== undefined && (!Number.isFinite(view.weight) || view.weight < 0)) {
      throw new RangeError("multi-query lexical view weights must be finite non-negative numbers");
    }
    if (view.limit !== undefined && (!Number.isInteger(view.limit) || view.limit <= 0)) {
      throw new RangeError("multi-query lexical view limits must be positive integers");
    }
  }
  const nonEmpty = views.filter((view) => view.text.trim() && (view.weight ?? 1) > 0);
  if (nonEmpty.length === 0) return { channel: channelName, candidates: [] };
  const channels = nonEmpty.map((view) => ({
    ...recallLexically(
      documents,
      { lexicalText: view.text, excludedCardIds: [...query.excludedCardIds] },
      {
        ...options,
        limit: view.limit ?? options.perQueryLimit
      }
    ),
    channel: `${channelName}:${view.queryId}`
  }));
  const fused = reciprocalRankFusion(channels, {
    rrfK: options.rrfK,
    channelWeights: Object.fromEntries(
      nonEmpty.map((view) => [`${channelName}:${view.queryId}`, view.weight ?? 1])
    )
  });
  return {
    channel: channelName,
    candidates: fused.slice(0, options.limit).map(({ cardId, score }) => ({ cardId, score }))
  };
}
