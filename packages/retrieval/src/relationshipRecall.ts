import { compareStable, normalizeText, type NormalizeTextOptions } from "./normalize";
import type {
  CardRetrievalRelationDirection,
  CardRetrievalRelationEdge,
  ChannelCandidate,
  RecallChannelResult
} from "./types";

/** A pre-parsed, domain-neutral graph key. */
export interface RelationKey {
  value: string;
  /** Optional namespace used to prevent equal text from different domains matching. */
  keyType?: string;
}

/** Direction is relative to the candidate or card that owns the edge. */
export type RelationDirection = CardRetrievalRelationDirection;

/** A pre-parsed one-hop edge from its owning candidate or card to a neighboring key. */
export interface RelationEdge extends CardRetrievalRelationEdge {
  neighbor: RelationKey;
}

export interface RelationshipRecallDocument {
  cardId: string;
  keys: readonly RelationKey[];
  edges?: readonly RelationEdge[];
}

export interface RelationshipRecallQuery {
  keys: readonly RelationKey[];
  edges?: readonly RelationEdge[];
  excludedCardIds: readonly string[];
}

export type RelationshipMatchKind =
  | "query_edge_to_document_key"
  | "query_key_to_document_edge";

export type RelationEdgeOwner = "query" | "document";

export interface RelationshipRecallReason {
  kind: RelationshipMatchKind;
  keyType?: string;
  relationType: string;
  /** Identifies whose point of view the direction uses. */
  edgeOwner: RelationEdgeOwner;
  /** Direction relative to edgeOwner, never rewritten during traversal. */
  direction: RelationDirection;
  evidenceCount: number;
  contribution: number;
}

export interface RelationshipChannelCandidate extends ChannelCandidate {
  reasons: RelationshipRecallReason[];
}

export interface RelationshipRecallResult extends RecallChannelResult {
  candidates: RelationshipChannelCandidate[];
}

export interface RelationshipRecallOptions {
  channelName?: string;
  keyNormalization?: NormalizeTextOptions;
  /** By default, typed keys only match the same type and untyped keys match untyped keys. */
  keyTypeMatching?: "exact" | "compatible" | "ignore";
  allowedRelationTypes?: readonly string[];
  allowedDirections?: readonly RelationDirection[];
  matchWeights?: Partial<Record<RelationshipMatchKind, number>>;
  relationTypeWeights?: Readonly<Record<string, number>>;
  directionWeights?: Partial<Record<RelationDirection, number>>;
}

interface NormalizedKey {
  value: string;
  keyType?: string;
}

interface NormalizedEdge {
  neighbor: NormalizedKey;
  relationType: string;
  direction: RelationDirection;
}

const MATCH_KINDS: readonly RelationshipMatchKind[] = [
  "query_edge_to_document_key",
  "query_key_to_document_edge"
];

const DIRECTIONS: readonly RelationDirection[] = ["outbound", "inbound", "undirected"];

function assertWeight(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number`);
  }
  return value;
}

function normalizeKey(
  key: RelationKey,
  normalization: NormalizeTextOptions
): NormalizedKey | undefined {
  const value = normalizeText(key.value, normalization);
  if (!value) {
    return undefined;
  }
  const keyType = key.keyType ? normalizeText(key.keyType) : undefined;
  return { value, ...(keyType ? { keyType } : {}) };
}

function normalizeEdge(
  edge: RelationEdge,
  normalization: NormalizeTextOptions
): NormalizedEdge | undefined {
  const neighbor = normalizeKey(edge.neighbor, normalization);
  const relationType = normalizeText(edge.relationType);
  if (!neighbor || !relationType) {
    return undefined;
  }
  return { neighbor, relationType, direction: edge.direction };
}

function keysMatch(
  left: NormalizedKey,
  right: NormalizedKey,
  mode: NonNullable<RelationshipRecallOptions["keyTypeMatching"]>
): boolean {
  if (left.value !== right.value) {
    return false;
  }
  if (mode === "ignore") {
    return true;
  }
  if (mode === "compatible") {
    return !left.keyType || !right.keyType || left.keyType === right.keyType;
  }
  return left.keyType === right.keyType;
}

function keyIdentity(key: NormalizedKey): string {
  return [key.keyType ?? "", key.value].join("\u0000");
}

function edgeIdentity(edge: NormalizedEdge): string {
  return [keyIdentity(edge.neighbor), edge.relationType, edge.direction].join("\u0000");
}

function uniqueByIdentity<T>(
  values: readonly T[],
  identity: (value: T) => string
): T[] {
  const unique = new Map<string, T>();
  for (const value of values) {
    const id = identity(value);
    if (!unique.has(id)) unique.set(id, value);
  }
  return [...unique.entries()]
    .sort(([left], [right]) => compareStable(left, right))
    .map(([, value]) => value);
}

function publicReasonIdentity(reason: RelationshipRecallReason): string {
  return [
    reason.kind,
    reason.keyType ?? "",
    reason.relationType,
    reason.edgeOwner,
    reason.direction
  ].join("\u0000");
}

function compareReasons(
  left: RelationshipRecallReason,
  right: RelationshipRecallReason
): number {
  return (
    right.contribution - left.contribution ||
    compareStable(publicReasonIdentity(left), publicReasonIdentity(right))
  );
}

/**
 * Recalls cards through pre-parsed relationship keys and one-hop edges.
 *
 * The channel is deliberately unaware of template fields or domain concepts.
 * Callers parse those into keys/edges before invoking it.
 */
export function recallByRelationship(
  documents: readonly RelationshipRecallDocument[],
  query: RelationshipRecallQuery,
  options: RelationshipRecallOptions = {}
): RelationshipRecallResult {
  const channelName = options.channelName ?? "relationship";
  if (!channelName.trim()) {
    throw new RangeError("channelName must not be empty");
  }
  const normalization = options.keyNormalization ?? {};
  const keyTypeMatching = options.keyTypeMatching ?? "exact";
  const excluded = new Set(query.excludedCardIds);
  const allowedTypes = options.allowedRelationTypes
    ? new Set(options.allowedRelationTypes.map((value) => normalizeText(value)).filter(Boolean))
    : undefined;
  const allowedDirections = options.allowedDirections
    ? new Set(options.allowedDirections)
    : undefined;
  const matchWeights = Object.fromEntries(
    MATCH_KINDS.map((kind) => [
      kind,
      assertWeight(options.matchWeights?.[kind] ?? 1, `match weight for ${kind}`)
    ])
  ) as Record<RelationshipMatchKind, number>;
  const directionWeights = Object.fromEntries(
    DIRECTIONS.map((direction) => [
      direction,
      assertWeight(
        options.directionWeights?.[direction] ?? 1,
        `direction weight for ${direction}`
      )
    ])
  ) as Record<RelationDirection, number>;
  const relationTypeWeights = new Map(
    Object.entries(options.relationTypeWeights ?? {}).map(([relationType, weight]) => [
      normalizeText(relationType),
      assertWeight(weight, `relation type weight for ${relationType}`)
    ])
  );

  const queryKeys = uniqueByIdentity(
    query.keys
      .map((key) => normalizeKey(key, normalization))
      .filter((key): key is NormalizedKey => Boolean(key)),
    keyIdentity
  );
  const queryEdges = uniqueByIdentity(
    (query.edges ?? [])
      .map((edge) => normalizeEdge(edge, normalization))
      .filter((edge): edge is NormalizedEdge => Boolean(edge)),
    edgeIdentity
  );
  interface ReasonAccumulator {
    reason: RelationshipRecallReason;
    evidenceIds: Set<string>;
  }
  const reasonsByCard = new Map<string, Map<string, ReasonAccumulator>>();

  const addReason = (
    cardId: string,
    reason: Omit<RelationshipRecallReason, "evidenceCount" | "contribution">,
    evidenceId: string,
    unitContribution: number
  ): void => {
    if (unitContribution <= 0) return;
    const reasons = reasonsByCard.get(cardId) ?? new Map<string, ReasonAccumulator>();
    const identity = publicReasonIdentity({
      ...reason,
      evidenceCount: 1,
      contribution: unitContribution
    });
    const accumulator = reasons.get(identity) ?? {
      reason: { ...reason, evidenceCount: 0, contribution: 0 },
      evidenceIds: new Set<string>()
    };
    if (!accumulator.evidenceIds.has(evidenceId)) {
      accumulator.evidenceIds.add(evidenceId);
      accumulator.reason.evidenceCount += 1;
      accumulator.reason.contribution += unitContribution;
    }
    reasons.set(identity, accumulator);
    reasonsByCard.set(cardId, reasons);
  };

  const edgeContribution = (
    kind: RelationshipMatchKind,
    relationType: string,
    direction: RelationDirection
  ): number | undefined => {
    if (allowedTypes && !allowedTypes.has(relationType)) return undefined;
    if (allowedDirections && !allowedDirections.has(direction)) return undefined;
    return (
      matchWeights[kind] *
      (relationTypeWeights.get(relationType) ?? 1) *
      directionWeights[direction]
    );
  };

  for (const document of documents) {
    if (excluded.has(document.cardId)) continue;
    const documentKeys = uniqueByIdentity(
      document.keys
        .map((key) => normalizeKey(key, normalization))
        .filter((key): key is NormalizedKey => Boolean(key)),
      keyIdentity
    );
    const documentEdges = uniqueByIdentity(
      (document.edges ?? [])
        .map((edge) => normalizeEdge(edge, normalization))
        .filter((edge): edge is NormalizedEdge => Boolean(edge)),
      edgeIdentity
    );

    for (const edge of queryEdges) {
      for (const documentKey of documentKeys) {
        if (!keysMatch(edge.neighbor, documentKey, keyTypeMatching)) continue;
        const contribution = edgeContribution(
          "query_edge_to_document_key",
          edge.relationType,
          edge.direction
        );
        if (contribution === undefined) continue;
        addReason(
          document.cardId,
          {
            kind: "query_edge_to_document_key",
            ...(edge.neighbor.keyType ? { keyType: edge.neighbor.keyType } : {}),
            relationType: edge.relationType,
            edgeOwner: "query",
            direction: edge.direction
          },
          `query-edge:${edgeIdentity(edge)}`,
          contribution
        );
      }
    }

    for (const queryKey of queryKeys) {
      for (const edge of documentEdges) {
        if (!keysMatch(queryKey, edge.neighbor, keyTypeMatching)) continue;
        const contribution = edgeContribution(
          "query_key_to_document_edge",
          edge.relationType,
          edge.direction
        );
        if (contribution === undefined) continue;
        addReason(
          document.cardId,
          {
            kind: "query_key_to_document_edge",
            ...(edge.neighbor.keyType ? { keyType: edge.neighbor.keyType } : {}),
            relationType: edge.relationType,
            edgeOwner: "document",
            direction: edge.direction
          },
          `document-edge:${edgeIdentity(edge)}`,
          contribution
        );
      }
    }
  }

  const candidates = [...reasonsByCard.entries()].map(([cardId, reasonMap]) => {
    const reasons = [...reasonMap.values()].map(({ reason }) => reason).sort(compareReasons);
    return {
      cardId,
      score: reasons.reduce((total, reason) => total + reason.contribution, 0),
      reasons
    };
  });
  candidates.sort(
    (left, right) => right.score - left.score || compareStable(left.cardId, right.cardId)
  );
  return { channel: channelName, candidates };
}
