export interface NormalizeTextOptions {
  caseFold?: boolean;
  whitespace?: "preserve" | "collapse" | "remove";
}

const BRACKET_PATTERN = /[（(【\[]([^）)】\]]+)[）)】\]]/gu;
const ALIAS_PREFIX_PATTERN = /^(?:又名|别名|亦称|简称|旧称|英文名)\s*[:：]?\s*/u;

/**
 * Applies the same deterministic Unicode and width normalization to indexed
 * text and queries. NFKC performs full-width/half-width folding; the final NFC
 * pass gives callers a stable composed representation.
 */
export function normalizeText(
  input: string,
  options: NormalizeTextOptions = {}
): string {
  const caseFold = options.caseFold ?? true;
  const whitespace = options.whitespace ?? "collapse";
  let normalized = input.normalize("NFKC").normalize("NFC");
  if (caseFold) {
    normalized = normalized.toLocaleLowerCase("und");
  }
  if (whitespace === "collapse") {
    normalized = normalized.replace(/\s+/gu, " ").trim();
  } else if (whitespace === "remove") {
    normalized = normalized.replace(/\s+/gu, "");
  }
  return normalized;
}

export function normalizeName(input: string): string {
  return normalizeText(input).replace(
    /(\p{Script=Han})\s+(?=\p{Script=Han})/gu,
    "$1"
  );
}

export function unicodeLength(input: string): number {
  return Array.from(input).length;
}

/** Locale-independent ordering for reproducible indexes and tests. */
export function compareStable(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function extractBracketAliases(cardName: string): string[] {
  const aliases: string[] = [];
  for (const match of cardName.matchAll(BRACKET_PATTERN)) {
    const content = match[1]?.replace(ALIAS_PREFIX_PATTERN, "") ?? "";
    for (const part of content.split(/[、,，/；;|]/u)) {
      const value = normalizeName(part);
      if (value) {
        aliases.push(value);
      }
    }
  }
  return [...new Set(aliases)].sort(compareStable);
}

export function buildNormalizedNames(
  cardName: string,
  configuredAliases: readonly string[] = []
): string[] {
  const titleWithoutBrackets = cardName.replace(BRACKET_PATTERN, " ");
  const values = [
    normalizeName(titleWithoutBrackets),
    normalizeName(cardName),
    ...extractBracketAliases(cardName),
    ...configuredAliases.map(normalizeName)
  ].filter(Boolean);
  return [...new Set(values)].sort(compareStable);
}
