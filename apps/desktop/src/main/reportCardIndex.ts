import fs from "node:fs/promises";
import path from "node:path";
import { getDefaultConfig } from "@novel-extractor/config";
import {
  hashReportContent,
  parseReportCards,
  type ReportCardBoundaryProfile
} from "@novel-extractor/tools";

export const REPORT_CARD_INDEX_VERSION = 1;
export const REPORT_CARD_INDEX_BOOTSTRAP_FAILURE = "INDEX_BOOTSTRAP_FAILED";
const DEFAULT_STAGED_CARD_SUMMARY_MAX_CHARS =
  getDefaultConfig().stagedCardFlowDefaults.summaryMaxChars;

export type ReportCardIndexErrorCode =
  | "REPORT_CARD_INDEX_CORRUPTED"
  | "REPORT_CARD_INDEX_PATH_UNSAFE"
  | "REPORT_CARD_INDEX_INVALID"
  | "REPORT_CARD_INDEX_STALE";

export class ReportCardIndexError extends Error {
  readonly code: ReportCardIndexErrorCode;

  constructor(code: ReportCardIndexErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReportCardIndexError";
    this.code = code;
  }
}

export interface ReportCardIndexCard {
  cardId: string;
  ordinal: number;
  cardName: string;
  summary: string;
  cardHash: string;
  boundaryProfile: ReportCardBoundaryProfile;
}

export interface ReportCardIndexBootstrapFailure {
  code: typeof REPORT_CARD_INDEX_BOOTSTRAP_FAILURE;
  message: string;
  reportHash: string;
  pendingCards: Array<{
    cardId: string;
    cardHash: string;
  }>;
  updatedAt: string;
}

export interface ReportCardIndex {
  version: 1;
  bookId: string;
  /** Stable identity of the formal report this index describes. */
  reportIdentity?: string;
  /** The template that last established this index, retained for diagnostics. */
  templateId: string;
  outputFileName: string;
  reportHash: string;
  updatedAt: string;
  cards: ReportCardIndexCard[];
  bootstrapFailure?: ReportCardIndexBootstrapFailure;
}

export interface ReportCardIndexSummaryRequest {
  cardId: string;
  cardName: string;
  cardMarkdown: string;
  cardHash: string;
  previousSummary?: string;
}

export interface ReportCardIndexSummaryResponse {
  cardId: string;
  summary: string;
}

export interface ReportCardIndexRefreshPlan {
  reportHash: string;
  cards: Array<{
    cardId: string;
    ordinal: number;
    cardName: string;
    cardMarkdown: string;
    cardHash: string;
    boundaryProfile: ReportCardBoundaryProfile;
  }>;
  reusableCardsById: ReadonlyMap<string, ReportCardIndexCard>;
  summaryRequests: ReportCardIndexSummaryRequest[];
}

export interface BuildReportCardIndexRefreshPlanInput {
  reportContent: string;
  reportRelativePath: string;
  boundaryProfile: ReportCardBoundaryProfile;
  previousIndex?: ReportCardIndex;
}

export interface CompleteReportCardIndexRefreshInput {
  plan: ReportCardIndexRefreshPlan;
  bookId: string;
  reportIdentity: string;
  templateId: string;
  outputFileName: string;
  updatedAt: string;
  summaryMaxChars: number;
  summaryResponses: readonly ReportCardIndexSummaryResponse[];
}

export interface ReportCardIndexChangedCard {
  cardId: string;
  expectedCardHash: string;
  cardHash: string;
  summary: string;
}

export interface UpdateReportCardIndexAfterCardChangesInput {
  index: ReportCardIndex;
  reportHash: string;
  updatedAt: string;
  summaryMaxChars: number;
  changedCards: readonly ReportCardIndexChangedCard[];
}

export interface LoadReportCardIndexInput {
  projectRoot: string;
  indexRelativePath: string;
  reportRelativePath: string;
  summaryMaxChars?: number;
}

export type ReportCardIndexLoadStatus =
  | "missing"
  | "report_missing"
  | "ready"
  | "stale"
  | "bootstrap_failed";

export interface ReportCardIndexLoadResult {
  status: ReportCardIndexLoadStatus;
  index?: ReportCardIndex;
  reportHash?: string;
}

export interface SaveReportCardIndexInput {
  projectRoot: string;
  indexRelativePath: string;
  index: ReportCardIndex;
  summaryMaxChars: number;
}

export interface EnsureReportCardIndexInput {
  projectRoot: string;
  indexRelativePath: string;
  reportRelativePath: string;
  bookId: string;
  reportIdentity: string;
  templateId: string;
  outputFileName: string;
  boundaryProfile: ReportCardBoundaryProfile;
  summaryMaxChars: number;
  now: () => string;
  summarizeCards: (
    requests: readonly ReportCardIndexSummaryRequest[]
  ) => Promise<readonly ReportCardIndexSummaryResponse[]>;
  /** Cancellation/delete signals must escape instead of being persisted as a retryable bootstrap failure. */
  rethrowSummaryError?: (error: unknown) => boolean;
}

export type EnsureReportCardIndexStatus = "created_empty" | "reused" | "rebuilt" | "bootstrap_failed";
export type EnsureReportCardIndexChangeKind = "created" | "updated" | "none" | "failed";

export interface EnsureReportCardIndexResult {
  status: EnsureReportCardIndexStatus;
  changeKind: EnsureReportCardIndexChangeKind;
  index: ReportCardIndex;
  summaryReevaluatedCardIds: string[];
}

const saveLocksByPath = new Map<string, Promise<void>>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function countUnicodeCodePoints(value: string): number {
  return Array.from(value).length;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function sameBoundaryProfile(
  left: ReportCardBoundaryProfile,
  right: ReportCardBoundaryProfile
): boolean {
  return left.cardHeadingLevel === right.cardHeadingLevel && left.fieldStrategy === right.fieldStrategy;
}

function isBoundaryProfile(value: unknown): value is ReportCardBoundaryProfile {
  return (
    isPlainRecord(value) &&
    value.cardHeadingLevel === 3 &&
    (value.fieldStrategy === "markdown-fields" || value.fieldStrategy === "level-four-sections")
  );
}

function assertSummary(summary: string, summaryMaxChars: number): void {
  if (!isNonEmptyString(summary) || countUnicodeCodePoints(summary) > summaryMaxChars) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_INVALID",
      `report-card summary must be non-empty and at most ${summaryMaxChars} Unicode code points`
    );
  }
}

function assertSummaryMaxChars(summaryMaxChars: number): void {
  if (!Number.isSafeInteger(summaryMaxChars) || summaryMaxChars <= 0) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_INVALID",
      "report-card summary max chars must be a positive integer"
    );
  }
}

function assertIndexStructure(index: unknown, summaryMaxChars: number): asserts index is ReportCardIndex {
  assertSummaryMaxChars(summaryMaxChars);
  if (!isPlainRecord(index) || index.version !== REPORT_CARD_INDEX_VERSION) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_CORRUPTED",
      "report-card index has an invalid version"
    );
  }
  if (
    !isNonEmptyString(index.bookId) ||
    !isNonEmptyString(index.templateId) ||
    !isNonEmptyString(index.outputFileName) ||
    !isNonEmptyString(index.reportHash) ||
    !isNonEmptyString(index.updatedAt) ||
    !Array.isArray(index.cards)
  ) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_CORRUPTED",
      "report-card index is missing required fields"
    );
  }
  if (index.reportIdentity !== undefined && !isNonEmptyString(index.reportIdentity)) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_CORRUPTED",
      "report-card index has an invalid report identity"
    );
  }

  const cardIds = new Set<string>();
  for (const [ordinal, card] of index.cards.entries()) {
    if (
      !isPlainRecord(card) ||
      !isNonEmptyString(card.cardId) ||
      card.ordinal !== ordinal ||
      !isNonEmptyString(card.cardName) ||
      !isNonEmptyString(card.cardHash) ||
      !isBoundaryProfile(card.boundaryProfile) ||
      cardIds.has(card.cardId)
    ) {
      throw new ReportCardIndexError(
        "REPORT_CARD_INDEX_CORRUPTED",
        "report-card index contains invalid or duplicate card metadata"
      );
    }
    assertSummary(card.summary as string, summaryMaxChars);
    cardIds.add(card.cardId);
  }

  if (index.bootstrapFailure !== undefined) {
    const failure = index.bootstrapFailure;
    if (
      !isPlainRecord(failure) ||
      failure.code !== REPORT_CARD_INDEX_BOOTSTRAP_FAILURE ||
      !isNonEmptyString(failure.message) ||
      !isNonEmptyString(failure.reportHash) ||
      !isNonEmptyString(failure.updatedAt) ||
      !Array.isArray(failure.pendingCards)
    ) {
      throw new ReportCardIndexError(
        "REPORT_CARD_INDEX_CORRUPTED",
        "report-card index contains an invalid bootstrap failure"
      );
    }
    const pendingKeys = new Set<string>();
    for (const pendingCard of failure.pendingCards) {
      if (
        !isPlainRecord(pendingCard) ||
        !isNonEmptyString(pendingCard.cardId) ||
        !isNonEmptyString(pendingCard.cardHash) ||
        pendingKeys.has(`${pendingCard.cardId}\u001f${pendingCard.cardHash}`)
      ) {
        throw new ReportCardIndexError(
          "REPORT_CARD_INDEX_CORRUPTED",
          "report-card index contains duplicate or invalid pending cards"
        );
      }
      pendingKeys.add(`${pendingCard.cardId}\u001f${pendingCard.cardHash}`);
    }
  }
}

function assertSafeProjectRelativePath(relativePath: string, label: string): string {
  const normalized = relativePath.replace(/\\/gu, "/");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_PATH_UNSAFE",
      `${label} must be a safe project-relative path`
    );
  }
  return normalized;
}

function resolveProjectPath(projectRoot: string, relativePath: string, label: string): string {
  const normalizedRelativePath = assertSafeProjectRelativePath(relativePath, label);
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(root, ...normalizedRelativePath.split("/"));
  const relative = path.relative(root, resolved);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_PATH_UNSAFE",
      `${label} resolves outside the project root`
    );
  }
  return resolved;
}

async function readUtf8IfExists(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function loadIndexFile(
  indexPath: string,
  summaryMaxChars: number
): Promise<ReportCardIndex | undefined> {
  const raw = await readUtf8IfExists(indexPath);
  if (raw === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_CORRUPTED",
      "report-card index contains invalid JSON",
      { cause: error }
    );
  }
  assertIndexStructure(parsed, summaryMaxChars);
  return clone(parsed);
}

async function runWithSaveLock(filePath: string, action: () => Promise<void>): Promise<void> {
  const previous = saveLocksByPath.get(filePath) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(action);
  saveLocksByPath.set(filePath, current);
  try {
    await current;
  } finally {
    if (saveLocksByPath.get(filePath) === current) {
      saveLocksByPath.delete(filePath);
    }
  }
}

async function saveIndexFileAtomically(indexPath: string, index: ReportCardIndex): Promise<void> {
  await runWithSaveLock(indexPath, async () => {
    const tempPath = `${indexPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    let tempWritten = false;
    try {
      await fs.mkdir(path.dirname(indexPath), { recursive: true });
      await fs.writeFile(tempPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
      tempWritten = true;
      await fs.rename(tempPath, indexPath);
    } catch (error) {
      if (tempWritten) {
        try {
          await fs.unlink(tempPath);
        } catch {
          // Preserve the original write failure when best-effort temp cleanup also fails.
        }
      }
      throw error;
    }
  });
}

function toIndexCard(card: ReportCardIndexRefreshPlan["cards"][number], summary: string): ReportCardIndexCard {
  return {
    cardId: card.cardId,
    ordinal: card.ordinal,
    cardName: card.cardName,
    summary,
    cardHash: card.cardHash,
    boundaryProfile: clone(card.boundaryProfile)
  };
}

function createEmptyReportCardIndex(input: {
  bookId: string;
  reportIdentity: string;
  templateId: string;
  outputFileName: string;
  updatedAt: string;
}): ReportCardIndex {
  return {
    version: REPORT_CARD_INDEX_VERSION,
    bookId: input.bookId,
    reportIdentity: input.reportIdentity,
    templateId: input.templateId,
    outputFileName: input.outputFileName,
    reportHash: hashReportContent(""),
    updatedAt: input.updatedAt,
    cards: []
  };
}

function indexUsesBoundaryProfile(index: ReportCardIndex, boundaryProfile: ReportCardBoundaryProfile): boolean {
  return index.cards.every((card) => sameBoundaryProfile(card.boundaryProfile, boundaryProfile));
}

function indexMatchesRefreshPlan(
  index: ReportCardIndex,
  plan: ReportCardIndexRefreshPlan
): boolean {
  return (
    index.reportHash === plan.reportHash &&
    index.cards.length === plan.cards.length &&
    index.cards.every((indexCard, ordinal) => {
      const reportCard = plan.cards[ordinal];
      return (
        reportCard !== undefined &&
        indexCard.cardId === reportCard.cardId &&
        indexCard.cardName === reportCard.cardName &&
        indexCard.cardHash === reportCard.cardHash &&
        indexCard.ordinal === reportCard.ordinal &&
        sameBoundaryProfile(indexCard.boundaryProfile, reportCard.boundaryProfile)
      );
    })
  );
}

function restrictFailedSummaryRequests(
  previousIndex: ReportCardIndex | undefined,
  currentReportHash: string,
  requests: readonly ReportCardIndexSummaryRequest[]
): ReportCardIndexSummaryRequest[] {
  const failure = previousIndex?.bootstrapFailure;
  if (!failure || failure.reportHash !== currentReportHash) {
    return [...requests];
  }
  const pendingKeys = new Set(
    failure.pendingCards.map((pendingCard) => `${pendingCard.cardId}\u001f${pendingCard.cardHash}`)
  );
  const selected = requests.filter((request) => pendingKeys.has(`${request.cardId}\u001f${request.cardHash}`));
  if (selected.length !== requests.length) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_CORRUPTED",
      "the pending bootstrap cards do not match the current report refresh plan"
    );
  }
  return selected;
}

export function buildReportCardIndexRefreshPlan(
  input: BuildReportCardIndexRefreshPlanInput
): ReportCardIndexRefreshPlan {
  const parsed = parseReportCards({
    content: input.reportContent,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: input.boundaryProfile
  });
  const cards = parsed.cards.map((card) => ({
    cardId: card.cardId,
    ordinal: card.ordinal,
    cardName: card.cardName,
    cardMarkdown: card.cardMarkdown,
    cardHash: card.cardHash,
    boundaryProfile: card.boundaryProfile
  }));
  const oldCardsById = new Map(
    input.previousIndex?.cards.map((card) => [card.cardId, card] as const) ?? []
  );
  const reusableCardsById = new Map<string, ReportCardIndexCard>();
  const summaryRequests: ReportCardIndexSummaryRequest[] = [];

  for (const card of cards) {
    const oldCard = oldCardsById.get(card.cardId);
    if (
      oldCard &&
      oldCard.cardHash === card.cardHash &&
      sameBoundaryProfile(oldCard.boundaryProfile, card.boundaryProfile)
    ) {
      reusableCardsById.set(card.cardId, toIndexCard(card, oldCard.summary));
      continue;
    }
    summaryRequests.push({
      cardId: card.cardId,
      cardName: card.cardName,
      cardMarkdown: card.cardMarkdown,
      cardHash: card.cardHash,
      previousSummary: oldCard?.summary
    });
  }

  return {
    reportHash: hashReportContent(input.reportContent),
    cards,
    reusableCardsById,
    summaryRequests
  };
}

export function completeReportCardIndexRefresh(
  input: CompleteReportCardIndexRefreshInput
): ReportCardIndex {
  assertSummaryMaxChars(input.summaryMaxChars);
  const responseByCardId = new Map<string, ReportCardIndexSummaryResponse>();
  for (const response of input.summaryResponses) {
    if (!isPlainRecord(response) || !isNonEmptyString(response.cardId) || !isNonEmptyString(response.summary)) {
      throw new ReportCardIndexError(
        "REPORT_CARD_INDEX_INVALID",
        "report-card summary responses must contain a card ID and summary"
      );
    }
    if (responseByCardId.has(response.cardId)) {
      throw new ReportCardIndexError(
        "REPORT_CARD_INDEX_INVALID",
        "report-card summary responses must not contain duplicate card IDs"
      );
    }
    assertSummary(response.summary, input.summaryMaxChars);
    responseByCardId.set(response.cardId, { cardId: response.cardId, summary: response.summary });
  }

  const requestedCardIds = new Set(input.plan.summaryRequests.map((request) => request.cardId));
  for (const responseCardId of responseByCardId.keys()) {
    if (!requestedCardIds.has(responseCardId)) {
      throw new ReportCardIndexError(
        "REPORT_CARD_INDEX_INVALID",
        "report-card summary response targets a card that was not requested"
      );
    }
  }

  const cards = input.plan.cards.map((card) => {
    const reusable = input.plan.reusableCardsById.get(card.cardId);
    if (reusable) {
      return clone(reusable);
    }
    const response = responseByCardId.get(card.cardId);
    if (!response) {
      throw new ReportCardIndexError(
        "REPORT_CARD_INDEX_INVALID",
        "each changed or new report card must be re-evaluated before updating the index"
      );
    }
    return toIndexCard(card, response.summary);
  });

  const index: ReportCardIndex = {
    version: REPORT_CARD_INDEX_VERSION,
    bookId: input.bookId,
    reportIdentity: input.reportIdentity,
    templateId: input.templateId,
    outputFileName: input.outputFileName,
    reportHash: input.plan.reportHash,
    updatedAt: input.updatedAt,
    cards
  };
  assertIndexStructure(index, input.summaryMaxChars);
  return index;
}

/**
 * Applies already re-evaluated per-card summaries after a successful report write.
 * Callers must supply every actually changed card, even when the new summary deliberately
 * equals its previous text. This keeps the summary's lifecycle bound to the new card hash.
 */
export function updateReportCardIndexAfterCardChanges(
  input: UpdateReportCardIndexAfterCardChangesInput
): ReportCardIndex {
  assertIndexStructure(input.index, input.summaryMaxChars);
  if (!isNonEmptyString(input.reportHash) || !isNonEmptyString(input.updatedAt)) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_INVALID",
      "an updated report-card index requires a report hash and update time"
    );
  }
  const changedByCardId = new Map<string, ReportCardIndexChangedCard>();
  for (const changedCard of input.changedCards) {
    if (
      !isPlainRecord(changedCard) ||
      !isNonEmptyString(changedCard.cardId) ||
      !isNonEmptyString(changedCard.expectedCardHash) ||
      !isNonEmptyString(changedCard.cardHash) ||
      changedCard.cardHash === changedCard.expectedCardHash ||
      changedByCardId.has(changedCard.cardId)
    ) {
      throw new ReportCardIndexError(
        "REPORT_CARD_INDEX_INVALID",
        "changed report cards must be unique and provide a new card hash"
      );
    }
    assertSummary(changedCard.summary, input.summaryMaxChars);
    changedByCardId.set(changedCard.cardId, changedCard);
  }

  const cards = input.index.cards.map((card) => {
    const changedCard = changedByCardId.get(card.cardId);
    if (!changedCard) {
      return clone(card);
    }
    if (card.cardHash !== changedCard.expectedCardHash) {
      throw new ReportCardIndexError(
        "REPORT_CARD_INDEX_STALE",
        `report-card ${card.cardId} no longer has the expected card hash`
      );
    }
    return {
      ...clone(card),
      cardHash: changedCard.cardHash,
      summary: changedCard.summary
    };
  });
  if (cards.length !== input.index.cards.length || changedByCardId.size !== input.changedCards.length) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_INVALID",
      "changed report-card IDs must exist in the current index"
    );
  }
  for (const changedCardId of changedByCardId.keys()) {
    if (!input.index.cards.some((card) => card.cardId === changedCardId)) {
      throw new ReportCardIndexError(
        "REPORT_CARD_INDEX_INVALID",
        "changed report-card IDs must exist in the current index"
      );
    }
  }

  const nextIndex: ReportCardIndex = {
    ...clone(input.index),
    reportHash: input.reportHash,
    updatedAt: input.updatedAt,
    cards,
    bootstrapFailure: undefined
  };
  assertIndexStructure(nextIndex, input.summaryMaxChars);
  return nextIndex;
}

export function assertReportCardIndexMatchesReport(input: {
  index: ReportCardIndex;
  reportContent: string;
  reportRelativePath: string;
  boundaryProfile: ReportCardBoundaryProfile;
  summaryMaxChars: number;
}): void {
  assertIndexStructure(input.index, input.summaryMaxChars);
  const plan = buildReportCardIndexRefreshPlan({
    reportContent: input.reportContent,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: input.boundaryProfile,
    previousIndex: input.index
  });
  if (!indexMatchesRefreshPlan(input.index, plan)) {
    throw new ReportCardIndexError(
      "REPORT_CARD_INDEX_STALE",
      "report-card index does not match the current report content"
    );
  }
}

export async function saveReportCardIndex(input: SaveReportCardIndexInput): Promise<void> {
  assertIndexStructure(input.index, input.summaryMaxChars);
  const indexPath = resolveProjectPath(input.projectRoot, input.indexRelativePath, "card index path");
  await saveIndexFileAtomically(indexPath, input.index);
}

export async function loadReportCardIndex(
  input: LoadReportCardIndexInput
): Promise<ReportCardIndexLoadResult> {
  const indexPath = resolveProjectPath(input.projectRoot, input.indexRelativePath, "card index path");
  const reportPath = resolveProjectPath(input.projectRoot, input.reportRelativePath, "report path");
  const index = await loadIndexFile(
    indexPath,
    input.summaryMaxChars ?? DEFAULT_STAGED_CARD_SUMMARY_MAX_CHARS
  );
  const reportContent = await readUtf8IfExists(reportPath);
  if (reportContent === undefined) {
    return { status: "report_missing", index };
  }
  const reportHash = hashReportContent(reportContent);
  if (!index) {
    return { status: "missing", reportHash };
  }
  if (index.bootstrapFailure) {
    return { status: "bootstrap_failed", index, reportHash };
  }
  if (index.reportHash !== reportHash) {
    return { status: "stale", index, reportHash };
  }
  return { status: "ready", index, reportHash };
}

export async function ensureReportCardIndex(
  input: EnsureReportCardIndexInput
): Promise<EnsureReportCardIndexResult> {
  assertSummaryMaxChars(input.summaryMaxChars);
  const indexPath = resolveProjectPath(input.projectRoot, input.indexRelativePath, "card index path");
  const reportPath = resolveProjectPath(input.projectRoot, input.reportRelativePath, "report path");
  let previousIndex: ReportCardIndex | undefined;
  let invalidPreviousIndex = false;
  try {
    previousIndex = await loadIndexFile(indexPath, input.summaryMaxChars);
  } catch (error) {
    if (
      error instanceof ReportCardIndexError &&
      (error.code === "REPORT_CARD_INDEX_CORRUPTED" || error.code === "REPORT_CARD_INDEX_INVALID")
    ) {
      invalidPreviousIndex = true;
    } else {
      throw error;
    }
  }
  const reportContent = await readUtf8IfExists(reportPath);

  if (reportContent === undefined) {
    const emptyIndex = createEmptyReportCardIndex({
      bookId: input.bookId,
      reportIdentity: input.reportIdentity,
      templateId: input.templateId,
      outputFileName: input.outputFileName,
      updatedAt: input.now()
    });
    await saveReportCardIndex({
      projectRoot: input.projectRoot,
      indexRelativePath: input.indexRelativePath,
      index: emptyIndex,
      summaryMaxChars: input.summaryMaxChars
    });
    return {
      status: "created_empty",
      changeKind: previousIndex || invalidPreviousIndex ? "updated" : "created",
      index: emptyIndex,
      summaryReevaluatedCardIds: []
    };
  }

  const reportHash = hashReportContent(reportContent);
  let plan: ReportCardIndexRefreshPlan | undefined;
  if (
    previousIndex &&
    !previousIndex.bootstrapFailure &&
    previousIndex.reportIdentity === input.reportIdentity &&
    previousIndex.reportHash === reportHash &&
    indexUsesBoundaryProfile(previousIndex, input.boundaryProfile)
  ) {
    plan = buildReportCardIndexRefreshPlan({
      reportContent,
      reportRelativePath: input.reportRelativePath,
      boundaryProfile: input.boundaryProfile,
      previousIndex
    });
    if (indexMatchesRefreshPlan(previousIndex, plan)) {
      return {
        status: "reused",
        changeKind: "none",
        index: previousIndex,
        summaryReevaluatedCardIds: []
      };
    }
  }

  plan ??= buildReportCardIndexRefreshPlan({
    reportContent,
    reportRelativePath: input.reportRelativePath,
    boundaryProfile: input.boundaryProfile,
    previousIndex
  });
  const summaryRequests = restrictFailedSummaryRequests(previousIndex, plan.reportHash, plan.summaryRequests);

  try {
    const summaryResponses = summaryRequests.length === 0
      ? []
      : await input.summarizeCards(summaryRequests);
    const nextIndex = completeReportCardIndexRefresh({
      plan,
      bookId: input.bookId,
      reportIdentity: input.reportIdentity,
      templateId: input.templateId,
      outputFileName: input.outputFileName,
      updatedAt: input.now(),
      summaryMaxChars: input.summaryMaxChars,
      summaryResponses
    });
    await saveReportCardIndex({
      projectRoot: input.projectRoot,
      indexRelativePath: input.indexRelativePath,
      index: nextIndex,
      summaryMaxChars: input.summaryMaxChars
    });
    return {
      status: "rebuilt",
      changeKind: previousIndex || invalidPreviousIndex ? "updated" : "created",
      index: nextIndex,
      summaryReevaluatedCardIds: summaryRequests.map((request) => request.cardId)
    };
  } catch (error) {
    if (input.rethrowSummaryError?.(error)) {
      throw error;
    }
    const failedIndex: ReportCardIndex = {
      version: REPORT_CARD_INDEX_VERSION,
      bookId: input.bookId,
      reportIdentity: input.reportIdentity,
      templateId: input.templateId,
      outputFileName: input.outputFileName,
      reportHash: plan.reportHash,
      updatedAt: input.now(),
      cards: previousIndex?.cards ? clone(previousIndex.cards) : [],
      bootstrapFailure: {
        code: REPORT_CARD_INDEX_BOOTSTRAP_FAILURE,
        message: error instanceof Error ? error.message : String(error),
        reportHash: plan.reportHash,
        pendingCards: summaryRequests.map((request) => ({
          cardId: request.cardId,
          cardHash: request.cardHash
        })),
        updatedAt: input.now()
      }
    };
    await saveReportCardIndex({
      projectRoot: input.projectRoot,
      indexRelativePath: input.indexRelativePath,
      index: failedIndex,
      summaryMaxChars: input.summaryMaxChars
    });
    return {
      status: "bootstrap_failed",
      changeKind: "failed",
      index: failedIndex,
      summaryReevaluatedCardIds: summaryRequests.map((request) => request.cardId)
    };
  }
}
