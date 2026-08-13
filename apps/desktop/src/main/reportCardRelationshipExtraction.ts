import { inspectMarkdownStructure } from "@novel-extractor/markdown";
import {
  compareStable,
  normalizeName,
  recallByMention,
  type CardRetrievalDocument,
  type CardRetrievalRelationDirection,
  type CardRetrievalRelationEdge
} from "@novel-extractor/retrieval";

export interface ReportCardRelationshipFieldRule {
  fieldNames: readonly string[];
  relationType: string;
  direction: CardRetrievalRelationDirection;
}

export interface ReportCardRelationshipExtractionPolicy {
  minTargetNameChars: number;
  stopTargetNames: readonly string[];
  fieldRules: readonly ReportCardRelationshipFieldRule[];
}

export interface ExtractReportCardRelationshipEdgesInput {
  cardMarkdown: string;
  documents: readonly CardRetrievalDocument[];
  policy: ReportCardRelationshipExtractionPolicy;
  excludedCardIds?: readonly string[];
}

interface MarkdownFieldSlice {
  name: string;
  start: number;
  end: number;
}

function normalizedFieldName(value: string): string {
  return normalizeName(
    value
      .replace(/^#{1,6}\s+/u, "")
      .replace(/^[-*+]\s+/u, "")
      .replace(/^\*\*|\*\*$/gu, "")
      .replace(/^__|__$/gu, "")
      .trim()
  );
}

function fieldNameFromLine(line: string): string | undefined {
  const trimmed = line.trim();
  const heading = /^#{4,6}\s+(.+?)\s*#*\s*$/u.exec(trimmed)?.[1];
  if (heading) return normalizedFieldName(heading);

  const bullet = /^[-*+]\s+(?:\*\*|__)?([^:：\r\n*]+?)(?:\*\*|__)?\s*[:：]/u.exec(trimmed)?.[1];
  if (bullet) return normalizedFieldName(bullet);

  const bold = /^(?:\*\*|__)([^:：\r\n*]+?)(?:\*\*|__)\s*[:：]/u.exec(trimmed)?.[1];
  return bold ? normalizedFieldName(bold) : undefined;
}

function markdownFieldSlices(markdown: string): MarkdownFieldSlice[] {
  const starts = inspectMarkdownStructure(markdown).lines.flatMap((line) => {
    if (line.insideFence) return [];
    const name = fieldNameFromLine(line.text);
    return name ? [{ name, start: line.start }] : [];
  });
  return starts.map((field, index) => ({
    ...field,
    end: starts[index + 1]?.start ?? markdown.length
  }));
}

function edgeIdentity(edge: CardRetrievalRelationEdge): string {
  return [
    normalizeName(edge.neighbor.keyType ?? ""),
    normalizeName(edge.neighbor.value),
    normalizeName(edge.relationType),
    edge.direction
  ].join("\u0000");
}

/**
 * Turns configured Markdown relationship fields into one-hop edges by looking
 * up only names that already exist in the target report. It does not attempt
 * open-ended entity extraction and therefore cannot invent graph nodes.
 */
export function extractReportCardRelationshipEdges(
  input: ExtractReportCardRelationshipEdgesInput
): CardRetrievalRelationEdge[] {
  if (input.policy.fieldRules.length === 0 || input.documents.length === 0) {
    return [];
  }
  const rulesByField = new Map<string, ReportCardRelationshipFieldRule[]>();
  for (const rule of input.policy.fieldRules) {
    for (const fieldName of rule.fieldNames) {
      const normalized = normalizedFieldName(fieldName);
      if (!normalized) continue;
      const rules = rulesByField.get(normalized) ?? [];
      rules.push(rule);
      rulesByField.set(normalized, rules);
    }
  }

  const edges = new Map<string, CardRetrievalRelationEdge>();
  for (const field of markdownFieldSlices(input.cardMarkdown)) {
    const rules = rulesByField.get(field.name) ?? [];
    if (rules.length === 0) continue;
    const recalled = recallByMention(
      input.documents,
      {
        mentionText: input.cardMarkdown.slice(field.start, field.end),
        excludedCardIds: [...(input.excludedCardIds ?? [])]
      },
      {
        minNameChars: input.policy.minTargetNameChars,
        stopNames: input.policy.stopTargetNames
      }
    );
    const cardIdsByMatchedText = new Map<string, Set<string>>();
    for (const candidate of recalled.candidates) {
      for (const matchedText of candidate.matchedTexts ?? []) {
        const cardIds = cardIdsByMatchedText.get(matchedText) ?? new Set<string>();
        cardIds.add(candidate.cardId);
        cardIdsByMatchedText.set(matchedText, cardIds);
      }
    }
    for (const [matchedText, cardIds] of cardIdsByMatchedText) {
      // A text-only edge cannot safely distinguish multiple same-name cards.
      // Skip ambiguous targets instead of fanning one relationship out to all
      // of them and polluting the shadow evaluation pool.
      if (cardIds.size !== 1) continue;
      for (const rule of rules) {
        const edge: CardRetrievalRelationEdge = {
          neighbor: { value: matchedText, keyType: "report_card" },
          relationType: rule.relationType,
          direction: rule.direction
        };
        edges.set(edgeIdentity(edge), edge);
      }
    }
  }
  return [...edges.entries()]
    .sort(([left], [right]) => compareStable(left, right))
    .map(([, edge]) => edge);
}
