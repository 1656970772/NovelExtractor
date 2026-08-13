import { buildNormalizedNames, compareStable, normalizeName } from "./normalize";
import type {
  CardRetrievalDocument,
  CardRetrievalQuery,
  RecallChannelResult
} from "./types";

export interface NameRecallResult {
  exactName: RecallChannelResult;
  alias: RecallChannelResult;
}

export function recallByName(
  documents: readonly CardRetrievalDocument[],
  query: Pick<CardRetrievalQuery, "identityTexts" | "excludedCardIds">
): NameRecallResult {
  const excluded = new Set(query.excludedCardIds);
  const identities = new Set(query.identityTexts.map(normalizeName).filter(Boolean));
  const exact: Array<{ cardId: string; score: number; matchedTexts: string[] }> = [];
  const aliases: Array<{ cardId: string; score: number; matchedTexts: string[] }> = [];

  for (const document of documents) {
    if (excluded.has(document.cardId)) {
      continue;
    }
    const primaryName = normalizeName(document.cardName.replace(/[（(【\[].*$/u, ""));
    const normalizedNames = new Set([
      ...buildNormalizedNames(document.cardName),
      ...document.normalizedNames.map(normalizeName)
    ]);
    const exactMatches = [...identities].filter((identity) => identity === primaryName);
    const aliasMatches = [...identities].filter(
      (identity) => identity !== primaryName && normalizedNames.has(identity)
    );
    if (exactMatches.length > 0) {
      exact.push({ cardId: document.cardId, score: 1, matchedTexts: exactMatches.sort() });
    }
    if (aliasMatches.length > 0) {
      aliases.push({ cardId: document.cardId, score: 1, matchedTexts: aliasMatches.sort() });
    }
  }

  const stable = (left: { cardId: string }, right: { cardId: string }): number =>
    compareStable(left.cardId, right.cardId);
  return {
    exactName: { channel: "exact_name", candidates: exact.sort(stable) },
    alias: { channel: "alias", candidates: aliases.sort(stable) }
  };
}
