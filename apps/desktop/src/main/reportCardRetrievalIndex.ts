import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  hashReportContent,
  parseReportCards,
  type ReportCard,
  type ReportCardBoundaryProfile
} from "@novel-extractor/tools";
import {
  buildNormalizedNames,
  compareStable,
  normalizeName,
  type CardRetrievalDocument as CoreCardRetrievalDocument,
  type CardRetrievalRelationEdge
} from "@novel-extractor/retrieval";
import type { ReportCardIndex, ReportCardIndexCard } from "./reportCardIndex";
import {
  extractReportCardRelationshipEdges,
  type ReportCardRelationshipExtractionPolicy
} from "./reportCardRelationshipExtraction";

export const REPORT_CARD_RETRIEVAL_MANIFEST_VERSION = 1;
export const REPORT_CARD_RETRIEVAL_DOCUMENT_VERSION = "card-retrieval-document-v1";

export interface CardRetrievalDocument extends CoreCardRetrievalDocument {
  retrievalTextHash: string;
}

export interface CardRetrievalDocumentAdapterInput {
  reportIdentity: string;
  indexCard: ReportCardIndexCard;
  reportCard: ReportCard;
}

/**
 * Project/template-specific field selection belongs in configuration and is injected here.
 * The default adapter intentionally knows no template field names.
 */
export interface CardRetrievalDocumentAdapter {
  normalizedNames?(input: CardRetrievalDocumentAdapterInput): readonly string[];
  lexicalText?(input: CardRetrievalDocumentAdapterInput): string;
  embeddingText?(input: CardRetrievalDocumentAdapterInput): string;
  relationKeys?(input: CardRetrievalDocumentAdapterInput): readonly string[];
  relationEdges?(input: CardRetrievalDocumentAdapterInput): readonly CardRetrievalRelationEdge[];
}

export interface BuildReportCardRetrievalDocumentsInput {
  reportIdentity: string;
  reportRelativePath: string;
  reportContent: string;
  index: ReportCardIndex;
  policyHash: string;
  retrievalDocumentVersion?: string;
  boundaryProfile?: ReportCardBoundaryProfile;
  embeddingTextMaxChars?: number;
  relationshipPolicy?: ReportCardRelationshipExtractionPolicy;
  adapter?: CardRetrievalDocumentAdapter;
}

export interface ReportCardRetrievalManifestCard {
  cardId: string;
  cardHash: string;
  retrievalTextHash: string;
}

export interface ReportCardRetrievalManifest {
  version: 1;
  bookId: string;
  reportIdentity: string;
  reportHash: string;
  policyHash: string;
  retrievalDocumentVersion: string;
  cards: ReportCardRetrievalManifestCard[];
  updatedAt: string;
}

export type ReportCardRetrievalIndexErrorCode =
  | "REPORT_CARD_RETRIEVAL_INDEX_INVALID"
  | "REPORT_CARD_RETRIEVAL_INDEX_STALE"
  | "REPORT_CARD_RETRIEVAL_INDEX_CORRUPTED"
  | "REPORT_CARD_RETRIEVAL_INDEX_PATH_UNSAFE";

export class ReportCardRetrievalIndexError extends Error {
  readonly code: ReportCardRetrievalIndexErrorCode;

  constructor(code: ReportCardRetrievalIndexErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReportCardRetrievalIndexError";
    this.code = code;
  }
}

export interface EnsureReportCardRetrievalManifestInput extends BuildReportCardRetrievalDocumentsInput {
  projectRoot: string;
  manifestRelativePath: string;
  now: () => string;
}

export interface EnsureReportCardRetrievalManifestResult {
  status: "reused" | "rebuilt";
  rebuildReason?: "missing" | "corrupted" | "stale";
  manifest: ReportCardRetrievalManifest;
  documents: CardRetrievalDocument[];
}

const saveLocksByPath = new Map<string, Promise<void>>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hasOnlyKeys(value: Record<string, unknown>, allowedKeys: readonly string[]): boolean {
  const allowed = new Set(allowedKeys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort(compareStable);
}

function uniqueSortedRelationEdges(
  values: readonly CardRetrievalRelationEdge[]
): CardRetrievalRelationEdge[] {
  const edges = new Map<string, CardRetrievalRelationEdge>();
  for (const value of values) {
    const neighbor = normalizeName(value.neighbor.value);
    const keyType = value.neighbor.keyType ? normalizeName(value.neighbor.keyType) : undefined;
    const relationType = normalizeName(value.relationType);
    if (!neighbor || !relationType) continue;
    const edge: CardRetrievalRelationEdge = {
      neighbor: { value: neighbor, ...(keyType ? { keyType } : {}) },
      relationType,
      direction: value.direction
    };
    const identity = [keyType ?? "", neighbor, relationType, value.direction].join("\u0000");
    edges.set(identity, edge);
  }
  return [...edges.entries()]
    .sort(([left], [right]) => compareStable(left, right))
    .map(([, edge]) => edge);
}

export function normalizeRetrievalName(value: string): string {
  return normalizeName(value);
}

function titleNames(cardName: string): string[] {
  return buildNormalizedNames(cardName);
}

function takeCodePoints(value: string, maxChars: number): string {
  return Array.from(value).slice(0, maxChars).join("");
}

function assertBuildInput(input: BuildReportCardRetrievalDocumentsInput): void {
  if (!isNonEmptyString(input.reportIdentity) || !isNonEmptyString(input.policyHash)) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_INVALID",
      "retrieval document construction requires report identity and policy hash"
    );
  }
  if (input.index.reportIdentity && input.index.reportIdentity !== input.reportIdentity) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_STALE",
      "report-card index identity does not match the retrieval report identity"
    );
  }
  if (input.index.reportHash !== hashReportContent(input.reportContent)) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_STALE",
      "report-card index hash does not match the formal report"
    );
  }
}

function resolveBoundaryProfile(input: BuildReportCardRetrievalDocumentsInput): ReportCardBoundaryProfile | undefined {
  const indexedProfile = input.index.cards[0]?.boundaryProfile;
  const selected = input.boundaryProfile ?? indexedProfile;
  if (
    selected &&
    input.index.cards.some(
      (card) =>
        card.boundaryProfile.cardHeadingLevel !== selected.cardHeadingLevel ||
        card.boundaryProfile.fieldStrategy !== selected.fieldStrategy
    )
  ) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_STALE",
      "report-card index contains a boundary profile inconsistent with retrieval parsing"
    );
  }
  return selected;
}

export function buildReportCardRetrievalDocuments(
  input: BuildReportCardRetrievalDocumentsInput
): CardRetrievalDocument[] {
  assertBuildInput(input);
  const embeddingTextMaxChars = input.embeddingTextMaxChars ?? 2_000;
  if (!Number.isInteger(embeddingTextMaxChars) || embeddingTextMaxChars <= 0) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_INVALID",
      "embedding text maximum must be a positive integer"
    );
  }

  const parsed = parseReportCards({
    content: input.reportContent,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: resolveBoundaryProfile(input)
  });
  const reportCardsById = new Map(parsed.cards.map((card) => [card.cardId, card] as const));
  if (parsed.cards.length !== input.index.cards.length) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_STALE",
      "formal report cards do not match the report-card index"
    );
  }

  const prepared = [...input.index.cards]
    .sort((left, right) => left.ordinal - right.ordinal || left.cardId.localeCompare(right.cardId))
    .map((indexCard) => {
      const reportCard = reportCardsById.get(indexCard.cardId);
      if (
        !reportCard ||
        reportCard.cardHash !== indexCard.cardHash ||
        reportCard.cardName !== indexCard.cardName ||
        reportCard.ordinal !== indexCard.ordinal
      ) {
        throw new ReportCardRetrievalIndexError(
          "REPORT_CARD_RETRIEVAL_INDEX_STALE",
          `formal report card ${indexCard.cardId} does not match the report-card index`
        );
      }
      const adapterInput = { reportIdentity: input.reportIdentity, indexCard, reportCard };
      const normalizedNames = uniqueSorted([
        ...titleNames(indexCard.cardName),
        ...(input.adapter?.normalizedNames?.(adapterInput) ?? []).map(normalizeRetrievalName)
      ]);
      const lexicalText =
        input.adapter?.lexicalText?.(adapterInput) ??
        `${indexCard.cardName}\n${indexCard.summary}\n${reportCard.cardMarkdown}`;
      const embeddingText = takeCodePoints(
        input.adapter?.embeddingText?.(adapterInput) ??
          `${indexCard.cardName}\n${indexCard.summary}\n${reportCard.cardMarkdown}`,
        embeddingTextMaxChars
      );
      const relationKeys = uniqueSorted(input.adapter?.relationKeys?.(adapterInput) ?? []);
      return {
        indexCard,
        reportCard,
        adapterInput,
        normalizedNames,
        lexicalText,
        embeddingText,
        relationKeys
      };
    });
  const relationshipDocuments: CoreCardRetrievalDocument[] = prepared.map((item) => ({
    cardId: item.indexCard.cardId,
    cardHash: item.indexCard.cardHash,
    cardName: item.indexCard.cardName,
    normalizedNames: item.normalizedNames,
    summary: item.indexCard.summary,
    lexicalText: item.lexicalText,
    embeddingText: item.embeddingText,
    relationKeys: item.relationKeys,
    relationEdges: []
  }));

  return prepared.map((item) => {
      const configuredEdges = input.relationshipPolicy
        ? extractReportCardRelationshipEdges({
            cardMarkdown: item.reportCard.cardMarkdown,
            documents: relationshipDocuments,
            policy: input.relationshipPolicy,
            excludedCardIds: [item.indexCard.cardId]
          })
        : [];
      const adapterEdges = input.adapter?.relationEdges?.(item.adapterInput) ?? [];
      const relationEdges = uniqueSortedRelationEdges([...configuredEdges, ...adapterEdges]);
      const retrievalTextHash = hashJson({
        version: input.retrievalDocumentVersion ?? REPORT_CARD_RETRIEVAL_DOCUMENT_VERSION,
        policyHash: input.policyHash,
        normalizedNames: item.normalizedNames,
        lexicalText: item.lexicalText,
        embeddingText: item.embeddingText,
        relationKeys: item.relationKeys,
        relationEdges
      });
      return {
        cardId: item.indexCard.cardId,
        cardHash: item.indexCard.cardHash,
        cardName: item.indexCard.cardName,
        normalizedNames: item.normalizedNames,
        summary: item.indexCard.summary,
        lexicalText: item.lexicalText,
        embeddingText: item.embeddingText,
        relationKeys: item.relationKeys,
        relationEdges,
        retrievalTextHash
      };
    });
}

export function buildReportCardRetrievalManifest(input: {
  index: ReportCardIndex;
  reportIdentity: string;
  policyHash: string;
  documents: readonly CardRetrievalDocument[];
  retrievalDocumentVersion?: string;
  updatedAt: string;
}): ReportCardRetrievalManifest {
  const cards = input.documents.map((document) => ({
    cardId: document.cardId,
    cardHash: document.cardHash,
    retrievalTextHash: document.retrievalTextHash
  }));
  return {
    version: REPORT_CARD_RETRIEVAL_MANIFEST_VERSION,
    bookId: input.index.bookId,
    reportIdentity: input.reportIdentity,
    reportHash: input.index.reportHash,
    policyHash: input.policyHash,
    retrievalDocumentVersion:
      input.retrievalDocumentVersion ?? REPORT_CARD_RETRIEVAL_DOCUMENT_VERSION,
    cards,
    updatedAt: input.updatedAt
  };
}

function assertManifest(value: unknown): asserts value is ReportCardRetrievalManifest {
  if (
    !isPlainRecord(value) ||
    !hasOnlyKeys(value, [
      "version",
      "bookId",
      "reportIdentity",
      "reportHash",
      "policyHash",
      "retrievalDocumentVersion",
      "cards",
      "updatedAt"
    ]) ||
    value.version !== REPORT_CARD_RETRIEVAL_MANIFEST_VERSION ||
    !isNonEmptyString(value.bookId) ||
    !isNonEmptyString(value.reportIdentity) ||
    !isNonEmptyString(value.reportHash) ||
    !isNonEmptyString(value.policyHash) ||
    !isNonEmptyString(value.retrievalDocumentVersion) ||
    !isNonEmptyString(value.updatedAt) ||
    !Array.isArray(value.cards)
  ) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_CORRUPTED",
      "report-card retrieval manifest has an invalid structure"
    );
  }
  const ids = new Set<string>();
  for (const card of value.cards) {
    if (
      !isPlainRecord(card) ||
      !hasOnlyKeys(card, ["cardId", "cardHash", "retrievalTextHash"]) ||
      !isNonEmptyString(card.cardId) ||
      !isNonEmptyString(card.cardHash) ||
      !isNonEmptyString(card.retrievalTextHash) ||
      ids.has(card.cardId)
    ) {
      throw new ReportCardRetrievalIndexError(
        "REPORT_CARD_RETRIEVAL_INDEX_CORRUPTED",
        "report-card retrieval manifest contains invalid card metadata"
      );
    }
    ids.add(card.cardId);
  }
}

function manifestMatches(
  current: ReportCardRetrievalManifest,
  expected: ReportCardRetrievalManifest
): boolean {
  return (
    current.bookId === expected.bookId &&
    current.reportIdentity === expected.reportIdentity &&
    current.reportHash === expected.reportHash &&
    current.policyHash === expected.policyHash &&
    current.retrievalDocumentVersion === expected.retrievalDocumentVersion &&
    current.cards.length === expected.cards.length &&
    current.cards.every((card, index) => {
      const wanted = expected.cards[index];
      return (
        wanted !== undefined &&
        card.cardId === wanted.cardId &&
        card.cardHash === wanted.cardHash &&
        card.retrievalTextHash === wanted.retrievalTextHash
      );
    })
  );
}

function resolveSafeProjectPath(projectRoot: string, relativePath: string): string {
  const normalized = relativePath.replace(/\\/gu, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_PATH_UNSAFE",
      "retrieval manifest path must be a safe project-relative path"
    );
  }
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(root, ...normalized.split("/"));
  const relative = path.relative(root, resolved);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_PATH_UNSAFE",
      "retrieval manifest path resolves outside the project root"
    );
  }
  return resolved;
}

async function readManifest(filePath: string): Promise<ReportCardRetrievalManifest | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new ReportCardRetrievalIndexError(
      "REPORT_CARD_RETRIEVAL_INDEX_CORRUPTED",
      "report-card retrieval manifest contains invalid JSON",
      { cause: error }
    );
  }
  assertManifest(parsed);
  return structuredClone(parsed);
}

async function saveManifestAtomically(
  filePath: string,
  manifest: ReportCardRetrievalManifest
): Promise<void> {
  const previous = saveLocksByPath.get(filePath) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(async () => {
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    let wroteTemp = false;
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      wroteTemp = true;
      await fs.rename(tempPath, filePath);
    } catch (error) {
      if (wroteTemp) {
        await fs.unlink(tempPath).catch(() => undefined);
      }
      throw error;
    }
  });
  saveLocksByPath.set(filePath, current);
  try {
    await current;
  } finally {
    if (saveLocksByPath.get(filePath) === current) {
      saveLocksByPath.delete(filePath);
    }
  }
}

export async function ensureReportCardRetrievalManifest(
  input: EnsureReportCardRetrievalManifestInput
): Promise<EnsureReportCardRetrievalManifestResult> {
  const documents = buildReportCardRetrievalDocuments(input);
  const expected = buildReportCardRetrievalManifest({
    index: input.index,
    reportIdentity: input.reportIdentity,
    policyHash: input.policyHash,
    documents,
    retrievalDocumentVersion: input.retrievalDocumentVersion,
    updatedAt: input.now()
  });
  const manifestPath = resolveSafeProjectPath(input.projectRoot, input.manifestRelativePath);
  let current: ReportCardRetrievalManifest | undefined;
  let rebuildReason: EnsureReportCardRetrievalManifestResult["rebuildReason"] = "missing";
  try {
    current = await readManifest(manifestPath);
  } catch (error) {
    if (error instanceof ReportCardRetrievalIndexError && error.code === "REPORT_CARD_RETRIEVAL_INDEX_CORRUPTED") {
      rebuildReason = "corrupted";
    } else {
      throw error;
    }
  }
  if (current && manifestMatches(current, expected)) {
    return { status: "reused", manifest: current, documents };
  }
  if (current) {
    rebuildReason = "stale";
  }
  await saveManifestAtomically(manifestPath, expected);
  return { status: "rebuilt", rebuildReason, manifest: expected, documents };
}
