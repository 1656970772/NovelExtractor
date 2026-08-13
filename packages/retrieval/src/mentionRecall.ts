import {
  buildNormalizedNames,
  compareStable,
  normalizeName,
  normalizeText,
  unicodeLength
} from "./normalize";
import type {
  CardRetrievalDocument,
  CardRetrievalQuery,
  RecallChannelResult
} from "./types";

export interface MentionRecallOptions {
  minNameChars?: number;
  allowSingleCharacterNames?: readonly string[];
  stopNames?: readonly string[];
}

const LATIN_OR_NUMBER = /[\p{Script=Latin}\p{N}]/u;
const LATIN_TOKEN_CONTINUATION = /[\p{Script=Latin}\p{N}_-]/u;

interface MentionSpan {
  start: number;
  end: number;
}

function mentionSpans(text: string, name: string): MentionSpan[] {
  const spans: MentionSpan[] = [];
  let offset = text.indexOf(name);
  while (offset >= 0) {
    const before = offset === 0 ? "" : text.slice(0, offset).at(-1) ?? "";
    const after = text.slice(offset + name.length).at(0) ?? "";
    const needsTokenBoundary = LATIN_OR_NUMBER.test(name);
    if (
      !needsTokenBoundary ||
      (!LATIN_TOKEN_CONTINUATION.test(before) && !LATIN_TOKEN_CONTINUATION.test(after))
    ) {
      spans.push({ start: offset, end: offset + name.length });
    }
    offset = text.indexOf(name, offset + 1);
  }
  return spans;
}

export function recallByMention(
  documents: readonly CardRetrievalDocument[],
  query: Pick<CardRetrievalQuery, "mentionText" | "excludedCardIds">,
  options: MentionRecallOptions = {}
): RecallChannelResult {
  const excluded = new Set(query.excludedCardIds);
  const minimumLength = options.minNameChars ?? 2;
  const allowedShortNames = new Set(
    (options.allowSingleCharacterNames ?? []).map(normalizeName)
  );
  const stopNames = new Set((options.stopNames ?? []).map(normalizeName));
  const text = normalizeText(query.mentionText);
  const candidates: Array<{ cardId: string; score: number; matchedTexts: string[] }> = [];
  const eligibleNamesByCard = new Map<string, string[]>();

  for (const document of documents) {
    if (excluded.has(document.cardId)) {
      continue;
    }
    const names = new Set([
      ...buildNormalizedNames(document.cardName),
      ...document.normalizedNames.map(normalizeName)
    ]);
    const eligibleNames = [...names]
      .filter(Boolean)
      .filter((name) => !stopNames.has(name))
      .filter(
        (name) => unicodeLength(name) >= minimumLength || allowedShortNames.has(name)
      )
      .sort(compareStable);
    eligibleNamesByCard.set(document.cardId, eligibleNames);
  }

  const spansByName = new Map<string, MentionSpan[]>();
  for (const name of new Set([...eligibleNamesByCard.values()].flat())) {
    const spans = mentionSpans(text, name);
    if (spans.length > 0) {
      spansByName.set(name, spans);
    }
  }
  const independentlyMentionedNames = new Set<string>();
  for (const [name, spans] of spansByName) {
    const longerSpans = [...spansByName.entries()]
      .filter(([otherName]) => unicodeLength(otherName) > unicodeLength(name))
      .flatMap(([, otherSpans]) => otherSpans);
    const hasIndependentSpan = spans.some(
      (span) =>
        !longerSpans.some(
          (longerSpan) =>
            longerSpan.start <= span.start && longerSpan.end >= span.end
        )
    );
    if (hasIndependentSpan) {
      independentlyMentionedNames.add(name);
    }
  }

  for (const document of documents) {
    if (excluded.has(document.cardId)) {
      continue;
    }
    const matchedNames = (eligibleNamesByCard.get(document.cardId) ?? [])
      .filter((name) => independentlyMentionedNames.has(name))
      .sort(
        (left, right) => unicodeLength(right) - unicodeLength(left) || compareStable(left, right)
      );
    if (matchedNames.length > 0) {
      candidates.push({
        cardId: document.cardId,
        score: Math.max(...matchedNames.map(unicodeLength)),
        matchedTexts: matchedNames
      });
    }
  }

  candidates.sort(
    (left, right) => right.score - left.score || compareStable(left.cardId, right.cardId)
  );
  return { channel: "mention", candidates };
}
