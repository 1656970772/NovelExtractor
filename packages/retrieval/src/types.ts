export interface CardRetrievalDocument {
  cardId: string;
  cardHash: string;
  cardName: string;
  normalizedNames: string[];
  summary: string;
  lexicalText: string;
  embeddingText: string;
  relationKeys: string[];
  relationEdges?: CardRetrievalRelationEdge[];
}

export interface CardRetrievalQuery {
  candidateId: string;
  identityTexts: string[];
  mentionText: string;
  lexicalText: string;
  embeddingTexts: string[];
  relationKeys: string[];
  relationEdges?: CardRetrievalRelationEdge[];
  excludedCardIds: string[];
}

/** Direction is relative to the document or query that owns the edge. */
export type CardRetrievalRelationDirection = "outbound" | "inbound" | "undirected";

/**
 * A domain-neutral, pre-parsed one-hop relationship. The neighbor is an
 * identity key, not a report-card id, so the index remains fully rebuildable.
 */
export interface CardRetrievalRelationEdge {
  neighbor: {
    value: string;
    keyType?: string;
  };
  relationType: string;
  direction: CardRetrievalRelationDirection;
}

export interface ChannelCandidate {
  cardId: string;
  score: number;
  matchedTexts?: string[];
}

export interface RecallChannelResult {
  channel: string;
  candidates: ChannelCandidate[];
}

export interface FusedCandidate {
  cardId: string;
  score: number;
  bestRank: number;
  channelRanks: Record<string, number>;
  channelScores: Record<string, number>;
}

export type RetainedReason = "exact_name" | "alias" | "mention";

export type RetainedReasons = ReadonlyMap<string, readonly RetainedReason[]>;

export interface CandidatePoolCard {
  cardId: string;
  cardName: string;
  summary: string;
  fusedScore: number;
  retainedReasons: string[];
}

export interface CandidatePoolResult {
  cards: CandidatePoolCard[];
  selectedCardIds: string[];
  serializedChars: number;
  stoppedBy:
    | "exhausted"
    | "max_candidates"
    | "character_budget"
    | "relative_score_floor"
    | "rank_gap";
}

export interface MonotonicCandidateExpansionResult {
  cards: CandidatePoolCard[];
  selectedCardIds: string[];
  baselineSelectedCardIds: string[];
  expansionSelectedCardIds: string[];
  serializedChars: number;
  stoppedBy: "exhausted" | "max_additional_candidates" | "character_budget";
}
