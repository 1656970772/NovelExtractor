import { compareStable, normalizeText } from "./normalize";
import type {
  CardRetrievalDocument,
  CardRetrievalQuery,
  RecallChannelResult
} from "./types";

export interface LexicalFieldWeights {
  cardName: number;
  summary: number;
  lexicalText: number;
}

export interface LexicalRecallOptions {
  limit: number;
  chineseNgrams?: readonly number[];
  k1?: number;
  b?: number;
  fieldWeights?: Partial<LexicalFieldWeights>;
}

const SEGMENT_PATTERN = /\p{Script=Han}+|[\p{Script=Latin}\p{N}]+/gu;

export function tokenizeLexicalText(
  input: string,
  chineseNgrams: readonly number[] = [2, 3]
): string[] {
  const normalizedNgrams = [...new Set(chineseNgrams)].sort((a, b) => a - b);
  if (
    normalizedNgrams.length === 0 ||
    normalizedNgrams.some((size) => !Number.isInteger(size) || size <= 0)
  ) {
    throw new RangeError("chineseNgrams must contain positive integers");
  }
  const text = normalizeText(input);
  const tokens: string[] = [];
  for (const match of text.matchAll(SEGMENT_PATTERN)) {
    const segment = match[0];
    if (/^\p{Script=Han}+$/u.test(segment)) {
      const characters = Array.from(segment);
      for (const size of normalizedNgrams) {
        for (let index = 0; index + size <= characters.length; index += 1) {
          tokens.push(characters.slice(index, index + size).join(""));
        }
      }
    } else {
      tokens.push(segment);
    }
  }
  return tokens;
}

function addWeightedTokens(
  destination: Map<string, number>,
  tokens: readonly string[],
  weight: number
): number {
  for (const token of tokens) {
    destination.set(token, (destination.get(token) ?? 0) + weight);
  }
  return tokens.length * weight;
}

interface CompiledLexicalStatistic {
  document: CardRetrievalDocument;
  termFrequency: Map<string, number>;
  weightedLength: number;
}

interface CompiledLexicalCorpus {
  statistics: CompiledLexicalStatistic[];
  statisticsById: Map<string, CompiledLexicalStatistic>;
  postings: Map<string, Array<{ cardId: string; frequency: number }>>;
  totalWeightedLength: number;
}

const compiledCorpora = new WeakMap<
  readonly CardRetrievalDocument[],
  Map<string, CompiledLexicalCorpus>
>();

function compileLexicalCorpus(
  documents: readonly CardRetrievalDocument[],
  ngrams: readonly number[],
  weights: LexicalFieldWeights
): CompiledLexicalCorpus {
  const cacheKey = JSON.stringify({ ngrams, weights });
  const cached = compiledCorpora.get(documents)?.get(cacheKey);
  if (cached) return cached;

  const statistics = documents.map((document) => {
    const termFrequency = new Map<string, number>();
    let weightedLength = 0;
    weightedLength += addWeightedTokens(
      termFrequency,
      tokenizeLexicalText(document.cardName, ngrams),
      weights.cardName
    );
    weightedLength += addWeightedTokens(
      termFrequency,
      tokenizeLexicalText(document.summary, ngrams),
      weights.summary
    );
    weightedLength += addWeightedTokens(
      termFrequency,
      tokenizeLexicalText(document.lexicalText, ngrams),
      weights.lexicalText
    );
    return { document, termFrequency, weightedLength };
  });
  const postings = new Map<string, Array<{ cardId: string; frequency: number }>>();
  for (const statistic of statistics) {
    for (const [token, frequency] of statistic.termFrequency) {
      const posting = postings.get(token) ?? [];
      posting.push({ cardId: statistic.document.cardId, frequency });
      postings.set(token, posting);
    }
  }
  const compiled: CompiledLexicalCorpus = {
    statistics,
    statisticsById: new Map(
      statistics.map((statistic) => [statistic.document.cardId, statistic] as const)
    ),
    postings,
    totalWeightedLength: statistics.reduce(
      (total, statistic) => total + statistic.weightedLength,
      0
    )
  };
  const cache = compiledCorpora.get(documents) ?? new Map<string, CompiledLexicalCorpus>();
  cache.set(cacheKey, compiled);
  compiledCorpora.set(documents, cache);
  return compiled;
}

export function recallLexically(
  documents: readonly CardRetrievalDocument[],
  query: Pick<CardRetrievalQuery, "lexicalText" | "excludedCardIds">,
  options: LexicalRecallOptions
): RecallChannelResult {
  if (!Number.isInteger(options.limit) || options.limit <= 0) {
    throw new RangeError("lexical recall limit must be a positive integer");
  }
  const ngrams = options.chineseNgrams ?? [2, 3];
  const k1 = options.k1 ?? 1.2;
  const b = options.b ?? 0.75;
  if (!(k1 > 0) || b < 0 || b > 1) {
    throw new RangeError("BM25 requires k1 > 0 and 0 <= b <= 1");
  }
  const weights: LexicalFieldWeights = {
    cardName: options.fieldWeights?.cardName ?? 3,
    summary: options.fieldWeights?.summary ?? 2,
    lexicalText: options.fieldWeights?.lexicalText ?? 1
  };
  if (Object.values(weights).some((weight) => !Number.isFinite(weight) || weight < 0)) {
    throw new RangeError("lexical field weights must be finite non-negative numbers");
  }

  const corpus = compileLexicalCorpus(documents, ngrams, weights);
  const excluded = new Set(query.excludedCardIds);
  const excludedStatistics = [...excluded]
    .map((cardId) => corpus.statisticsById.get(cardId))
    .filter((statistic): statistic is CompiledLexicalStatistic => statistic !== undefined);
  const visibleDocumentCount = corpus.statistics.length - excludedStatistics.length;
  if (visibleDocumentCount === 0) {
    return { channel: "lexical", candidates: [] };
  }

  const queryTerms = [...new Set(tokenizeLexicalText(query.lexicalText, ngrams))];
  const averageLength =
    (corpus.totalWeightedLength -
      excludedStatistics.reduce((total, statistic) => total + statistic.weightedLength, 0)) /
    visibleDocumentCount;
  const scores = new Map<string, number>();
  for (const token of queryTerms) {
    const visiblePosting = (corpus.postings.get(token) ?? []).filter(
      ({ cardId }) => !excluded.has(cardId)
    );
    const containingDocuments = visiblePosting.length;
    if (containingDocuments === 0) continue;
    const inverseDocumentFrequency = Math.log(
      1 +
        (visibleDocumentCount - containingDocuments + 0.5) /
          (containingDocuments + 0.5)
    );
    for (const { cardId, frequency } of visiblePosting) {
      const statistic = corpus.statisticsById.get(cardId)!;
      const lengthRatio = averageLength === 0 ? 1 : statistic.weightedLength / averageLength;
      const contribution =
        inverseDocumentFrequency *
        ((frequency * (k1 + 1)) /
          (frequency + k1 * (1 - b + b * lengthRatio)));
      scores.set(cardId, (scores.get(cardId) ?? 0) + contribution);
    }
  }
  const candidates = [...scores]
    .map(([cardId, score]) => ({ cardId, score }))
    .filter((candidate) => candidate.score > 0)
    .sort(
      (left, right) => right.score - left.score || compareStable(left.cardId, right.cardId)
    )
    .slice(0, options.limit);
  return { channel: "lexical", candidates };
}
