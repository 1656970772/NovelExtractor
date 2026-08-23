import { createHash } from "node:crypto";
import { inspectMarkdownStructure } from "@novel-extractor/markdown";
import {
  parseMarkdownCardBlocks,
  parseMarkdownFieldBlocks,
  type MarkdownCardBlock,
  type MarkdownFieldStrategy,
  type MarkdownTextRange
} from "./reportFieldBlocks";

export interface ReportCardBoundaryProfile {
  cardHeadingLevel: 3;
  fieldStrategy: MarkdownFieldStrategy;
}

export const DEFAULT_REPORT_CARD_BOUNDARY_PROFILE: ReportCardBoundaryProfile = {
  cardHeadingLevel: 3,
  fieldStrategy: "markdown-fields"
};

export interface ReportCard {
  cardId: string;
  ordinal: number;
  cardName: string;
  cardMarkdown: string;
  cardHash: string;
  range: MarkdownTextRange;
  bodyRange: MarkdownTextRange;
  boundaryProfile: ReportCardBoundaryProfile;
}

export interface ParseReportCardsInput {
  content: string;
  reportRelativePath: string;
  boundaryProfile?: ReportCardBoundaryProfile;
}

export interface ParseReportCardsResult {
  reportHash: string;
  boundaryProfile: ReportCardBoundaryProfile;
  cards: ReportCard[];
}

export type ReportCardFieldSource = "existing" | "incoming_only";

export interface ReportCardFieldManifestItem {
  fieldId: string;
  ordinal: number;
  cardId: string | null;
  cardName: string;
  fieldName: string;
  source: ReportCardFieldSource;
  content: string;
  charCount: number;
  fieldHash: string;
  range?: MarkdownTextRange;
  targetCardIds: string[];
  status: "pending";
}

export interface ReportFieldManifest {
  reportHash: string;
  boundaryProfile: ReportCardBoundaryProfile;
  fields: ReportCardFieldManifestItem[];
}

export interface BuildReportFieldManifestInput extends ParseReportCardsInput {
  matchedCardIds: readonly string[];
  incomingCardMarkdown?: string;
  incomingCandidateId?: string;
}

export interface ReportFieldBatch {
  batchId: string;
  ordinal: number;
  charCount: number;
  fieldIds: string[];
  fields: ReportCardFieldManifestItem[];
}

export interface ReportFieldBatchPlan {
  batches: ReportFieldBatch[];
  totalChars: number;
}

export interface PlanReportFieldBatchesInput {
  fields: readonly ReportCardFieldManifestItem[];
  targetChars: number;
  maxChars: number;
}

export type ReportCardChangeErrorCode =
  | "REPORT_HASH_CONFLICT"
  | "CARD_NOT_FOUND"
  | "CARD_HASH_CONFLICT"
  | "CARD_NOT_MATCHED"
  | "DUPLICATE_CARD_CHANGE"
  | "INVALID_CARD_CONTENT"
  | "INVALID_CARD_TITLE"
  | "REPORT_FIELD_BOUNDARY_NOT_FOUND"
  | "FIELD_NOT_FOUND"
  | "FIELD_HASH_CONFLICT"
  | "FIELD_NOT_ALLOWED"
  | "FIELD_TARGET_NOT_ALLOWED"
  | "FIELD_ALREADY_EXISTS"
  | "DUPLICATE_FIELD_CHANGE"
  | "INVALID_FIELD_CONTENT"
  | "INVALID_FIELD_MANIFEST";

export class ReportCardValidationError extends Error {
  readonly code: ReportCardChangeErrorCode;

  constructor(code: ReportCardChangeErrorCode, message: string) {
    super(message);
    this.name = "ReportCardValidationError";
    this.code = code;
  }
}

export type ReportCardChangeOperation =
  | {
      operation: "add_card";
      targetCardId: string;
      status: "added";
    }
  | {
      operation: "replace_card";
      targetCardId: string;
      status: "replaced" | "unchanged";
    }
  | {
      operation: "replace_field";
      targetCardId: string;
      fieldId: string;
      status: "replaced" | "unchanged";
    }
  | {
      operation: "add_field";
      targetCardId: string;
      fieldId: string;
      status: "added";
    };

export type ReportCardChangeResult =
  | {
      ok: true;
      changed: boolean;
      content: string;
      newReportHash: string;
      operations: ReportCardChangeOperation[];
      changedCardIds: string[];
      changedFieldIds: string[];
    }
  | {
      ok: false;
      changed: false;
      content: string;
      newReportHash: string;
      operations: [];
      changedCardIds: [];
      changedFieldIds: [];
      code: ReportCardChangeErrorCode;
      message: string;
      recoverableByModel: boolean;
    };

export type WholeCardChange =
  | {
      operation: "add_card";
      cardName: string;
      content: string;
      summary?: string;
    }
  | {
      operation: "replace_card";
      targetCardId: string;
      expectedCardHash: string;
      content: string;
      summary?: string;
    };

export interface ApplyWholeCardChangesInput extends ParseReportCardsInput {
  expectedReportHash: string;
  matchedCardIds: readonly string[];
  changes: readonly WholeCardChange[];
}

export type FieldBatchChange =
  | {
      operation: "replace_field";
      targetCardId: string;
      fieldId: string;
      fieldName: string;
      expectedFieldHash: string;
      content: string;
    }
  | {
      operation: "add_field";
      targetCardId: string;
      fieldId: string;
      fieldName: string;
      content: string;
    };

export interface ApplyFieldBatchChangesInput extends ParseReportCardsInput {
  batchId?: string;
  expectedReportHash: string;
  matchedCardIds: readonly string[];
  allowedFieldIds: readonly string[];
  fieldManifest: readonly ReportCardFieldManifestItem[];
  changes: readonly FieldBatchChange[];
}

export type ApplyReportCardChangesInput =
  | (ApplyWholeCardChangesInput & { mergeMode: "whole_card" })
  | (ApplyFieldBatchChangesInput & { mergeMode: "field_batch" });

interface ValidatedWholeReplacement {
  change: Extract<WholeCardChange, { operation: "replace_card" }>;
  card: ReportCard;
  replacement: string;
  changed: boolean;
}

interface ValidatedWholeAddition {
  change: Extract<WholeCardChange, { operation: "add_card" }>;
  cardName: string;
  cardMarkdown: string;
}

interface ValidatedFieldReplacement {
  change: Extract<FieldBatchChange, { operation: "replace_field" }>;
  field: ReportCardFieldManifestItem;
  card: ReportCard;
  replacement: string;
  changed: boolean;
}

interface ValidatedFieldAddition {
  change: Extract<FieldBatchChange, { operation: "add_field" }>;
  field: ReportCardFieldManifestItem;
  card: ReportCard;
  addition: string;
}

export function hashReportContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function countUnicodeCodePoints(value: string): number {
  return Array.from(value).length;
}

export function createReportCardId(input: {
  reportRelativePath: string;
  boundaryProfile: ReportCardBoundaryProfile;
  cardName: string;
  occurrence: number;
}): string {
  const profile = normalizeBoundaryProfile(input.boundaryProfile);
  const identity = [
    normalizeRelativePath(input.reportRelativePath),
    profile.cardHeadingLevel,
    profile.fieldStrategy,
    normalizeName(input.cardName),
    input.occurrence
  ];
  return "card-" + hashReportContent(JSON.stringify(identity)).slice(0, 24);
}

export function createReportFieldId(input: {
  cardId: string;
  fieldName: string;
  occurrence: number;
}): string {
  const identity = [input.cardId, normalizeName(input.fieldName), input.occurrence];
  return "field-" + hashReportContent(JSON.stringify(identity)).slice(0, 24);
}

export function parseReportCards(input: ParseReportCardsInput): ParseReportCardsResult {
  const boundaryProfile = normalizeBoundaryProfile(input.boundaryProfile);
  const occurrences = new Map<string, number>();
  const cards = parseMarkdownCardBlocks(input.content).map((card, ordinal): ReportCard => {
    const cardName = card.name;
    const normalizedName = normalizeName(cardName);
    const occurrence = occurrences.get(normalizedName) ?? 0;
    occurrences.set(normalizedName, occurrence + 1);
    const cardMarkdown = input.content.slice(card.range.start, card.range.end);
    return {
      cardId: createReportCardId({
        reportRelativePath: input.reportRelativePath,
        boundaryProfile,
        cardName,
        occurrence
      }),
      ordinal,
      cardName,
      cardMarkdown,
      cardHash: hashReportContent(cardMarkdown),
      range: { ...card.range },
      bodyRange: { ...card.bodyRange },
      boundaryProfile
    };
  });

  return {
    reportHash: hashReportContent(input.content),
    boundaryProfile,
    cards
  };
}

export function buildReportFieldManifest(input: BuildReportFieldManifestInput): ReportFieldManifest {
  const parsed = parseReportCards(input);
  const matchedCards = resolveMatchedCards(parsed.cards, input.matchedCardIds);
  const fields: ReportCardFieldManifestItem[] = [];
  let ordinal = 0;

  for (const card of matchedCards) {
    const fieldOccurrences = new Map<string, number>();
    const blocks = parseMarkdownFieldBlocks(input.content, toMarkdownCardBlock(card), parsed.boundaryProfile.fieldStrategy);
    for (const block of blocks) {
      const normalizedName = normalizeName(block.name);
      const occurrence = fieldOccurrences.get(normalizedName) ?? 0;
      fieldOccurrences.set(normalizedName, occurrence + 1);
      const content = input.content.slice(block.range.start, block.range.end);
      fields.push({
        fieldId: createReportFieldId({ cardId: card.cardId, fieldName: block.name, occurrence }),
        ordinal,
        cardId: card.cardId,
        cardName: card.cardName,
        fieldName: block.name,
        source: "existing",
        content,
        charCount: countUnicodeCodePoints(content),
        fieldHash: hashReportContent(content),
        range: { ...block.range },
        targetCardIds: [card.cardId],
        status: "pending"
      });
      ordinal += 1;
    }
  }

  if (input.incomingCardMarkdown !== undefined) {
    const incoming = parseSingleCardContent(input.incomingCardMarkdown, undefined);
    const incomingOccurrences = new Map<string, number>();
    const existingNames = new Set(fields.map((field) => normalizeName(field.fieldName)));
    const incomingIdentity = input.incomingCandidateId ?? hashReportContent(input.incomingCardMarkdown);
    const incomingBlocks = parseMarkdownFieldBlocks(
      input.incomingCardMarkdown,
      incoming.card,
      parsed.boundaryProfile.fieldStrategy
    );

    for (const block of incomingBlocks) {
      const normalizedName = normalizeName(block.name);
      const occurrence = incomingOccurrences.get(normalizedName) ?? 0;
      incomingOccurrences.set(normalizedName, occurrence + 1);
      if (existingNames.has(normalizedName)) {
        continue;
      }

      const content = input.incomingCardMarkdown.slice(block.range.start, block.range.end);
      fields.push({
        fieldId: createIncomingFieldId(incomingIdentity, block.name, occurrence),
        ordinal,
        cardId: null,
        cardName: incoming.card.name,
        fieldName: block.name,
        source: "incoming_only",
        content,
        charCount: countUnicodeCodePoints(content),
        fieldHash: hashReportContent(content),
        targetCardIds: matchedCards.map((card) => card.cardId),
        status: "pending"
      });
      ordinal += 1;
    }
  }

  if (fields.length === 0) {
    throw new ReportCardValidationError(
      "REPORT_FIELD_BOUNDARY_NOT_FOUND",
      "REPORT_FIELD_BOUNDARY_NOT_FOUND: 未识别出任何可用字段边界。"
    );
  }

  return {
    reportHash: parsed.reportHash,
    boundaryProfile: parsed.boundaryProfile,
    fields
  };
}

export function planReportFieldBatches(input: PlanReportFieldBatchesInput): ReportFieldBatchPlan {
  if (
    !Number.isSafeInteger(input.targetChars) ||
    !Number.isSafeInteger(input.maxChars) ||
    input.targetChars <= 0 ||
    input.maxChars <= 0 ||
    input.targetChars > input.maxChars
  ) {
    throw new ReportCardValidationError(
      "INVALID_FIELD_MANIFEST",
      "INVALID_FIELD_MANIFEST: 字段批次字符预算必须是 target <= max 的正整数。"
    );
  }

  const seenFieldIds = new Set<string>();
  const batches: ReportFieldBatch[] = [];
  let currentFields: ReportCardFieldManifestItem[] = [];
  let currentChars = 0;

  const flush = () => {
    if (currentFields.length === 0) {
      return;
    }
    batches.push({
      batchId: "batch-" + String(batches.length + 1).padStart(4, "0"),
      ordinal: batches.length,
      charCount: currentChars,
      fieldIds: currentFields.map((field) => field.fieldId),
      fields: currentFields
    });
    currentFields = [];
    currentChars = 0;
  };

  for (const field of input.fields) {
    if (seenFieldIds.has(field.fieldId)) {
      throw new ReportCardValidationError(
        "INVALID_FIELD_MANIFEST",
        "INVALID_FIELD_MANIFEST: 字段清单包含重复 fieldId：" + field.fieldId
      );
    }
    seenFieldIds.add(field.fieldId);

    const charCount = countUnicodeCodePoints(field.content);
    if (field.charCount !== charCount) {
      throw new ReportCardValidationError(
        "INVALID_FIELD_MANIFEST",
        "INVALID_FIELD_MANIFEST: fieldId 的 charCount 与完整字段正文不一致：" + field.fieldId
      );
    }

    if (charCount > input.maxChars) {
      flush();
      currentFields = [field];
      currentChars = charCount;
      flush();
      continue;
    }

    if (currentFields.length > 0 && currentChars + charCount > input.targetChars) {
      flush();
    }
    currentFields.push(field);
    currentChars += charCount;
  }
  flush();

  return {
    batches,
    totalChars: input.fields.reduce((sum, field) => sum + field.charCount, 0)
  };
}

export function applyReportCardChanges(input: ApplyReportCardChangesInput): ReportCardChangeResult {
  if (input.mergeMode === "whole_card") {
    const { mergeMode: _mergeMode, ...wholeCardInput } = input;
    return applyWholeCardChanges(wholeCardInput);
  }

  const { mergeMode: _mergeMode, ...fieldBatchInput } = input;
  return applyFieldBatchChanges(fieldBatchInput);
}

export function applyWholeCardChanges(input: ApplyWholeCardChangesInput): ReportCardChangeResult {
  const currentHash = hashReportContent(input.content);
  if (input.expectedReportHash !== currentHash) {
    return failure(input.content, "REPORT_HASH_CONFLICT", "REPORT_HASH_CONFLICT: 正式报告已被其他写入更新。");
  }

  const parsed = parseReportCards(input);
  const matched = resolveMatchedCardsResult(parsed.cards, input.matchedCardIds, input.content);
  if (!matched.ok) {
    return matched;
  }

  const lineEnding = detectDominantLineEnding(input.content);
  const cardById = new Map(parsed.cards.map((card) => [card.cardId, card]));
  const matchedIds = new Set(input.matchedCardIds);
  const replacementIds = new Set<string>();
  const replacements: ValidatedWholeReplacement[] = [];
  const additions: ValidatedWholeAddition[] = [];

  for (const change of input.changes) {
    if (change.operation === "add_card") {
      try {
        const candidate = parseWholeCardChangeContent(change.content, change.cardName);
        additions.push({
          change,
          cardName: candidate.card.name,
          cardMarkdown: normalizeBlock(candidate.content, lineEnding)
        });
      } catch (error) {
        return validationFailure(input.content, error);
      }
      continue;
    }

    if (!matchedIds.has(change.targetCardId)) {
      return failure(
        input.content,
        "CARD_NOT_MATCHED",
        "CARD_NOT_MATCHED: replace_card 目标不属于当前固定匹配集合。"
      );
    }
    if (replacementIds.has(change.targetCardId)) {
      return failure(
        input.content,
        "DUPLICATE_CARD_CHANGE",
        "DUPLICATE_CARD_CHANGE: 同一张卡片不能在一个原子批次内替换两次。",
        true
      );
    }
    replacementIds.add(change.targetCardId);

    const card = cardById.get(change.targetCardId);
    if (card === undefined) {
      return failure(input.content, "CARD_NOT_FOUND", "CARD_NOT_FOUND: 未找到 targetCardId：" + change.targetCardId);
    }
    if (card.cardHash !== change.expectedCardHash) {
      return failure(
        input.content,
        "CARD_HASH_CONFLICT",
        "CARD_HASH_CONFLICT: 卡片内容已变化：" + change.targetCardId
      );
    }

    let replacement: string;
    try {
      const candidate = parseWholeCardChangeContent(change.content, card.cardName);
      replacement = normalizeBlock(candidate.content, lineEnding, trailingLineEndings(card.cardMarkdown) || lineEnding);
    } catch (error) {
      return validationFailure(input.content, error);
    }
    replacements.push({
      change,
      card,
      replacement,
      changed: replacement !== card.cardMarkdown
    });
  }

  let content = input.content;
  for (const replacement of [...replacements].sort((left, right) => right.card.range.start - left.card.range.start)) {
    content =
      content.slice(0, replacement.card.range.start) +
      replacement.replacement +
      content.slice(replacement.card.range.end);
  }
  for (const addition of additions) {
    content = appendCard(content, input.reportRelativePath, addition.cardMarkdown);
  }

  const resultCards = parseReportCards({
    content,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: input.boundaryProfile
  }).cards;
  const originalNameCounts = countCardNames(parsed.cards);
  const addedNameCounts = new Map<string, number>();
  const operations: ReportCardChangeOperation[] = [];
  const changedCardIds: string[] = replacements.filter((replacement) => replacement.changed).map((replacement) => replacement.card.cardId);

  for (const replacement of replacements) {
    operations.push({
      operation: "replace_card",
      targetCardId: replacement.card.cardId,
      status: replacement.changed ? "replaced" : "unchanged"
    });
  }

  for (const addition of additions) {
    const normalizedName = normalizeName(addition.cardName);
    const start = originalNameCounts.get(normalizedName) ?? 0;
    const offset = addedNameCounts.get(normalizedName) ?? 0;
    addedNameCounts.set(normalizedName, offset + 1);
    const addedCard = resultCards.filter((card) => normalizeName(card.cardName) === normalizedName)[start + offset];
    if (addedCard === undefined) {
      return failure(input.content, "INVALID_CARD_CONTENT", "INVALID_CARD_CONTENT: 新增卡片无法在写入结果中定位。");
    }
    operations.push({ operation: "add_card", targetCardId: addedCard.cardId, status: "added" });
    changedCardIds.push(addedCard.cardId);
  }

  return success(input.content, content, operations, unique(changedCardIds), []);
}

export function applyFieldBatchChanges(input: ApplyFieldBatchChangesInput): ReportCardChangeResult {
  const currentHash = hashReportContent(input.content);
  if (input.expectedReportHash !== currentHash) {
    return failure(input.content, "REPORT_HASH_CONFLICT", "REPORT_HASH_CONFLICT: 正式报告已被其他写入更新。");
  }

  const parsed = parseReportCards(input);
  const matched = resolveMatchedCardsResult(parsed.cards, input.matchedCardIds, input.content);
  if (!matched.ok) {
    return matched;
  }

  let currentManifest: ReportFieldManifest;
  try {
    currentManifest = buildReportFieldManifest({
      content: input.content,
      reportRelativePath: input.reportRelativePath,
      boundaryProfile: input.boundaryProfile,
      matchedCardIds: input.matchedCardIds
    });
  } catch (error) {
    return validationFailure(input.content, error);
  }

  const lineEnding = detectDominantLineEnding(input.content);
  const allowedIds = new Set(input.allowedFieldIds);
  const declaredFields = new Map<string, ReportCardFieldManifestItem>();
  for (const field of input.fieldManifest) {
    if (declaredFields.has(field.fieldId)) {
      return failure(
        input.content,
        "INVALID_FIELD_MANIFEST",
        "INVALID_FIELD_MANIFEST: fieldManifest 包含重复 fieldId：" + field.fieldId
      );
    }
    declaredFields.set(field.fieldId, field);
  }
  const currentFields = new Map(currentManifest.fields.map((field) => [field.fieldId, field]));
  const cardsById = new Map(parsed.cards.map((card) => [card.cardId, card]));
  const matchedIds = new Set(input.matchedCardIds);
  const changedFieldIds = new Set<string>();
  const replacements: ValidatedFieldReplacement[] = [];
  const additions: ValidatedFieldAddition[] = [];

  for (const change of input.changes) {
    if (!allowedIds.has(change.fieldId)) {
      return failure(
        input.content,
        "FIELD_NOT_ALLOWED",
        "FIELD_NOT_ALLOWED: fieldId 不属于当前字段批次：" + change.fieldId
      );
    }
    if (changedFieldIds.has(change.fieldId)) {
      return failure(
        input.content,
        "DUPLICATE_FIELD_CHANGE",
        "DUPLICATE_FIELD_CHANGE: 同一 fieldId 不能在一个原子批次内写入两次。",
        true
      );
    }
    changedFieldIds.add(change.fieldId);

    const field = declaredFields.get(change.fieldId);
    if (field === undefined) {
      return failure(
        input.content,
        "FIELD_NOT_ALLOWED",
        "FIELD_NOT_ALLOWED: fieldId 不在保存的字段清单中：" + change.fieldId
      );
    }
    if (!matchedIds.has(change.targetCardId) || !field.targetCardIds.includes(change.targetCardId)) {
      return failure(
        input.content,
        "FIELD_TARGET_NOT_ALLOWED",
        "FIELD_TARGET_NOT_ALLOWED: 字段不能写入该 targetCardId。"
      );
    }
    if (normalizeName(change.fieldName) !== normalizeName(field.fieldName)) {
      return failure(
        input.content,
        "INVALID_FIELD_CONTENT",
        "INVALID_FIELD_CONTENT: fieldName 必须与字段清单中的字段名一致。"
      );
    }

    const card = cardsById.get(change.targetCardId);
    if (card === undefined) {
      return failure(input.content, "CARD_NOT_FOUND", "CARD_NOT_FOUND: 未找到 targetCardId：" + change.targetCardId);
    }

    let normalizedContent: string;
    try {
      normalizedContent = validateFieldContent(change.content, field.fieldName, parsed.boundaryProfile.fieldStrategy, lineEnding);
    } catch (error) {
      return validationFailure(input.content, error);
    }

    if (change.operation === "replace_field") {
      if (field.source !== "existing" || field.cardId !== change.targetCardId) {
        return failure(
          input.content,
          "FIELD_TARGET_NOT_ALLOWED",
          "FIELD_TARGET_NOT_ALLOWED: replace_field 只能替换该卡片已有字段。"
        );
      }
      const current = currentFields.get(change.fieldId);
      if (current === undefined || current.range === undefined) {
        return failure(input.content, "FIELD_NOT_FOUND", "FIELD_NOT_FOUND: 未找到 fieldId：" + change.fieldId);
      }
      if (current.fieldHash !== change.expectedFieldHash) {
        return failure(
          input.content,
          "FIELD_HASH_CONFLICT",
          "FIELD_HASH_CONFLICT: 字段内容已变化：" + change.fieldId
        );
      }
      const originalContent = input.content.slice(current.range.start, current.range.end);
      const replacement = normalizeBlock(change.content, lineEnding, trailingLineEndings(originalContent) || lineEnding);
      replacements.push({
        change,
        field: current,
        card,
        replacement,
        changed: replacement !== originalContent
      });
      continue;
    }

    if (field.source !== "incoming_only") {
      return failure(
        input.content,
        "FIELD_NOT_ALLOWED",
        "FIELD_NOT_ALLOWED: add_field 只能使用当前候选新增字段。"
      );
    }
    const existingSameName = currentManifest.fields.some(
      (current) => current.cardId === change.targetCardId && normalizeName(current.fieldName) === normalizeName(field.fieldName)
    );
    if (existingSameName) {
      return failure(
        input.content,
        "FIELD_ALREADY_EXISTS",
        "FIELD_ALREADY_EXISTS: 目标卡片已经存在同名字段：" + field.fieldName
      );
    }
    additions.push({
      change,
      field,
      card,
      addition: normalizedContent
    });
  }

  const replacementsByCard = groupByCardId(replacements, (replacement) => replacement.card.cardId);
  const additionsByCard = groupByCardId(additions, (addition) => addition.card.cardId);
  const touchedCardIds = unique([...replacementsByCard.keys(), ...additionsByCard.keys()]);
  const renderedCards = new Map<string, string>();

  for (const cardId of touchedCardIds) {
    const card = cardsById.get(cardId);
    if (card === undefined) {
      return failure(input.content, "CARD_NOT_FOUND", "CARD_NOT_FOUND: 未找到 targetCardId：" + cardId);
    }
    renderedCards.set(
      cardId,
      renderCardFieldChanges(
        card,
        input.content,
        replacementsByCard.get(cardId) ?? [],
        additionsByCard.get(cardId) ?? [],
        parsed.boundaryProfile.fieldStrategy,
        lineEnding
      )
    );
  }

  let content = input.content;
  for (const [cardId, cardMarkdown] of [...renderedCards.entries()].sort((left, right) => {
    const leftCard = cardsById.get(left[0]);
    const rightCard = cardsById.get(right[0]);
    return (rightCard?.range.start ?? 0) - (leftCard?.range.start ?? 0);
  })) {
    const card = cardsById.get(cardId);
    if (card === undefined) {
      return failure(input.content, "CARD_NOT_FOUND", "CARD_NOT_FOUND: 未找到 targetCardId：" + cardId);
    }
    content = content.slice(0, card.range.start) + cardMarkdown + content.slice(card.range.end);
  }

  const resultCards = parseReportCards({
    content,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: input.boundaryProfile
  }).cards;
  const resultById = new Map(resultCards.map((card) => [card.cardId, card]));
  const operations: ReportCardChangeOperation[] = [];
  const actualChangedCardIds: string[] = [];

  for (const cardId of touchedCardIds) {
    const before = cardsById.get(cardId);
    const after = resultById.get(cardId);
    if (before !== undefined && after !== undefined && before.cardMarkdown !== after.cardMarkdown) {
      actualChangedCardIds.push(cardId);
    }
  }
  for (const replacement of replacements) {
    operations.push({
      operation: "replace_field",
      targetCardId: replacement.card.cardId,
      fieldId: replacement.field.fieldId,
      status: replacement.changed ? "replaced" : "unchanged"
    });
  }
  for (const addition of additions) {
    operations.push({
      operation: "add_field",
      targetCardId: addition.card.cardId,
      fieldId: addition.field.fieldId,
      status: "added"
    });
  }

  const actualChangedFieldIds = [
    ...replacements.filter((replacement) => replacement.changed).map((replacement) => replacement.field.fieldId),
    ...additions.map((addition) => addition.field.fieldId)
  ];
  return success(input.content, content, operations, unique(actualChangedCardIds), unique(actualChangedFieldIds));
}

function normalizeBoundaryProfile(value: ReportCardBoundaryProfile | undefined): ReportCardBoundaryProfile {
  const profile = value ?? DEFAULT_REPORT_CARD_BOUNDARY_PROFILE;
  if (profile.cardHeadingLevel !== 3) {
    throw new ReportCardValidationError(
      "INVALID_FIELD_MANIFEST",
      "INVALID_FIELD_MANIFEST: 当前版本只支持 ### 作为正式卡片边界。"
    );
  }
  if (profile.fieldStrategy !== "markdown-fields" && profile.fieldStrategy !== "level-four-sections") {
    throw new ReportCardValidationError(
      "INVALID_FIELD_MANIFEST",
      "INVALID_FIELD_MANIFEST: 未识别的字段边界策略。"
    );
  }
  return {
    cardHeadingLevel: 3,
    fieldStrategy: profile.fieldStrategy
  };
}

function normalizeRelativePath(value: string): string {
  return value.replace(/\\/gu, "/").normalize("NFC").trim();
}

function normalizeName(value: string): string {
  return value.normalize("NFC").trim();
}

function toMarkdownCardBlock(card: ReportCard): MarkdownCardBlock {
  return {
    name: card.cardName,
    range: card.range,
    bodyRange: card.bodyRange
  };
}

function resolveMatchedCards(cards: readonly ReportCard[], cardIds: readonly string[]): ReportCard[] {
  const seen = new Set<string>();
  const byId = new Map(cards.map((card) => [card.cardId, card]));
  const matched: ReportCard[] = [];
  for (const cardId of cardIds) {
    if (seen.has(cardId)) {
      throw new ReportCardValidationError(
        "INVALID_FIELD_MANIFEST",
        "INVALID_FIELD_MANIFEST: matchedCardIds 包含重复 cardId：" + cardId
      );
    }
    seen.add(cardId);
    const card = byId.get(cardId);
    if (card === undefined) {
      throw new ReportCardValidationError("CARD_NOT_FOUND", "CARD_NOT_FOUND: 未找到 cardId：" + cardId);
    }
    matched.push(card);
  }
  return matched;
}

function resolveMatchedCardsResult(
  cards: readonly ReportCard[],
  cardIds: readonly string[],
  content: string
): { ok: true; cards: ReportCard[] } | Extract<ReportCardChangeResult, { ok: false }> {
  try {
    return { ok: true, cards: resolveMatchedCards(cards, cardIds) };
  } catch (error) {
    return validationFailure(content, error);
  }
}

function parseSingleCardContent(
  content: string,
  expectedCardName: string | undefined
): { card: MarkdownCardBlock } {
  const markdownStructure = inspectMarkdownStructure(content);
  if (markdownStructure.issues.length > 0) {
    throw new ReportCardValidationError(
      "INVALID_CARD_CONTENT",
      "INVALID_CARD_CONTENT: content Markdown 结构无效：" +
        markdownStructure.issues.map((issue) => issue.message).join("；")
    );
  }
  const cards = parseMarkdownCardBlocks(content);
  if (cards.length !== 1) {
    throw new ReportCardValidationError(
      "INVALID_CARD_CONTENT",
      "INVALID_CARD_CONTENT: content 必须且只能包含一张 ### 卡片。"
    );
  }
  const card = cards[0];
  if (card === undefined || content.slice(0, card.range.start).trim().length > 0 || content.slice(card.range.end).trim().length > 0) {
    throw new ReportCardValidationError(
      "INVALID_CARD_CONTENT",
      "INVALID_CARD_CONTENT: content 不能在卡片外包含额外正文。"
    );
  }
  if (expectedCardName !== undefined && normalizeName(card.name) !== normalizeName(expectedCardName)) {
    throw new ReportCardValidationError(
      "INVALID_CARD_TITLE",
      "INVALID_CARD_TITLE: 卡片标题必须是 " + expectedCardName
    );
  }
  return { card };
}

function parseWholeCardChangeContent(
  content: string,
  expectedCardName: string
): { card: MarkdownCardBlock; content: string } {
  try {
    return { ...parseSingleCardContent(content, expectedCardName), content };
  } catch (originalError) {
    const recoveredContent = decodeSingleEscapedNewlineLayer(content);
    if (recoveredContent === undefined) {
      throw originalError;
    }
    try {
      return { ...parseSingleCardContent(recoveredContent, expectedCardName), content: recoveredContent };
    } catch {
      throw originalError;
    }
  }
}

function decodeSingleEscapedNewlineLayer(content: string): string | undefined {
  if (content.includes("\n") || content.includes("\r")) {
    return undefined;
  }

  let recovered = "";
  let decoded = false;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== "\\" || content[index - 1] === "\\") {
      recovered += content[index];
      continue;
    }
    if (content.startsWith("\\r\\n", index)) {
      recovered += "\r\n";
      index += 3;
      decoded = true;
      continue;
    }
    if (content.startsWith("\\n", index)) {
      recovered += "\n";
      index += 1;
      decoded = true;
      continue;
    }
    if (content.startsWith("\\r", index)) {
      recovered += "\r";
      index += 1;
      decoded = true;
      continue;
    }
    recovered += content[index];
  }
  return decoded ? recovered : undefined;
}

function validateFieldContent(
  content: string,
  expectedFieldName: string,
  strategy: MarkdownFieldStrategy,
  lineEnding: string
): string {
  const normalizedInput = content.trim();
  const wrapper = "### 字段校验" + lineEnding + lineEnding + normalizedInput;
  const cards = parseMarkdownCardBlocks(wrapper);
  const card = cards[0];
  if (cards.length !== 1 || card === undefined) {
    throw new ReportCardValidationError(
      "INVALID_FIELD_CONTENT",
      "INVALID_FIELD_CONTENT: content 不能包含额外卡片。"
    );
  }
  const fields = parseMarkdownFieldBlocks(wrapper, card, strategy);
  if (fields.length !== 1 || normalizeName(fields[0]?.name ?? "") !== normalizeName(expectedFieldName)) {
    throw new ReportCardValidationError(
      "INVALID_FIELD_CONTENT",
      "INVALID_FIELD_CONTENT: content 必须包含一个完整且同名的字段块。"
    );
  }
  const field = fields[0];
  if (
    field === undefined ||
    wrapper.slice(card.bodyRange.start, field.range.start).trim().length > 0 ||
    wrapper.slice(field.range.end).trim().length > 0
  ) {
    throw new ReportCardValidationError(
      "INVALID_FIELD_CONTENT",
      "INVALID_FIELD_CONTENT: content 不能携带字段外正文或其他字段。"
    );
  }
  return normalizeBlock(content, lineEnding);
}

function renderCardFieldChanges(
  card: ReportCard,
  reportContent: string,
  replacements: readonly ValidatedFieldReplacement[],
  additions: readonly ValidatedFieldAddition[],
  strategy: MarkdownFieldStrategy,
  lineEnding: string
): string {
  let cardMarkdown = reportContent.slice(card.range.start, card.range.end);
  for (const replacement of [...replacements].sort(
    (left, right) => (right.field.range?.start ?? 0) - (left.field.range?.start ?? 0)
  )) {
    const range = replacement.field.range;
    if (range === undefined) {
      continue;
    }
    const start = range.start - card.range.start;
    const end = range.end - card.range.start;
    cardMarkdown = cardMarkdown.slice(0, start) + replacement.replacement + cardMarkdown.slice(end);
  }

  if (additions.length === 0) {
    return cardMarkdown;
  }

  const cardAfterReplacements = parseMarkdownCardBlocks(cardMarkdown)[0];
  const existingFields =
    cardAfterReplacements === undefined
      ? []
      : parseMarkdownFieldBlocks(cardMarkdown, cardAfterReplacements, strategy);
  const trailing = trailingLineEndings(cardMarkdown) || lineEnding;
  const body = trimEndLineEndings(cardMarkdown);
  const separator = existingFields.length === 0 ? lineEnding + lineEnding : lineEnding;
  const additionContent = additions.map((addition) => trimEndLineEndings(addition.addition)).join(lineEnding);
  return body + separator + additionContent + trailing;
}

function appendCard(content: string, reportRelativePath: string, cardMarkdown: string): string {
  const lineEnding = detectDominantLineEnding(content);
  if (content.trim().length === 0) {
    return "# " + reportTitleFromPath(reportRelativePath) + lineEnding + lineEnding + cardMarkdown;
  }
  return trimEndLineEndings(content) + lineEnding + lineEnding + cardMarkdown;
}

function reportTitleFromPath(reportRelativePath: string): string {
  const leaf = normalizeRelativePath(reportRelativePath).split("/").pop() ?? reportRelativePath;
  const extension = leaf.lastIndexOf(".");
  return extension > 0 ? leaf.slice(0, extension) : leaf;
}

function normalizeBlock(content: string, lineEnding: string, trailing: string = lineEnding): string {
  return content.trimEnd().replace(/\r\n|\r|\n/gu, lineEnding) + trailing;
}

function trailingLineEndings(value: string): string {
  return value.match(/(?:\r\n|\r|\n)+$/u)?.[0] ?? "";
}

function trimEndLineEndings(value: string): string {
  return value.replace(/(?:\r\n|\r|\n)+$/u, "");
}

function detectDominantLineEnding(value: string): string {
  const crlf = value.match(/\r\n/gu)?.length ?? 0;
  const bareLf = (value.match(/\n/gu)?.length ?? 0) - crlf;
  return crlf > bareLf ? "\r\n" : "\n";
}

function createIncomingFieldId(candidateIdentity: string, fieldName: string, occurrence: number): string {
  return "incoming-field-" + hashReportContent(JSON.stringify([candidateIdentity, normalizeName(fieldName), occurrence])).slice(0, 24);
}

function countCardNames(cards: readonly ReportCard[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const card of cards) {
    const name = normalizeName(card.cardName);
    result.set(name, (result.get(name) ?? 0) + 1);
  }
  return result;
}

function groupByCardId<T>(items: readonly T[], getCardId: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const cardId = getCardId(item);
    const existing = grouped.get(cardId) ?? [];
    existing.push(item);
    grouped.set(cardId, existing);
  }
  return grouped;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function success(
  originalContent: string,
  content: string,
  operations: ReportCardChangeOperation[],
  changedCardIds: string[],
  changedFieldIds: string[]
): Extract<ReportCardChangeResult, { ok: true }> {
  return {
    ok: true,
    changed: content !== originalContent,
    content,
    newReportHash: hashReportContent(content),
    operations,
    changedCardIds,
    changedFieldIds
  };
}

function failure(
  content: string,
  code: ReportCardChangeErrorCode,
  message: string,
  recoverableByModel = false
): Extract<ReportCardChangeResult, { ok: false }> {
  return {
    ok: false,
    changed: false,
    content,
    newReportHash: hashReportContent(content),
    operations: [],
    changedCardIds: [],
    changedFieldIds: [],
    code,
    message,
    recoverableByModel
  };
}

function validationFailure(
  content: string,
  error: unknown
): Extract<ReportCardChangeResult, { ok: false }> {
  if (error instanceof ReportCardValidationError) {
    return failure(content, error.code, error.message, true);
  }
  return failure(content, "INVALID_FIELD_MANIFEST", "INVALID_FIELD_MANIFEST: " + String(error));
}
