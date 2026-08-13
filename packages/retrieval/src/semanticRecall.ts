import { compareStable } from "./normalize";
import type { RecallChannelResult } from "./types";

export interface SemanticRecallDocument {
  cardId: string;
  vector: readonly number[];
  /** True only when the producer has normalized this vector to unit length. */
  normalized: boolean;
}

export interface SemanticRecallQuery {
  vector: readonly number[];
  /** True only when the producer has normalized this vector to unit length. */
  normalized: boolean;
  excludedCardIds: readonly string[];
}

export interface SemanticRecallOptions {
  limit: number;
  minSimilarity: number;
}

export type SemanticRecallValidationErrorCode =
  | "INVALID_LIMIT"
  | "INVALID_MIN_SIMILARITY"
  | "EMPTY_CARD_ID"
  | "DUPLICATE_CARD_ID"
  | "EMPTY_VECTOR"
  | "DIMENSION_MISMATCH"
  | "NON_FINITE_COMPONENT"
  | "NON_FINITE_NORM"
  | "ZERO_NORM"
  | "NORMALIZED_NORM_MISMATCH";

export interface SemanticRecallValidationErrorDetails {
  cardId?: string;
  expectedDimension?: number;
  actualDimension?: number;
  componentIndex?: number;
}

/**
 * A diagnostic error that intentionally never includes vector components.
 * Semantic recall is fail-fast: it never returns a partial ranking from a
 * malformed vector index.
 */
export class SemanticRecallValidationError extends Error {
  readonly code: SemanticRecallValidationErrorCode;
  readonly cardId?: string;
  readonly expectedDimension?: number;
  readonly actualDimension?: number;
  readonly componentIndex?: number;

  constructor(
    code: SemanticRecallValidationErrorCode,
    message: string,
    details: SemanticRecallValidationErrorDetails = {}
  ) {
    super(message);
    this.name = "SemanticRecallValidationError";
    this.code = code;
    this.cardId = details.cardId;
    this.expectedDimension = details.expectedDimension;
    this.actualDimension = details.actualDimension;
    this.componentIndex = details.componentIndex;
  }
}

const UNIT_NORM_TOLERANCE = 1e-6;

interface ValidatedVector {
  vector: readonly number[];
  norm: number;
}

function validateVector(
  vector: readonly number[],
  normalized: boolean,
  expectedDimension: number | undefined,
  cardId?: string
): ValidatedVector {
  if (vector.length === 0) {
    throw new SemanticRecallValidationError("EMPTY_VECTOR", "semantic vector must not be empty", {
      ...(cardId ? { cardId } : {})
    });
  }
  if (expectedDimension !== undefined && vector.length !== expectedDimension) {
    throw new SemanticRecallValidationError(
      "DIMENSION_MISMATCH",
      "semantic vector dimension does not match the query",
      {
        ...(cardId ? { cardId } : {}),
        expectedDimension,
        actualDimension: vector.length
      }
    );
  }
  // Scaled sum-of-squares avoids overflowing on large but finite components.
  let scale = 0;
  let scaledSquareSum = 1;
  for (let componentIndex = 0; componentIndex < vector.length; componentIndex += 1) {
    const component = vector[componentIndex];
    if (!Number.isFinite(component)) {
      throw new SemanticRecallValidationError(
        "NON_FINITE_COMPONENT",
        "semantic vector contains a non-finite component",
        {
          ...(cardId ? { cardId } : {}),
          componentIndex
        }
      );
    }
    const absolute = Math.abs(component);
    if (absolute === 0) continue;
    if (scale < absolute) {
      scaledSquareSum = 1 + scaledSquareSum * (scale / absolute) ** 2;
      scale = absolute;
    } else {
      scaledSquareSum += (absolute / scale) ** 2;
    }
  }
  if (scale === 0) {
    throw new SemanticRecallValidationError(
      "ZERO_NORM",
      "semantic vector must have a non-zero norm",
      { ...(cardId ? { cardId } : {}) }
    );
  }
  const norm = scale * Math.sqrt(scaledSquareSum);
  if (!Number.isFinite(norm)) {
    throw new SemanticRecallValidationError(
      "NON_FINITE_NORM",
      "semantic vector norm exceeds the finite numeric range",
      { ...(cardId ? { cardId } : {}) }
    );
  }
  if (normalized && Math.abs(norm - 1) > UNIT_NORM_TOLERANCE) {
    throw new SemanticRecallValidationError(
      "NORMALIZED_NORM_MISMATCH",
      "semantic vector marked normalized is not unit length",
      { ...(cardId ? { cardId } : {}) }
    );
  }
  return { vector, norm };
}

function cosineSimilarity(left: ValidatedVector, right: ValidatedVector): number {
  let dotProduct = 0;
  for (let index = 0; index < left.vector.length; index += 1) {
    dotProduct +=
      (left.vector[index] / left.norm) * (right.vector[index] / right.norm);
  }
  // Clamp only floating-point drift outside the mathematical cosine range.
  return Math.max(-1, Math.min(1, dotProduct));
}

/**
 * Performs deterministic, in-memory cosine recall without mutating its inputs.
 * Every document is validated before filtering or scoring; one malformed index
 * vector causes a typed whole-call failure instead of a contaminated partial result.
 */
export function recallSemantically(
  documents: readonly SemanticRecallDocument[],
  query: SemanticRecallQuery,
  options: SemanticRecallOptions
): RecallChannelResult {
  if (!Number.isInteger(options.limit) || options.limit <= 0) {
    throw new SemanticRecallValidationError(
      "INVALID_LIMIT",
      "semantic recall limit must be a positive integer"
    );
  }
  if (
    !Number.isFinite(options.minSimilarity) ||
    options.minSimilarity < -1 ||
    options.minSimilarity > 1
  ) {
    throw new SemanticRecallValidationError(
      "INVALID_MIN_SIMILARITY",
      "semantic recall minSimilarity must be between -1 and 1"
    );
  }

  const queryVector = validateVector(query.vector, query.normalized, undefined);
  const seenCardIds = new Set<string>();
  const validatedDocuments = documents.map((document) => {
    if (!document.cardId.trim()) {
      throw new SemanticRecallValidationError(
        "EMPTY_CARD_ID",
        "semantic recall document cardId must not be empty"
      );
    }
    if (seenCardIds.has(document.cardId)) {
      throw new SemanticRecallValidationError(
        "DUPLICATE_CARD_ID",
        "semantic recall document cardId must be unique",
        { cardId: document.cardId }
      );
    }
    seenCardIds.add(document.cardId);
    return {
      cardId: document.cardId,
      vector: validateVector(
        document.vector,
        document.normalized,
        queryVector.vector.length,
        document.cardId
      )
    };
  });

  const excluded = new Set(query.excludedCardIds);
  const candidates = validatedDocuments
    .filter((document) => !excluded.has(document.cardId))
    .map((document) => ({
      cardId: document.cardId,
      score: cosineSimilarity(queryVector, document.vector)
    }))
    .filter((candidate) => candidate.score >= options.minSimilarity)
    .sort(
      (left, right) => right.score - left.score || compareStable(left.cardId, right.cardId)
    )
    .slice(0, options.limit);

  return { channel: "semantic", candidates };
}
