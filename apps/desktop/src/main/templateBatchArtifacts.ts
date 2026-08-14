import { createHash } from "node:crypto";

export const TEMPLATE_BATCH_COVERAGE_RELATIVE_DIRECTORY = "metadata/coverage/jobs";

function toProjectRelativePath(...segments: string[]): string {
  return segments.join("/");
}

function assertSafeArtifactSegment(value: string, label: string): string {
  if (
    !value ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    throw new Error(`unsafe ${label} path segment`);
  }
  return value;
}

function toSafeRelativeDirectory(value: string, label: string): string[] {
  const normalized = value.replace(/\\/gu, "/");
  if (!normalized || normalized.startsWith("/") || normalized.endsWith("/")) {
    throw new Error(`unsafe ${label} relative directory`);
  }
  return normalized.split("/").map((segment) => assertSafeArtifactSegment(segment, label));
}

function normalizeReportIdentityPath(value: string, label: string): string {
  const normalized = value.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//u.test(normalized) ||
    normalized.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`unsafe ${label} relative path`);
  }
  return normalized;
}

export function toTemplateBatchCoverageRelativePath(jobId: string, batchId: string): string {
  return toProjectRelativePath(
    ...TEMPLATE_BATCH_COVERAGE_RELATIVE_DIRECTORY.split("/"),
    jobId,
    batchId,
    "coverage-index.json"
  );
}

export function toTemplateBatchLogSegments(jobId: string, batchId: string): string[] {
  return ["runs", jobId, "logs", "batches", batchId];
}

export function toTemplateBatchTaskInfo(jobId: string, batchId: string): string {
  return `任务 ${jobId}，批次 ${batchId}`;
}

export function toStagedCardIntermediateRelativePath(
  jobId: string,
  windowId: string,
  templateId: string,
  intermediateDirectoryName = "intermediate"
): string {
  return toProjectRelativePath(
    "runs",
    assertSafeArtifactSegment(jobId, "jobId"),
    ...toSafeRelativeDirectory(intermediateDirectoryName, "intermediate"),
    assertSafeArtifactSegment(windowId, "windowId"),
    `${assertSafeArtifactSegment(templateId, "templateId")}.cards.json`
  );
}

export function toStagedCardStateRelativePath(
  jobId: string,
  windowId: string,
  templateId: string,
  intermediateDirectoryName = "intermediate"
): string {
  return toProjectRelativePath(
    "runs",
    assertSafeArtifactSegment(jobId, "jobId"),
    ...toSafeRelativeDirectory(intermediateDirectoryName, "intermediate"),
    assertSafeArtifactSegment(windowId, "windowId"),
    `${assertSafeArtifactSegment(templateId, "templateId")}.state.json`
  );
}

/**
 * Produces a report-owned, path-safe card-index identity. It deliberately does
 * not include a template id: multiple templates may contribute to one formal
 * report across different tasks and selections.
 */
export function toReportCardIndexIdentity(
  reportRelativePath: string,
  outputFileName: string
): string {
  return `report-${createHash("sha256")
    .update(
      JSON.stringify({
        outputFileName: normalizeReportIdentityPath(outputFileName, "report output"),
        reportRelativePath: normalizeReportIdentityPath(reportRelativePath, "report")
      })
    )
    .digest("hex")}`;
}

export function toReportCardIndexRelativePath(
  bookId: string,
  reportCardIndexIdentity: string,
  cardIndexRelativeDirectory = "metadata/card-index"
): string {
  return toProjectRelativePath(
    ...toSafeRelativeDirectory(cardIndexRelativeDirectory, "card index"),
    assertSafeArtifactSegment(bookId, "bookId"),
    `${assertSafeArtifactSegment(reportCardIndexIdentity, "reportCardIndexIdentity")}.index.json`
  );
}

export function toReportCardRetrievalManifestRelativePath(
  bookId: string,
  reportCardIndexIdentity: string,
  cacheRelativeDirectory = "metadata/card-retrieval"
): string {
  return toProjectRelativePath(
    ...toSafeRelativeDirectory(cacheRelativeDirectory, "card retrieval cache"),
    assertSafeArtifactSegment(bookId, "bookId"),
    `${assertSafeArtifactSegment(reportCardIndexIdentity, "reportCardIndexIdentity")}.manifest.json`
  );
}

export function toStagedCardRetrievalTraceRelativePath(
  jobId: string,
  windowId: string,
  templateId: string,
  candidateId: string,
  rematchRound = 0
): string {
  if (!Number.isSafeInteger(rematchRound) || rematchRound < 0) {
    throw new Error("unsafe retrieval rematch round");
  }
  const fileStem = rematchRound === 0
    ? assertSafeArtifactSegment(candidateId, "candidateId")
    : `${assertSafeArtifactSegment(candidateId, "candidateId")}.rematch-${String(rematchRound).padStart(3, "0")}`;
  return toProjectRelativePath(
    "runs",
    assertSafeArtifactSegment(jobId, "jobId"),
    "retrieval",
    assertSafeArtifactSegment(windowId, "windowId"),
    assertSafeArtifactSegment(templateId, "templateId"),
    `${fileStem}.json`
  );
}
