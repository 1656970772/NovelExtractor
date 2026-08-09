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
  | "SUMMARY_TOO_LONG"
  | "EMPTY_EVIDENCE"
  | "INVALID_EVIDENCE"
  | "INVALID_SUMMARY_MAX_CHARS";

export class StagedCardProtocolError extends Error {
  readonly code: StagedCardProtocolErrorCode;

  constructor(code: StagedCardProtocolErrorCode, message: string) {
    super(message);
    this.name = "StagedCardProtocolError";
    this.code = code;
  }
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

  const cardMarkdown = normalizeCardMarkdown(record.cardMarkdown, cardName);
  const evidence = normalizeEvidence(record.evidence);

  return {
    cardName,
    summary,
    cardMarkdown,
    evidence
  };
}

function normalizeCardMarkdown(value: unknown, cardName: string): string {
  if (typeof value !== "string") {
    throw new StagedCardProtocolError("INVALID_CANDIDATE", "Staged card Markdown must be a string.");
  }

  const cardMarkdown = value.replace(/\r\n?/gu, "\n").trim();
  if (!cardMarkdown) {
    throw new StagedCardProtocolError("INVALID_CANDIDATE", "Staged card Markdown must not be empty.");
  }

  const lines = cardMarkdown.split("\n");
  const cardHeadingIndexes: number[] = [];
  const cardHeadings: string[] = [];
  let firstContentIndex: number | undefined;
  let activeFence: "`" | "~" | undefined;

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    const fenceMatch = /^(?<marker>`{3,}|~{3,})/u.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch.groups?.marker?.[0] as "`" | "~" | undefined;
      if (marker && (activeFence === undefined || activeFence === marker)) {
        activeFence = activeFence === undefined ? marker : undefined;
      }
      continue;
    }
    if (activeFence !== undefined) {
      continue;
    }
    if (firstContentIndex === undefined && trimmed) {
      firstContentIndex = index;
    }
    const headingMatch = /^###(?!#)[ \t]+(.+?)\s*$/u.exec(line);
    if (headingMatch) {
      cardHeadingIndexes.push(index);
      cardHeadings.push(normalizeRequiredString(headingMatch[1], "card heading", "INVALID_CANDIDATE"));
    }
  }

  if (cardHeadings.length === 0) {
    throw new StagedCardProtocolError(
      "CARD_HEADING_REQUIRED",
      "Staged card Markdown must contain one level-three card heading."
    );
  }
  if (cardHeadings.length > 1) {
    throw new StagedCardProtocolError(
      "MULTIPLE_CARD_HEADINGS",
      "Staged card Markdown must contain exactly one level-three card heading."
    );
  }
  if (firstContentIndex !== cardHeadingIndexes[0]) {
    throw new StagedCardProtocolError(
      "CARD_HEADING_NOT_FIRST",
      "Staged card Markdown must start with its level-three card heading."
    );
  }
  if (cardHeadings[0] !== cardName) {
    throw new StagedCardProtocolError(
      "CARD_TITLE_MISMATCH",
      "Staged card Markdown heading must match cardName."
    );
  }

  return cardMarkdown;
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
