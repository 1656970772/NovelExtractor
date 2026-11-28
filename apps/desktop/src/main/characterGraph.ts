import { createHash } from "node:crypto";
import {
  DEFAULT_CHARACTER_GRAPH_POLICY,
  type CharacterGraphPolicy,
  type CharacterGraphRelationRule
} from "@novel-extractor/config";
import { normalizeName, compareStable } from "@novel-extractor/retrieval";
import { parseMarkdownFieldBlocks, parseReportCards, type ReportCard } from "@novel-extractor/tools";
import type { CharacterGraphDto, GraphPersonDto, GraphRelationDto, GraphSourceDto } from "../shared/graphTypes";

export interface BuildCharacterGraphInput {
  bookId: string;
  generatedAt: string;
  reports: Array<{ reportId: string; reportName: string; relativePath: string; content: string }>;
  policy?: CharacterGraphPolicy;
}

interface CardField { name: string; value: string }
interface PreparedCard {
  card: ReportCard;
  report: BuildCharacterGraphInput["reports"][number];
  primary: string;
  aliases: Set<string>;
  mergeAliases: Set<string>;
  fields: CardField[];
}
interface RelationEntry { head: string; body: string; excerpt: string; explicitHead: boolean }
interface PersonGroup { primary: string; cards: PreparedCard[]; aliases: Set<string>; mergeAliases: Set<string> }
interface NameMatch { name: string; start: number; end: number; ids: Set<string> }

const BRACKETS = /[（(【\[]([^）)】\]]+)[）)】\]]/gu;

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function plain(value: string): string {
  return value.replace(/\*\*|__/gu, "").trim();
}

function fieldKey(value: string): string { return normalizeName(plain(value)); }

function includesField(names: readonly string[], fieldName: string): boolean {
  return names.some((name) => fieldKey(name) === fieldKey(fieldName));
}

function stripAliasPrefix(value: string, policy: CharacterGraphPolicy): string {
  let name = plain(value).replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/gu, "").trim();
  for (const prefix of policy.aliasPrefixes) {
    if (name.startsWith(prefix)) {
      name = name.slice(prefix.length).replace(/^\s*[:：]?\s*/u, "");
      break;
    }
  }
  return name;
}

function isName(value: string, policy: CharacterGraphPolicy): boolean {
  const normalized = normalizeName(value);
  const length = Array.from(normalized).length;
  return length >= policy.minNameChars && length <= policy.maxAliasChars &&
    !/[\s:：,，;；。!！?？+→=<>（()）【】\[\]"'“”‘’「」]/u.test(normalized) &&
    !policy.stopNames.some((name) => normalizeName(name) === normalized) &&
    !policy.nonNameWords.some((word) => normalized.includes(normalizeName(word))) &&
    !policy.aliasDescriptivePrefixes.some((prefix) => normalized.startsWith(normalizeName(prefix))) &&
    !policy.relationRules.some((rule) => rule.keywords.some((word) => normalized.includes(normalizeName(word)))) &&
    !policy.openRelationSuffixes.some((suffix) => suffix.length > 1 && normalized.endsWith(normalizeName(suffix))) &&
    !policy.nonNameSuffixes.some((suffix) => normalized.endsWith(normalizeName(suffix)));
}

function aliasParts(value: string, policy: CharacterGraphPolicy): string[] {
  return value.split(/[、,，/／；;|]/u).map((part) => stripAliasPrefix(part, policy))
    .filter((part) => isName(part, policy));
}

function titleIdentity(title: string, policy: CharacterGraphPolicy): { primary: string; aliases: string[]; mergeAliases: string[] } {
  const aliases: string[] = [];
  const mergeAliases: string[] = [];
  const primary = plain(title).replace(BRACKETS, (full, inside: string) => {
    const values = aliasParts(inside, policy);
    if (values.length === 0) return full;
    aliases.push(...values);
    if (!policy.nonMergingAliasWords.some((word) => inside.includes(word))) mergeAliases.push(...values);
    return "";
  }).trim();
  const bareName = plain(title).replace(BRACKETS, "").trim();
  // Descriptive parentheses stay on the original node, but its bare name must still
  // participate in ambiguity checks (e.g. a real person whose name another character borrows).
  if (primary !== bareName && isName(bareName, policy)) aliases.push(bareName);
  return { primary: primary || plain(title), aliases, mergeAliases };
}

function readFields(card: ReportCard): CardField[] {
  // Keep the original card/hash for provenance; the existing parser owns field boundaries.
  const localCard = {
    name: card.cardName,
    range: { start: 0, end: card.cardMarkdown.length },
    bodyRange: { start: card.bodyRange.start - card.range.start, end: card.cardMarkdown.length }
  };
  const markdownFields = parseMarkdownFieldBlocks(card.cardMarkdown, localCard, "markdown-fields");
  const headingFields = parseMarkdownFieldBlocks(card.cardMarkdown, localCard, "level-four-sections");
  const blocks = markdownFields.length > 0 ? markdownFields : headingFields;
  return blocks.map((block) => {
    const content = card.cardMarkdown.slice(block.range.start, block.range.end).trim();
    const firstBreak = content.search(/\r?\n/u);
    const firstLine = firstBreak < 0 ? content : content.slice(0, firstBreak);
    const body = firstBreak < 0 ? "" : content.slice(firstBreak).trim();
    const colon = firstLine.search(/[:：]/u);
    return { name: plain(block.name), value: [colon < 0 ? "" : firstLine.slice(colon + 1).trim(), body].filter(Boolean).join("\n") };
  });
}

function aliasFieldValues(value: string, policy: CharacterGraphPolicy): { aliases: string[]; mergeAliases: string[] } {
  const aliases: string[] = [];
  const mergeAliases: string[] = [];
  for (const line of value.split(/\r?\n/u)) {
    const cleaned = plain(line).replace(/^\s*(?:\d+[.、)）]|[-*+])\s*/u, "");
    const lineAliases: string[] = [];
    const head = cleaned.split(/[:：]/u)[0] ?? "";
    // A list is accepted only when the entire heading is a list of names. Splitting
    // arbitrary narrative on slashes would turn "为磐门/萧门核心" into invented aliases.
    if (!/["'“”‘’「」；;。()（）]/u.test(head)) {
      const parts = head.split(/[、,，/／|]/u).map((part) => stripAliasPrefix(part, policy));
      if (parts.every((part) => isName(part, policy) || policy.stopNames.includes(part))) lineAliases.push(...parts.filter((part) => isName(part, policy)));
    }
    const annotatedName = /^([^（(]+)[（(][^）)]+[）)]$/u.exec(head);
    if (annotatedName && isName(annotatedName[1].trim(), policy)) lineAliases.push(annotatedName[1].trim());
    for (const segment of cleaned.split(/[；;。]/u)) {
      for (const match of segment.matchAll(/["'“‘「]([^"'”’」\r\n]+)["'”’」]/gu)) {
        const before = segment.slice(0, match.index).trim();
        if (!before || [...policy.aliasPrefixes, ...policy.aliasDeclarationWords].some((word) => before.endsWith(word))) {
          lineAliases.push(...aliasParts(match[1], policy));
        }
      }
      for (const prefix of policy.aliasPrefixes) {
        const trimmed = segment.trim();
        if (!trimmed.startsWith(prefix)) continue;
        const declared = stripAliasPrefix(trimmed, policy).split(/[（(]/u)[0];
        if (isName(declared, policy)) lineAliases.push(declared);
      }
    }
    aliases.push(...lineAliases);
    if (!policy.nonMergingAliasWords.some((word) => cleaned.includes(word))) mergeAliases.push(...lineAliases);
  }
  const shortened = aliases.flatMap((name) => {
    const suffix = [...policy.aliasHonorificSuffixes].sort((a, b) => b.length - a.length).find((suffix) => name.endsWith(suffix));
    return suffix && isName(name.slice(0, -suffix.length), policy) ? [name.slice(0, -suffix.length)] : [];
  });
  return { aliases: [...new Set([...aliases, ...shortened])], mergeAliases: [...new Set(mergeAliases)] };
}

function splitEntries(value: string, policy: CharacterGraphPolicy): RelationEntry[] {
  const chunks: string[] = [];
  for (const line of value.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const item = /^(?:\d+[.、)）]|[一二三四五六七八九十]+[、.)）]|[-*+])\s*(.*)$/u.exec(trimmed);
    const colon = plain(trimmed).search(/[:：]/u);
    const startsHead = colon > 0 && colon <= policy.relationHeadMaxChars;
    if (item || startsHead || chunks.length === 0) chunks.push(item?.[1] ?? trimmed);
    else chunks[chunks.length - 1] += `\n${trimmed}`;
  }
  return chunks.flatMap((excerpt): RelationEntry[] => {
    const text = plain(excerpt);
    if (policy.emptyRelationValues.some((value) => text.replace(/[。.!！]$/u, "") === value)) return [];
    const colon = text.search(/[:：]/u);
    if (colon >= 0 && colon <= policy.relationHeadMaxChars) {
      return [{ head: text.slice(0, colon), body: text.slice(colon + 1).trim(), excerpt, explicitHead: true }];
    }
    // Without an explicit target header only the sentence opening is eligible for lookup.
    return [{ head: text.split(/[，,。；;]/u)[0].slice(0, policy.relationHeadMaxChars), body: text, excerpt, explicitHead: false }];
  });
}

function addClaim(index: Map<string, Set<string>>, name: string, owner: string): void {
  const key = normalizeName(name);
  const owners = index.get(key) ?? new Set<string>();
  owners.add(owner);
  index.set(key, owners);
}

function groupCards(cards: PreparedCard[], policy: CharacterGraphPolicy): PersonGroup[] {
  const groups = new Map<string, PersonGroup>();
  for (const card of cards) {
    const key = normalizeName(card.primary);
    const group = groups.get(key) ?? { primary: card.primary, cards: [], aliases: new Set<string>(), mergeAliases: new Set<string>() };
    group.cards.push(card);
    for (const alias of card.aliases) group.aliases.add(alias);
    for (const alias of card.mergeAliases) group.mergeAliases.add(alias);
    groups.set(key, group);
  }
  const names = new Map<string, Set<string>>();
  for (const [key, group] of groups) {
    addClaim(names, group.primary, key);
    for (const alias of group.aliases) addClaim(names, alias, key);
  }
  for (const card of cards) {
    for (const field of card.fields.filter((field) => includesField(policy.relationFieldNames, field.name))) {
      for (const entry of splitEntries(field.value, policy)) {
        const head = entry.head;
        // Parentheses here explicitly bind a name to the immediately preceding target.
        // Slash-separated targets alone are not evidence that two people are identical.
        for (const match of head.matchAll(/([^、,，/／;；()（）]+)[（(]([^）)]+)[）)]/gu)) {
          const owner = names.get(normalizeName(match[1].trim()));
          if (owner?.size !== 1) continue;
          const group = groups.get([...owner][0])!;
          for (const alias of aliasParts(match[2], policy)) {
            group.aliases.add(alias);
            if (!policy.nonMergingAliasWords.some((word) => match[2].includes(word))) group.mergeAliases.add(alias);
          }
        }
      }
    }
  }
  const aliasClaims = new Map<string, Set<string>>();
  const weakClaims = new Set(cards.flatMap((card) => [...card.aliases]
    .filter((alias) => !card.mergeAliases.has(alias)).map(normalizeName)));
  for (const [key, group] of groups) for (const alias of group.aliases) addClaim(aliasClaims, alias, key);
  const parent = new Map([...groups.keys()].map((key) => [key, key]));
  const find = (key: string): string => {
    let current = key;
    while (parent.get(current) !== current) current = parent.get(current)!;
    return current;
  };
  for (const [alias, owners] of aliasClaims) {
    if (owners.size !== 1 || !groups.has(alias) || weakClaims.has(alias)) continue;
    const owner = [...owners][0];
    if (![...groups.get(owner)!.mergeAliases].some((value) => normalizeName(value) === alias)) continue;
    const left = find(owner);
    const right = find(alias);
    if (left !== right) parent.set(right, left);
  }
  const merged = new Map<string, PersonGroup>();
  for (const [key, group] of groups) {
    const root = find(key);
    const target = merged.get(root) ?? { primary: groups.get(root)!.primary, cards: [], aliases: new Set<string>(), mergeAliases: new Set<string>() };
    target.cards.push(...group.cards);
    if (group.primary !== target.primary) target.aliases.add(group.primary);
    for (const alias of group.aliases) if (normalizeName(alias) !== normalizeName(target.primary)) target.aliases.add(alias);
    merged.set(root, target);
  }
  return [...merged.values()].sort((left, right) => compareStable(normalizeName(left.primary), normalizeName(right.primary)));
}

function matchNames(text: string, index: Map<string, Set<string>>, policy: CharacterGraphPolicy): NameMatch[] {
  const normalized = normalizeName(text);
  const candidates: NameMatch[] = [];
  for (const [name, ids] of index) {
    let start = normalized.indexOf(name);
    while (start >= 0) {
      candidates.push({ name, start, end: start + name.length, ids });
      start = normalized.indexOf(name, start + name.length);
    }
  }
  candidates.sort((a, b) => b.name.length - a.name.length || a.start - b.start);
  const matches: NameMatch[] = [];
  for (const candidate of candidates) {
    if (!matches.some((match) => candidate.start < match.end && candidate.end > match.start)) matches.push(candidate);
  }
  return matches.sort((a, b) => a.start - b.start);
}

function entryTargets(entry: RelationEntry, names: Map<string, Set<string>>, policy: CharacterGraphPolicy): NameMatch[] {
  const matches = matchNames(entry.head, names, policy);
  if (entry.explicitHead) return matches;
  const normalized = normalizeName(entry.head);
  const selected: NameMatch[] = [];
  for (const match of matches) {
    const gap = normalized.slice(selected.at(-1)?.end ?? 0, match.start).trim();
    const words = selected.length === 0 ? policy.targetPrefixWords : policy.targetJoinWords;
    if (gap && !words.some((word) => normalizeName(word) === gap)) break;
    selected.push(match);
  }
  return selected;
}

function source(card: PreparedCard, fieldName: string, excerpt: string): GraphSourceDto {
  return {
    reportId: card.report.reportId, reportName: card.report.reportName,
    cardId: card.card.cardId, cardName: card.card.cardName, cardHash: card.card.cardHash,
    fieldName, excerpt
  };
}

function relationKinds(
  entry: RelationEntry,
  matches: NameMatch[],
  sourceId: string,
  targetIds: Set<string>,
  names: Map<string, Set<string>>,
  policy: CharacterGraphPolicy
): Array<Pick<GraphRelationDto, "kind" | "label">> {
  const header = normalizeName(entry.head);
  let description = header;
  for (const match of [...matches].reverse()) description = description.slice(0, match.start) + " ".repeat(match.end - match.start) + description.slice(match.end);
  // Each clause must still concern this pair. The whole paragraph is available so an
  // explicit later "救命之恩 / 婚约 / 交易关系" is not lost at the first semicolon.
  const clauses = entry.body.split(/[。；;，,、]/u).filter((clause) =>
    !matchNames(clause, names, policy).some((match) => [...match.ids].some((id) => id !== sourceId && !targetIds.has(id))));
  const evidence = [description, ...clauses];
  const found: Array<Pick<GraphRelationDto, "kind" | "label"> & { rule: CharacterGraphRelationRule }> = [];
  for (const rule of policy.relationRules) {
    let positive = false;
    const qualified = new Set<string>();
    for (const keyword of rule.keywords) for (const [segmentIndex, segment] of evidence.entries()) {
      let at = segment.indexOf(keyword);
      while (at >= 0) {
        if (rule.excludedPhrases?.some((phrase) => {
          const start = segment.indexOf(phrase);
          return start >= 0 && at >= start && at + keyword.length <= start + phrase.length;
        })) { at = segment.indexOf(keyword, at + keyword.length); continue; }
        const before = segment.slice(Math.max(0, at - policy.qualifierWindowChars), at);
        if (segmentIndex > 0 && rule.directKeywords?.includes(keyword)) {
          const suffix = segment.slice(at + keyword.length).trim();
          if (suffix && ![...policy.directRelationSuffixes, ...(rule.directSuffixes ?? [])].some((word) => suffix.startsWith(word))) { at = segment.indexOf(keyword, at + keyword.length); continue; }
          let prefix = segment.slice(0, at);
          for (const match of matchNames(prefix, names, policy).reverse()) prefix = prefix.slice(0, match.start) + prefix.slice(match.end);
          let previous: string;
          do {
            previous = prefix;
            for (const word of [...policy.directRelationPrefixes, ...(rule.directPrefixes ?? [])].sort((a, b) => b.length - a.length)) prefix = prefix.replaceAll(word, "");
          } while (prefix !== previous);
          if (prefix.replace(/[\s（()）"'“”‘’]/gu, "")) { at = segment.indexOf(keyword, at + keyword.length); continue; }
        }
        const context = segment.slice(Math.max(0, at - policy.qualifierWindowChars), at + keyword.length + policy.qualifierWindowChars);
        const negated = [...policy.negativeWords].sort((a, b) => b.length - a.length).find((word) => word.length === 1 ? before.endsWith(word) : before.includes(word));
        const temporal = [...policy.changingWords].sort((a, b) => b.length - a.length).find((word) => before.endsWith(word));
        const uncertain = [...policy.uncertainWords].sort((a, b) => b.length - a.length).find((word) => segment.slice(0, at).includes(word) || context.includes(word));
        const qualifier = negated ?? temporal ?? uncertain;
        if (qualifier) qualified.add(`${qualifier}${rule.label}`);
        else positive = true;
        at = segment.indexOf(keyword, at + keyword.length);
      }
    }
    if (qualified.size > 0) for (const label of qualified) found.push({ kind: "other", label, rule });
    else if (positive) found.push({ kind: rule.kind, label: rule.label, rule });
  }
  const seen = new Set<string>();
  const superseded = new Set(found.flatMap((item) => item.rule.supersedes ?? []));
  const result = found.filter((item) => !superseded.has(item.rule.label)).flatMap(({ kind, label }) => {
    const key = `${kind}:${label}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ kind, label }];
  });
  const openLabels = explicitRelationLabels(description, clauses, names, policy);
  for (const label of openLabels) if (!result.some((relation) => relation.label === label)) result.push({ kind: "other", label });
  // "A / B: respectively teacher and father" does not establish both labels for both targets.
  if (targetIds.size > 1 && result.length > 1) return [{ kind: "other", label: `待核对：${result.map((item) => item.label).join("、")}` }];
  return result.length > 0 ? result : [{ kind: "other", label: "关联" }];
}

function explicitRelationLabels(
  headerDescription: string,
  clauses: string[],
  names: Map<string, Set<string>>,
  policy: CharacterGraphPolicy
): string[] {
  const labels = new Set<string>();
  const accept = (raw: string, explicit: boolean) => {
    const value = plain(raw).replace(/^[\s:："'“‘]+|[\s"'”’]+$/gu, "").trim();
    if (Array.from(value).length < 2 || Array.from(value).length > policy.openRelationLabelMaxChars) return;
    if ((value.match(/[（(]/gu)?.length ?? 0) !== (value.match(/[）)]/gu)?.length ?? 0)) return;
    if (/[。；;:：\r\n<>]/u.test(value) || policy.emptyRelationValues.includes(value)) return;
    if (policy.openRelationStopWords.some((word) => value.includes(word))) return;
    if (matchNames(value, names, policy).length > 0) return;
    if (policy.relationRules.some((rule) => rule.keywords.some((word) => value.includes(word)))) return;
    if (!explicit && !policy.openRelationSuffixes.some((suffix) => value.endsWith(suffix))) return;
    if (!explicit && policy.openRelationActionPrefixes.some((prefix) => value.startsWith(prefix))) return;
    labels.add(value);
  };
  for (const match of headerDescription.matchAll(BRACKETS)) for (const part of match[1].split(/[、/／+]/u)) accept(part, false);
  // Short nominal descriptions at the beginning of a relation entry are useful even
  // when the project's vocabulary does not yet contain that relationship.
  if (clauses[0] && !policy.openRelationMarkers.some((marker) => clauses[0].includes(marker))) accept(clauses[0], false);
  for (const clause of clauses) for (const marker of policy.openRelationMarkers) {
    const at = clause.indexOf(marker);
    if (at < 0) continue;
    if (marker.endsWith("互为") && at > 0) {
      const prefix = clause.slice(0, at).trim();
      if (matchNames(prefix, names, policy).length === 0 && !policy.relationContextSuffixes.some((suffix) => prefix.endsWith(suffix))) continue;
    }
    accept(clause.slice(at + marker.length), true);
    break;
  }
  return [...labels];
}

/**
 * A derived, read-only graph of existing formal cards. Name scanning is O(entries × aliases)
 * and deliberately avoids model calls. It fits the current reports (hundreds of people).
 * The service executes this function in a worker so larger books cannot stall extraction.
 * If a book exceeds 2,000 people or measured construction exceeds two seconds, replace
 * name scanning with a trie/multi-pattern index; keep the same pure input/output contract.
 * Source hashes and this input-only function keep that upgrade independent of persistence.
 */
export function buildCharacterGraph(input: BuildCharacterGraphInput): CharacterGraphDto {
  const policy = input.policy ?? DEFAULT_CHARACTER_GRAPH_POLICY;
  const reports = [...input.reports].sort((a, b) => compareStable(a.relativePath, b.relativePath));
  const cards = reports.flatMap((report): PreparedCard[] =>
    parseReportCards({ content: report.content, reportRelativePath: report.relativePath }).cards.map((card) => {
      const title = titleIdentity(card.cardName, policy);
      const fields = readFields(card);
      const aliasFields = fields.filter((field) => includesField(policy.aliasFieldNames, field.name)).map((field) => aliasFieldValues(field.value, policy));
      const aliases = new Set([...title.aliases, ...aliasFields.flatMap((field) => field.aliases)]);
      const mergeAliases = new Set([...title.mergeAliases, ...aliasFields.flatMap((field) => field.mergeAliases)]);
      // A bare bracket alias must not override an explicit "borrowed name" declaration
      // elsewhere in this same person's identity fields.
      for (const alias of aliases) for (const field of fields.filter((field) => includesField(policy.summaryFieldNames, field.name))) {
        const at = field.value.indexOf(alias);
        if (at < 0) continue;
        const context = field.value.slice(Math.max(0, at - policy.qualifierWindowChars), at + alias.length + policy.qualifierWindowChars);
        if (policy.nonMergingAliasWords.some((word) => context.includes(word))) mergeAliases.delete(alias);
      }
      return { card, report, primary: title.primary, aliases, mergeAliases, fields };
    }));
  const groups = groupCards(cards, policy);
  const names = new Map<string, Set<string>>();
  const cardPerson = new Map<PreparedCard, string>();
  const people: GraphPersonDto[] = groups.map((group) => {
    const id = `person-${hash([input.bookId, normalizeName(group.primary)]).slice(0, 20)}`;
    const aliases = [...group.aliases].sort(compareStable);
    addClaim(names, group.primary, id);
    for (const alias of aliases) addClaim(names, alias, id);
    for (const card of group.cards) { cardPerson.set(card, id); addClaim(names, card.card.cardName, id); }
    const summaryFields = policy.summaryFieldNames.flatMap((name) => group.cards.flatMap((card) =>
      card.fields.filter((field) => fieldKey(field.name) === fieldKey(name)).map((field) => ({ card, field }))));
    const summary = summaryFields[0]?.field.value ?? "";
    const text = plain(summary).replace(/\s+/gu, " ");
    const codePoints = Array.from(text);
    return {
      id, name: group.primary, aliases,
      summary: codePoints.length > policy.summaryMaxChars ? `${codePoints.slice(0, policy.summaryMaxChars).join("")}…` : text,
      sources: group.cards.map((card) => {
        const summaryField = summaryFields.find((field) => field.card === card)?.field;
        return source(card, summaryField?.name ?? "", summaryField?.value ?? card.card.cardName);
      })
    };
  });
  const relations = new Map<string, GraphRelationDto>();
  // Normalize and filter once, not for every name comparison in every relation clause.
  for (const [name] of names) if (Array.from(name).length < policy.minNameChars) names.delete(name);
  for (const stop of policy.stopNames) names.delete(normalizeName(stop));
  let unresolvedRelationCount = 0;
  let missingFields = 0;
  for (const card of cards) {
    const sourceId = cardPerson.get(card)!;
    const fields = card.fields.filter((field) => includesField(policy.relationFieldNames, field.name));
    if (fields.length === 0) missingFields += 1;
    for (const field of fields) for (const entry of splitEntries(field.value, policy)) {
      const matches = entryTargets(entry, names, policy);
      const targetIds = new Set(matches.flatMap((match) => match.ids.size === 1 ? [...match.ids].filter((id) => id !== sourceId) : []));
      const unresolved = matches.filter((match) => match.ids.size > 1).length;
      unresolvedRelationCount += unresolved;
      if (targetIds.size === 0) {
        if (unresolved === 0) unresolvedRelationCount += 1;
        continue;
      }
      // Count explicit unknown members of a multi-target list rather than creating placeholders.
      for (const part of entry.head.replace(BRACKETS, "").split(/[、/／]/u)) {
        if (isName(part.trim(), policy) && matchNames(part, names, policy).length === 0) unresolvedRelationCount += 1;
      }
      const kinds = relationKinds(entry, matches, sourceId, targetIds, names, policy);
      for (const targetId of targetIds) for (const { kind, label } of kinds) {
        // These labels describe a pair; opposite-card evidence is combined without reversing it.
        const pair = [sourceId, targetId].sort(compareStable);
        const key = hash([pair, kind, label]);
        const existing = relations.get(key) ?? { id: `relation-${key.slice(0, 20)}`, sourceId, targetId, kind, label, sources: [] };
        const provenance = source(card, field.name, entry.excerpt);
        if (!existing.sources.some((item) => item.reportId === provenance.reportId && item.cardId === provenance.cardId && item.fieldName === provenance.fieldName && item.excerpt === provenance.excerpt)) {
          existing.sources.push(provenance);
        }
        relations.set(key, existing);
      }
    }
  }
  const notices = ["图谱仅展示已提取角色卡中可识别的关系；标签来自报告整理，不代表当前章节的确定状态。"];
  if (missingFields > 0) notices.push(`${missingFields} 张卡片尚无可识别的关系字段。`);
  if (unresolvedRelationCount > 0) notices.push(`${unresolvedRelationCount} 处关系对象未收录或名称有歧义，暂未连线。`);
  const relationStyles = new Map(policy.relationStyles.map((style) => [style.kind, { ...style }]));
  for (const relation of relations.values()) if (!relationStyles.has(relation.kind)) {
    relationStyles.set(relation.kind, { kind: relation.kind, label: relation.label, color: relationStyles.get("other")?.color ?? "currentColor" });
  }
  return {
    bookId: input.bookId, generatedAt: input.generatedAt,
    sourceSignature: hash([policy, reports.map((report) => [report.reportId, report.relativePath, hash(report.content)])]),
    people, relations: [...relations.values()].sort((a, b) => compareStable(a.id, b.id)),
    relationStyles: [...relationStyles.values()],
    sourceCardCount: cards.length, unresolvedRelationCount, notices
  };
}
