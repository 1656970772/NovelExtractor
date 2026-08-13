import { inspectMarkdownStructure } from "@novel-extractor/markdown";

export const STAGED_CARD_FILE_VERSION = 1 as const;
export const STAGED_CARD_FLOW_VERSION = "staged-card-v1" as const;

export type StagedCardProtocolErrorCode =
  | "INVALID_FILE"
  | "UNSUPPORTED_VERSION"
  | "UNSUPPORTED_FLOW_VERSION"
  | "INVALID_CANDIDATE"
  | "INVALID_CANDIDATE_ID"
  | "DUPLICATE_CANDIDATE_ID"
  | "INVALID_ORDINAL"
  | "CARD_HEADING_REQUIRED"
  | "CARD_HEADING_NOT_FIRST"
  | "MULTIPLE_CARD_HEADINGS"
  | "CARD_TITLE_MISMATCH"
  | "CARD_OUTSIDE_CONTENT"
  | "UNCLOSED_CODE_FENCE"
  | "SUMMARY_TOO_LONG"
  | "EMPTY_EVIDENCE"
  | "INVALID_EVIDENCE"
  | "INVALID_SUMMARY_MAX_CHARS";

export class StagedCardProtocolError extends Error {
  readonly code: StagedCardProtocolErrorCode;
  readonly structuralIssues: readonly StagedCardMarkdownStructureIssue[];

  constructor(
    code: StagedCardProtocolErrorCode,
    message: string,
    structuralIssues: readonly StagedCardMarkdownStructureIssue[] = []
  ) {
    super(message);
    this.name = "StagedCardProtocolError";
    this.code = code;
    this.structuralIssues = structuralIssues;
  }
}

export type StagedCardMarkdownStructureIssueCode = Extract<
  StagedCardProtocolErrorCode,
  | "CARD_HEADING_REQUIRED"
  | "CARD_HEADING_NOT_FIRST"
  | "MULTIPLE_CARD_HEADINGS"
  | "CARD_TITLE_MISMATCH"
  | "CARD_OUTSIDE_CONTENT"
  | "UNCLOSED_CODE_FENCE"
>;

export interface StagedCardMarkdownStructureIssue {
  code: StagedCardMarkdownStructureIssueCode;
  message: string;
}

export interface StagedCardMarkdownStructureInspection {
  valid: boolean;
  issues: StagedCardMarkdownStructureIssue[];
}

export interface StagedCardEvidence {
  chapterTitle: string;
  excerpt: string;
}

export interface StagedCardCandidateDraft {
  cardName: string;
  summary: string;
  cardMarkdown: string;
  evidence: StagedCardEvidence[];
}

export interface StagedCardCandidate extends StagedCardCandidateDraft {
  candidateId: string;
  ordinal: number;
}

export interface StagedCardFile {
  version: typeof STAGED_CARD_FILE_VERSION;
  flowVersion: typeof STAGED_CARD_FLOW_VERSION;
  jobId: string;
  bookId: string;
  windowId: string;
  windowHash: string;
  templateId: string;
  templateHash: string;
  rulesSemanticHash: string;
  outputFileName: string;
  createdAt: string;
  cards: StagedCardCandidate[];
}

export interface StagedCardFileDraft {
  jobId: string;
  bookId: string;
  windowId: string;
  windowHash: string;
  templateId: string;
  templateHash: string;
  rulesSemanticHash: string;
  outputFileName: string;
  createdAt: string;
  cards: StagedCardCandidateDraft[];
}

export interface StagedCardValidationOptions {
  summaryMaxChars: number;
}

export interface StagedCardBoundaryRepairResult {
  file: StagedCardFile;
  repairedCandidateIds: string[];
}

export function countUnicodeCodePoints(value: string): number {
  return Array.from(value).length;
}

export function createStagedCardCandidateId(ordinal: number): string {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw new StagedCardProtocolError(
      "INVALID_ORDINAL",
      "Candidate ordinal must be a non-negative safe integer."
    );
  }

  return `candidate-${String(ordinal + 1).padStart(4, "0")}`;
}

export function createStagedCardFile(
  value: unknown,
  options: StagedCardValidationOptions
): StagedCardFile {
  const summaryMaxChars = assertSummaryMaxChars(options);
  const draft = assertRecord(value, "INVALID_FILE", "Staged card file draft must be an object.");
  const cards = assertArray(draft.cards, "INVALID_FILE", "Staged card file cards must be an array.").map(
    (candidate, ordinal) => normalizeCandidateDraft(candidate, ordinal, summaryMaxChars)
  );

  return {
    version: STAGED_CARD_FILE_VERSION,
    flowVersion: STAGED_CARD_FLOW_VERSION,
    ...normalizeFileMetadata(draft),
    cards
  };
}

export function normalizeStagedCardFile(
  value: unknown,
  options: StagedCardValidationOptions
): StagedCardFile {
  const summaryMaxChars = assertSummaryMaxChars(options);
  const file = assertRecord(value, "INVALID_FILE", "Staged card file must be an object.");
  assertStagedCardFileVersion(file.version);
  if (file.flowVersion !== STAGED_CARD_FLOW_VERSION) {
    throw new StagedCardProtocolError(
      "UNSUPPORTED_FLOW_VERSION",
      `Unsupported staged card flow version: ${String(file.flowVersion)}.`
    );
  }

  const candidateValues = assertArray(
    file.cards,
    "INVALID_FILE",
    "Staged card file cards must be an array."
  );
  const cards = candidateValues.map((candidate, ordinal) =>
    normalizePersistedCandidate(candidate, ordinal, summaryMaxChars)
  );
  assertUniqueCandidateIds(cards);

  return {
    version: STAGED_CARD_FILE_VERSION,
    flowVersion: STAGED_CARD_FLOW_VERSION,
    ...normalizeFileMetadata(file),
    cards
  };
}

/**
 * Migrates the one legacy boundary defect that can be repaired without asking the
 * model to reinterpret card content: an accidentally appended report-level suffix.
 * Every candidate identity and all semantic fields remain untouched; the result is
 * accepted only after the complete persisted-file validator succeeds again.
 */
export function repairStagedCardFileReportSuffixes(
  value: unknown,
  options: StagedCardValidationOptions
): StagedCardBoundaryRepairResult | undefined {
  assertSummaryMaxChars(options);
  const file = assertRecord(value, "INVALID_FILE", "Staged card file must be an object.");
  const candidateValues = assertArray(
    file.cards,
    "INVALID_FILE",
    "Staged card file cards must be an array."
  );
  const repairedOrdinals = new Set<number>();
  const repairedCards = candidateValues.map((candidate, ordinal) => {
    const record = assertRecord(
      candidate,
      "INVALID_CANDIDATE",
      "Staged card candidate must be an object."
    );
    if (typeof record.cardMarkdown !== "string") {
      return record;
    }
    const normalizedMarkdown = record.cardMarkdown.replace(/\r\n?/gu, "\n").trim();
    const inspection = scanStagedCardMarkdown(normalizedMarkdown);
    const cardHeadingIndex = inspection.cardHeadingIndexes[0];
    const reportHeadingIndex = inspection.reportHeadingIndexes.find(
      (index) => cardHeadingIndex !== undefined && index > cardHeadingIndex
    );
    if (reportHeadingIndex === undefined) {
      return record;
    }
    repairedOrdinals.add(ordinal);
    return {
      ...record,
      cardMarkdown: inspection.lines.slice(0, reportHeadingIndex).join("\n").trim()
    };
  });

  if (repairedOrdinals.size === 0) {
    return undefined;
  }
  const normalized = normalizeStagedCardFile({ ...file, cards: repairedCards }, options);
  return {
    file: normalized,
    repairedCandidateIds: normalized.cards
      .filter((candidate) => repairedOrdinals.has(candidate.ordinal))
      .map((candidate) => candidate.candidateId)
  };
}

export function assertStagedCardFileVersion(
  version: unknown
): asserts version is typeof STAGED_CARD_FILE_VERSION {
  if (version !== STAGED_CARD_FILE_VERSION) {
    throw new StagedCardProtocolError(
      "UNSUPPORTED_VERSION",
      `Unsupported staged card file version: ${String(version)}.`
    );
  }
}

function normalizeFileMetadata(value: Record<string, unknown>): Omit<StagedCardFile, "version" | "flowVersion" | "cards"> {
  return {
    jobId: normalizeRequiredString(value.jobId, "job id", "INVALID_FILE"),
    bookId: normalizeRequiredString(value.bookId, "book id", "INVALID_FILE"),
    windowId: normalizeRequiredString(value.windowId, "window id", "INVALID_FILE"),
    windowHash: normalizeRequiredString(value.windowHash, "window hash", "INVALID_FILE"),
    templateId: normalizeRequiredString(value.templateId, "template id", "INVALID_FILE"),
    templateHash: normalizeRequiredString(value.templateHash, "template hash", "INVALID_FILE"),
    rulesSemanticHash: normalizeRequiredString(
      value.rulesSemanticHash,
      "rules semantic hash",
      "INVALID_FILE"
    ),
    outputFileName: normalizeRequiredString(value.outputFileName, "output file name", "INVALID_FILE"),
    createdAt: normalizeRequiredString(value.createdAt, "created at", "INVALID_FILE")
  };
}

function normalizeCandidateDraft(
  value: unknown,
  ordinal: number,
  summaryMaxChars: number
): StagedCardCandidate {
  const candidate = normalizeCandidateContent(value, summaryMaxChars);

  return {
    candidateId: createStagedCardCandidateId(ordinal),
    ordinal,
    ...candidate
  };
}

function normalizePersistedCandidate(
  value: unknown,
  expectedOrdinal: number,
  summaryMaxChars: number
): StagedCardCandidate {
  const record = assertRecord(value, "INVALID_CANDIDATE", "Staged card candidate must be an object.");
  const ordinal = record.ordinal;
  if (
    typeof ordinal !== "number" ||
    !Number.isSafeInteger(ordinal) ||
    ordinal < 0 ||
    ordinal !== expectedOrdinal
  ) {
    throw new StagedCardProtocolError(
      "INVALID_ORDINAL",
      "Staged card candidate ordinal must match its file order."
    );
  }

  return {
    candidateId: normalizeRequiredString(
      record.candidateId,
      "candidate id",
      "INVALID_CANDIDATE_ID"
    ),
    ordinal,
    ...normalizeCandidateContent(record, summaryMaxChars)
  };
}

function normalizeCandidateContent(
  value: unknown,
  summaryMaxChars: number
): StagedCardCandidateDraft {
  const record = assertRecord(value, "INVALID_CANDIDATE", "Staged card candidate must be an object.");
  const cardName = normalizeRequiredString(record.cardName, "card name", "INVALID_CANDIDATE");
  const summary = normalizeRequiredString(record.summary, "card summary", "INVALID_CANDIDATE");
  if (countUnicodeCodePoints(summary) > summaryMaxChars) {
    throw new StagedCardProtocolError(
      "SUMMARY_TOO_LONG",
      `Staged card summary must not exceed ${summaryMaxChars} Unicode code points.`
    );
  }

  const cardMarkdown = normalizeStagedCardMarkdown(record.cardMarkdown, cardName);
  const evidence = normalizeEvidence(record.evidence);

  return {
    cardName,
    summary,
    cardMarkdown,
    evidence
  };
}

/**
 * Normalizes and validates the complete Markdown payload for one staged card.
 *
 * Level-one and level-two headings close a level-three card in the formal report
 * parser, so accepting either heading here would let report-level content escape
 * the staged card and fail only at the later write step. Keep this check reusable
 * for both fresh model output and persisted intermediate artifacts.
 */
export function normalizeStagedCardMarkdown(value: unknown, cardName: string): string {
  if (typeof value !== "string") {
    throw new StagedCardProtocolError("INVALID_CANDIDATE", "Staged card Markdown must be a string.");
  }

  const cardMarkdown = value.replace(/\r\n?/gu, "\n").trim();
  if (!cardMarkdown) {
    throw new StagedCardProtocolError("INVALID_CANDIDATE", "Staged card Markdown must not be empty.");
  }

  const structure = inspectStagedCardMarkdownStructure(cardMarkdown, cardName);
  if (!structure.valid) {
    const firstIssue = structure.issues[0]!;
    throw new StagedCardProtocolError(
      firstIssue.code,
      structure.issues.map((issue) => `${issue.code}: ${issue.message}`).join("\n"),
      structure.issues
    );
  }

  return cardMarkdown;
}

export function inspectStagedCardMarkdownStructure(
  cardMarkdown: string,
  cardName: string
): StagedCardMarkdownStructureInspection {
  const inspection = scanStagedCardMarkdown(cardMarkdown);
  const {
    cardHeadingIndexes,
    cardHeadings,
    firstContentIndex,
    markdownIssues,
    reportHeadingIndexes
  } = inspection;
  const issues: StagedCardMarkdownStructureIssue[] = markdownIssues.map((issue) => ({
    code: "UNCLOSED_CODE_FENCE",
    message: issue.message
  }));

  if (cardHeadings.length === 0) {
    issues.push({
      code: "CARD_HEADING_REQUIRED",
      message: "Staged card Markdown must contain one level-three card heading."
    });
  } else if (cardHeadings.length > 1) {
    issues.push({
      code: "MULTIPLE_CARD_HEADINGS",
      message: "Staged card Markdown must contain exactly one level-three card heading."
    });
  } else {
    if (firstContentIndex !== cardHeadingIndexes[0]) {
      issues.push({
        code: "CARD_HEADING_NOT_FIRST",
        message: "Staged card Markdown must start with its level-three card heading."
      });
    }
    if (cardHeadings[0] !== cardName) {
      issues.push({
        code: "CARD_TITLE_MISMATCH",
        message: "Staged card Markdown heading must match cardName."
      });
    }
    if (reportHeadingIndexes.some((index) => index > cardHeadingIndexes[0]!)) {
      issues.push({
        code: "CARD_OUTSIDE_CONTENT",
        message: "Staged card Markdown must not contain level-one or level-two report content outside its card."
      });
    }
  }

  return { valid: issues.length === 0, issues };
}

interface StagedCardMarkdownInspection {
  lines: string[];
  cardHeadingIndexes: number[];
  cardHeadings: string[];
  reportHeadingIndexes: number[];
  firstContentIndex: number | undefined;
  markdownIssues: ReturnType<typeof inspectMarkdownStructure>["issues"];
}

function scanStagedCardMarkdown(cardMarkdown: string): StagedCardMarkdownInspection {
  const markdown = inspectMarkdownStructure(cardMarkdown);
  const cardHeadingIndexes: number[] = [];
  const cardHeadings: string[] = [];
  const reportHeadingIndexes: number[] = [];
  let firstContentIndex: number | undefined;

  for (const line of markdown.lines) {
    if (firstContentIndex === undefined && line.trimmed) {
      firstContentIndex = line.index;
    }
    if (line.insideFence) continue;
    const headingMatch = /^(#{1,6})[ \t]+(.+?)\s*#*\s*$/u.exec(line.text);
    if (headingMatch?.[1].length === 3) {
      cardHeadingIndexes.push(line.index);
      cardHeadings.push(normalizeRequiredString(headingMatch[2], "card heading", "INVALID_CANDIDATE"));
    } else if (headingMatch && headingMatch[1].length < 3) {
      reportHeadingIndexes.push(line.index);
    }
  }

  return {
    lines: markdown.lines.map((line) => line.text),
    cardHeadingIndexes,
    cardHeadings,
    reportHeadingIndexes,
    firstContentIndex,
    markdownIssues: markdown.issues
  };
}

function normalizeEvidence(value: unknown): StagedCardEvidence[] {
  const evidenceValues = assertArray(
    value,
    "EMPTY_EVIDENCE",
    "Staged card evidence must contain at least one item."
  );
  if (evidenceValues.length === 0) {
    throw new StagedCardProtocolError(
      "EMPTY_EVIDENCE",
      "Staged card evidence must contain at least one item."
    );
  }

  return evidenceValues.map((evidence) => {
    const record = assertRecord(
      evidence,
      "INVALID_EVIDENCE",
      "Staged card evidence item must be an object."
    );
    return {
      chapterTitle: normalizeRequiredString(
        record.chapterTitle,
        "evidence chapter title",
        "INVALID_EVIDENCE"
      ),
      excerpt: normalizeRequiredString(record.excerpt, "evidence excerpt", "INVALID_EVIDENCE")
    };
  });
}

function assertUniqueCandidateIds(cards: readonly StagedCardCandidate[]): void {
  const candidateIds = new Set<string>();
  for (const card of cards) {
    if (candidateIds.has(card.candidateId)) {
      throw new StagedCardProtocolError(
        "DUPLICATE_CANDIDATE_ID",
        `Staged card candidate id must be unique: ${card.candidateId}.`
      );
    }
    candidateIds.add(card.candidateId);
  }
}

function assertSummaryMaxChars(options: StagedCardValidationOptions): number {
  const summaryMaxChars = options?.summaryMaxChars;
  if (!Number.isSafeInteger(summaryMaxChars) || summaryMaxChars < 1) {
    throw new StagedCardProtocolError(
      "INVALID_SUMMARY_MAX_CHARS",
      "Staged card summary max chars must be a positive safe integer."
    );
  }
  return summaryMaxChars;
}

function assertRecord(
  value: unknown,
  code: StagedCardProtocolErrorCode,
  message: string
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new StagedCardProtocolError(code, message);
  }
  return value as Record<string, unknown>;
}

function assertArray(
  value: unknown,
  code: StagedCardProtocolErrorCode,
  message: string
): unknown[] {
  if (!Array.isArray(value)) {
    throw new StagedCardProtocolError(code, message);
  }
  return value;
}

function normalizeRequiredString(
  value: unknown,
  label: string,
  code: StagedCardProtocolErrorCode
): string {
  if (typeof value !== "string") {
    throw new StagedCardProtocolError(code, `Staged card ${label} must be a non-empty string.`);
  }

  const normalized = value.normalize("NFC").trim();
  if (!normalized) {
    throw new StagedCardProtocolError(code, `Staged card ${label} must be a non-empty string.`);
  }
  return normalized;
}
