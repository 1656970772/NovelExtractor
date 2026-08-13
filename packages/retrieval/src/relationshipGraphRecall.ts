import { compareStable } from "./normalize";
import {
  recallByRelationship,
  type RelationshipRecallDocument,
  type RelationshipRecallOptions,
  type RelationshipRecallQuery
} from "./relationshipRecall";
import type { RecallChannelResult } from "./types";

export interface RelationshipGraphRecallOptions extends RelationshipRecallOptions {
  maxHops: number;
  hopDecay: number;
  seedCardIds?: readonly string[];
  limit?: number;
}

function validateOptions(options: RelationshipGraphRecallOptions): void {
  if (!Number.isInteger(options.maxHops) || options.maxHops <= 0) {
    throw new RangeError("relationship graph maxHops must be a positive integer");
  }
  if (!Number.isFinite(options.hopDecay) || options.hopDecay <= 0 || options.hopDecay > 1) {
    throw new RangeError("relationship graph hopDecay must be in (0, 1]");
  }
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit <= 0)) {
    throw new RangeError("relationship graph limit must be a positive integer");
  }
}

/**
 * Performs bounded, decayed graph expansion around an ordinary one-hop
 * relationship query and a small set of unambiguous seed cards.
 */
export function recallByRelationshipGraph(
  documents: readonly RelationshipRecallDocument[],
  query: RelationshipRecallQuery,
  options: RelationshipGraphRecallOptions
): RecallChannelResult {
  validateOptions(options);
  const channel = options.channelName ?? "relationship";
  const excluded = new Set(query.excludedCardIds);
  const documentsById = new Map(documents.map((document) => [document.cardId, document] as const));
  const seedIds = new Set(
    (options.seedCardIds ?? []).filter(
      (cardId) => !excluded.has(cardId) && documentsById.has(cardId)
    )
  );
  const scores = new Map<string, number>();
  const visited = new Set(seedIds);
  const relationOptions: RelationshipRecallOptions = {
    ...options,
    channelName: channel
  };
  const add = (
    result: RecallChannelResult,
    multiplier: number,
    nextFrontier: Set<string>
  ): void => {
    for (const candidate of result.candidates) {
      if (seedIds.has(candidate.cardId) || excluded.has(candidate.cardId)) continue;
      scores.set(candidate.cardId, (scores.get(candidate.cardId) ?? 0) + candidate.score * multiplier);
      if (!visited.has(candidate.cardId)) nextFrontier.add(candidate.cardId);
    }
  };

  let frontier = new Set<string>();
  add(recallByRelationship(documents, query, relationOptions), 1, frontier);

  const seedDocuments = [...seedIds]
    .map((cardId) => documentsById.get(cardId))
    .filter((document): document is RelationshipRecallDocument => document !== undefined);
  if (seedDocuments.length > 0) {
    add(
      recallByRelationship(
        documents,
        {
          keys: seedDocuments.flatMap((document) => document.keys),
          edges: seedDocuments.flatMap((document) => document.edges ?? []),
          excludedCardIds: query.excludedCardIds
        },
        relationOptions
      ),
      1,
      frontier
    );
  }

  for (let depth = 2; depth <= options.maxHops && frontier.size > 0; depth += 1) {
    const frontierDocuments = [...frontier]
      .map((cardId) => documentsById.get(cardId))
      .filter((document): document is RelationshipRecallDocument => document !== undefined);
    for (const cardId of frontier) visited.add(cardId);
    const nextFrontier = new Set<string>();
    add(
      recallByRelationship(
        documents,
        {
          keys: frontierDocuments.flatMap((document) => document.keys),
          edges: frontierDocuments.flatMap((document) => document.edges ?? []),
          excludedCardIds: query.excludedCardIds
        },
        relationOptions
      ),
      options.hopDecay ** (depth - 1),
      nextFrontier
    );
    frontier = nextFrontier;
  }

  const candidates = [...scores]
    .map(([cardId, score]) => ({ cardId, score }))
    .filter((candidate) => candidate.score > 0)
    .sort(
      (left, right) => right.score - left.score || compareStable(left.cardId, right.cardId)
    )
    .slice(0, options.limit);
  return { channel, candidates };
}
