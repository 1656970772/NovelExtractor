import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import path from "node:path";
import {
  STAGED_CARD_FLOW_VERSION,
  getDefaultConfig,
  isStagedPromptContractVersion,
  type ExtractionFlowVersion,
  type StagedPromptContractVersion
} from "@novel-extractor/config";
import type { Book, ReportAsset } from "@novel-extractor/domain";
import type { JobStatus } from "@novel-extractor/domain/job";
import type { TokenUsage } from "@novel-extractor/jobs";
import type { BookUploadResultDto, CreateJobDto } from "../shared/ipcTypes";

export const PROJECT_RUNTIME_SCHEMA_VERSION = 1;

export interface ProjectRuntimeBookRecord {
  book: Book;
  upload: BookUploadResultDto;
}

export interface ProjectRuntimeJobProgressRecord {
  completedWindowCount: number;
  totalWindowCount: number;
  skippedWindowCount?: number;
  executedWindowCount?: number;
}

export interface ProjectRuntimeJobTimingRecord {
  startedAt?: string;
  completedAt?: string;
  accumulatedElapsedMs?: number;
  tokenPlanWaitStartedAt?: string;
  tokenPlanWaitElapsedMs?: number;
  tokenPlanWaitFrozenElapsedMs?: number;
  initialWindowEstimateMs?: number;
  effectiveTotalWindowCount?: number;
  executedWindowElapsedMs?: number;
  estimateBaselineExecutedWindowCount?: number;
  estimateBaselineExecutedWindowElapsedMs?: number;
  estimatedTotalMs?: number;
  estimatedRemainingMs?: number;
  estimateFrozenAt?: string;
}

export interface ProjectRuntimeJobRecord {
  id: string;
  bookId: string;
  flowVersion: ExtractionFlowVersion;
  promptContractVersion: StagedPromptContractVersion;
  status: JobStatus;
  progressText: string;
  progress?: ProjectRuntimeJobProgressRecord;
  timing?: ProjectRuntimeJobTimingRecord;
  usage?: TokenUsage;
  tokenText?: string;
  failureReason?: string;
  failureCode?: string;
  logFilePath?: string;
  input: CreateJobDto;
  createdAt: string;
  updatedAt: string;
}

type PersistedProjectRuntimeJobRecord = Omit<
  ProjectRuntimeJobRecord,
  "flowVersion" | "promptContractVersion"
> & {
  flowVersion?: ExtractionFlowVersion | "legacy-direct-v1";
  promptContractVersion?: StagedPromptContractVersion;
};

export interface ProjectRuntimeState {
  schemaVersion: 1;
  books: ProjectRuntimeBookRecord[];
  jobs: ProjectRuntimeJobRecord[];
  reports: ReportAsset[];
  reportPathById: Record<string, string>;
}

export interface SaveProjectRuntimeReportInput {
  report: ReportAsset;
  path: string;
}

export interface ProjectRuntimeStore {
  load(): Promise<ProjectRuntimeState>;
  readSnapshot(): Promise<ProjectRuntimeState>;
  saveUploadedBook(input: {
    book: Book;
    upload: BookUploadResultDto;
  }): Promise<void>;
  deleteBook(bookId: string): Promise<void>;
  saveJob(job: ProjectRuntimeJobRecord): Promise<void>;
  deleteJob(jobId: string): Promise<void>;
  saveReport(input: SaveProjectRuntimeReportInput): Promise<void>;
  deleteReportsForBook(bookId: string): Promise<number>;
}

export interface FileProjectRuntimeStoreOptions {
  projectRoot: string;
  filePath?: string;
}

function createEmptyState(): ProjectRuntimeState {
  return {
    schemaVersion: PROJECT_RUNTIME_SCHEMA_VERSION,
    books: [],
    jobs: [],
    reports: [],
    reportPathById: {}
  };
}

function cloneBook(book: Book): Book {
  return { ...book };
}

function cloneUpload(upload: BookUploadResultDto): BookUploadResultDto {
  return { ...upload };
}

function cloneJob(job: ProjectRuntimeJobRecord): ProjectRuntimeJobRecord {
  return {
    ...job,
    progress: job.progress ? { ...job.progress } : undefined,
    timing: job.timing ? { ...job.timing } : undefined,
    usage: job.usage ? { ...job.usage } : undefined,
    input: {
      ...job.input,
      templateIds: [...job.input.templateIds]
    }
  };
}

function cloneReport(report: ReportAsset): ReportAsset {
  return { ...report };
}

function cloneState(state: ProjectRuntimeState): ProjectRuntimeState {
  return {
    schemaVersion: PROJECT_RUNTIME_SCHEMA_VERSION,
    books: state.books.map((record) => ({
      book: cloneBook(record.book),
      upload: cloneUpload(record.upload)
    })),
    jobs: state.jobs.map(cloneJob),
    reports: state.reports.map(cloneReport),
    reportPathById: { ...state.reportPathById }
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBook(value: unknown): value is Book {
  return (
    isPlainRecord(value) &&
    typeof value.id === "string" &&
    typeof value.projectId === "string" &&
    typeof value.displayName === "string" &&
    typeof value.sourceAssetId === "string" &&
    typeof value.sourceTextPath === "string" &&
    typeof value.chapterCount === "number" &&
    typeof value.createdAt === "string"
  );
}

function isUpload(value: unknown): value is BookUploadResultDto {
  return (
    isPlainRecord(value) &&
    typeof value.bookId === "string" &&
    typeof value.displayName === "string" &&
    typeof value.sourceAssetId === "string" &&
    typeof value.sourceTextPath === "string" &&
    typeof value.fileName === "string" &&
    typeof value.byteSize === "number" &&
    typeof value.encoding === "string" &&
    typeof value.chapterCount === "number"
  );
}

function isJobStatus(value: unknown): value is JobStatus {
  return (
    value === "created" ||
    value === "running" ||
    value === "pause_requested" ||
    value === "paused" ||
    value === "failed" ||
    value === "completed" ||
    value === "deleted"
  );
}

function isCreateJobDto(value: unknown): value is CreateJobDto {
  return (
    isPlainRecord(value) &&
    typeof value.bookId === "string" &&
    Array.isArray(value.templateIds) &&
    value.templateIds.every((templateId) => typeof templateId === "string") &&
    typeof value.providerConfigId === "string" &&
    typeof value.modelId === "string" &&
    typeof value.singleRunChapterCount === "number" &&
    typeof value.extractionChapterCount === "number" &&
    typeof value.overlapChapterCount === "number" &&
    (value.templateBatchSize === undefined || typeof value.templateBatchSize === "number") &&
    typeof value.skipAlreadyExtracted === "boolean"
  );
}

function isJobProgress(value: unknown): value is ProjectRuntimeJobProgressRecord {
  return (
    isPlainRecord(value) &&
    typeof value.completedWindowCount === "number" &&
    typeof value.totalWindowCount === "number" &&
    (value.skippedWindowCount === undefined || typeof value.skippedWindowCount === "number") &&
    (value.executedWindowCount === undefined || typeof value.executedWindowCount === "number")
  );
}

function isJobTiming(value: unknown): value is ProjectRuntimeJobTimingRecord {
  return (
    isPlainRecord(value) &&
    (value.startedAt === undefined || typeof value.startedAt === "string") &&
    (value.completedAt === undefined || typeof value.completedAt === "string") &&
    (value.accumulatedElapsedMs === undefined || typeof value.accumulatedElapsedMs === "number") &&
    (value.tokenPlanWaitStartedAt === undefined || typeof value.tokenPlanWaitStartedAt === "string") &&
    (value.tokenPlanWaitElapsedMs === undefined || typeof value.tokenPlanWaitElapsedMs === "number") &&
    (value.tokenPlanWaitFrozenElapsedMs === undefined ||
      typeof value.tokenPlanWaitFrozenElapsedMs === "number") &&
    (value.initialWindowEstimateMs === undefined || typeof value.initialWindowEstimateMs === "number") &&
    (value.effectiveTotalWindowCount === undefined || typeof value.effectiveTotalWindowCount === "number") &&
    (value.executedWindowElapsedMs === undefined || typeof value.executedWindowElapsedMs === "number") &&
    (value.estimateBaselineExecutedWindowCount === undefined ||
      typeof value.estimateBaselineExecutedWindowCount === "number") &&
    (value.estimateBaselineExecutedWindowElapsedMs === undefined ||
      typeof value.estimateBaselineExecutedWindowElapsedMs === "number") &&
    (value.estimatedTotalMs === undefined || typeof value.estimatedTotalMs === "number") &&
    (value.estimatedRemainingMs === undefined || typeof value.estimatedRemainingMs === "number") &&
    (value.estimateFrozenAt === undefined || typeof value.estimateFrozenAt === "string")
  );
}

function isTokenUsage(value: unknown): value is TokenUsage {
  return (
    isPlainRecord(value) &&
    typeof value.inputTokens === "number" &&
    typeof value.outputTokens === "number" &&
    typeof value.totalTokens === "number" &&
    (value.cacheHitTokens === undefined || typeof value.cacheHitTokens === "number") &&
    (value.cacheMissTokens === undefined || typeof value.cacheMissTokens === "number")
  );
}

function isPersistedExtractionFlowVersion(
  value: unknown
): value is PersistedProjectRuntimeJobRecord["flowVersion"] {
  return value === "legacy-direct-v1" || value === "staged-card-v1";
}

function isJob(value: unknown): value is PersistedProjectRuntimeJobRecord {
  return (
    isPlainRecord(value) &&
    typeof value.id === "string" &&
    typeof value.bookId === "string" &&
    (value.flowVersion === undefined || isPersistedExtractionFlowVersion(value.flowVersion)) &&
    (value.promptContractVersion === undefined || isStagedPromptContractVersion(value.promptContractVersion)) &&
    isJobStatus(value.status) &&
    typeof value.progressText === "string" &&
    (value.progress === undefined || isJobProgress(value.progress)) &&
    (value.timing === undefined || isJobTiming(value.timing)) &&
    (value.usage === undefined || isTokenUsage(value.usage)) &&
    (value.failureCode === undefined || typeof value.failureCode === "string") &&
    isCreateJobDto(value.input) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

function isReport(value: unknown): value is ReportAsset {
  return (
    isPlainRecord(value) &&
    typeof value.id === "string" &&
    typeof value.bookId === "string" &&
    typeof value.fileName === "string" &&
    typeof value.displayName === "string" &&
    typeof value.relativePath === "string" &&
    typeof value.byteSize === "number" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

function migrateLegacyTokenUsage(job: PersistedProjectRuntimeJobRecord): TokenUsage | undefined {
  if (job.usage) {
    return { ...job.usage };
  }

  const totalTokensText = /^Token\s+(\d+)/u.exec(job.tokenText ?? "")?.[1];
  if (totalTokensText === undefined) {
    return undefined;
  }

  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: Number(totalTokensText),
    cacheHitTokens: 0,
    cacheMissTokens: 0
  };
}

function normalizeInterruptedJob(
  job: PersistedProjectRuntimeJobRecord,
  recoverInterruptedJobs = true
): ProjectRuntimeJobRecord {
  const input = normalizeJobInput(job.input);
  const flowVersion = STAGED_CARD_FLOW_VERSION;
  const promptContractVersion =
    job.promptContractVersion ?? ("staged-prompt-v1" satisfies StagedPromptContractVersion);
  const baseJob: ProjectRuntimeJobRecord = {
    ...job,
    flowVersion,
    promptContractVersion,
    input,
    usage: migrateLegacyTokenUsage(job)
  };

  if (
    !recoverInterruptedJobs ||
    (baseJob.status !== "running" &&
      baseJob.status !== "pause_requested" &&
      !(baseJob.status === "paused" && baseJob.timing?.startedAt && !baseJob.timing.completedAt))
  ) {
    return baseJob;
  }

  return {
    ...baseJob,
    status: "paused",
    failureReason: undefined,
    timing: baseJob.timing?.startedAt
      ? {
          ...baseJob.timing,
          completedAt: baseJob.timing.completedAt ?? baseJob.updatedAt
        }
      : baseJob.timing
  };
}

function normalizeJobInput(input: CreateJobDto): CreateJobDto {
  const modelSelectionMode =
    input.modelSelectionMode === "auto" || input.modelSelectionMode === "explicit"
      ? input.modelSelectionMode
      : "explicit";
  // Persisted jobs created before this field existed remain opt-out; the configurable
  // opt-in default applies only at new-job validation time.
  const autoRetryOnFailure =
    typeof input.autoRetryOnFailure === "boolean" ? input.autoRetryOnFailure : false;
  const defaultTemplateBatchSize =
    getDefaultConfig().extractionRuleDefaults.templateBatching.maxTemplatesPerCall;
  const templateBatchSize =
    Number.isSafeInteger(input.templateBatchSize) && input.templateBatchSize > 0
      ? input.templateBatchSize
      : defaultTemplateBatchSize;

  if (
    modelSelectionMode === input.modelSelectionMode &&
    autoRetryOnFailure === input.autoRetryOnFailure &&
    templateBatchSize === input.templateBatchSize
  ) {
    return input;
  }

  return {
    ...input,
    modelSelectionMode,
    autoRetryOnFailure,
    templateBatchSize
  };
}

function normalizeState(
  value: unknown,
  recoverInterruptedJobs = true
): { changed: boolean; state: ProjectRuntimeState } {
  if (!isPlainRecord(value)) {
    return { changed: false, state: createEmptyState() };
  }

  const books = Array.isArray(value.books)
    ? value.books.filter(
        (record): record is ProjectRuntimeBookRecord =>
          isPlainRecord(record) && isBook(record.book) && isUpload(record.upload)
      )
    : [];
  const sourceJobs = Array.isArray(value.jobs) ? value.jobs.filter(isJob) : [];
  const jobs = sourceJobs.map((job) => normalizeInterruptedJob(job, recoverInterruptedJobs));
  const reports = Array.isArray(value.reports) ? value.reports.filter(isReport) : [];
  const reportPathById = isPlainRecord(value.reportPathById)
    ? Object.fromEntries(
        Object.entries(value.reportPathById).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string"
        )
      )
    : {};

  return {
    changed:
      value.schemaVersion !== PROJECT_RUNTIME_SCHEMA_VERSION ||
      jobs.some((job, index) => {
        const sourceJob = sourceJobs[index];
        return (
          job.status !== sourceJob?.status ||
          job.timing?.completedAt !== sourceJob?.timing?.completedAt ||
          (job.usage !== undefined && sourceJob?.usage === undefined) ||
          job.input.modelSelectionMode !== sourceJob.input.modelSelectionMode ||
          job.input.autoRetryOnFailure !== sourceJob.input.autoRetryOnFailure ||
          job.input.templateBatchSize !== sourceJob.input.templateBatchSize ||
          job.flowVersion !== sourceJob.flowVersion ||
          job.promptContractVersion !== sourceJob.promptContractVersion
        );
      }) ||
      Object.prototype.hasOwnProperty.call(value, "chaptersByBookId"),
    state: {
      schemaVersion: PROJECT_RUNTIME_SCHEMA_VERSION,
      books: books.map((record) => ({
        book: cloneBook(record.book),
        upload: cloneUpload(record.upload)
      })),
      jobs,
      reports: reports.map(cloneReport),
      reportPathById
    }
  };
}

function reportLogicalKey(bookId: string, fileName: string): string {
  const normalizedFileName = fileName.normalize("NFC");
  const comparableFileName = process.platform === "win32"
    ? normalizedFileName.toLowerCase()
    : normalizedFileName;
  return `${bookId.normalize("NFC")}\0${comparableFileName}`;
}

function createRecoveredReportId(
  projectId: string,
  bookId: string,
  fileName: string,
  reportsById: ReadonlyMap<string, ReportAsset>
): string {
  const digest = createHash("sha256")
    .update(`${projectId.normalize("NFC")}\0${reportLogicalKey(bookId, fileName)}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  const baseId = `report-recovered-${digest}`;
  let candidateId = baseId;
  let suffix = 2;
  while (reportsById.has(candidateId)) {
    candidateId = `${baseId}-${suffix}`;
    suffix += 1;
  }
  return candidateId;
}

async function reconcilePhysicalReports(
  projectRoot: string,
  state: ProjectRuntimeState
): Promise<boolean> {
  const reportsById = new Map(state.reports.map((report) => [report.id, report]));
  const reportsByLogicalKey = new Map(
    state.reports.map((report) => [reportLogicalKey(report.bookId, report.fileName), report])
  );
  let changed = false;

  for (const { book } of state.books) {
    const reportsDirectory = path.join(projectRoot, "assets", "books", book.id, "reports");
    let entries: Dirent<string>[];
    try {
      entries = await fs.readdir(reportsDirectory, { withFileTypes: true, encoding: "utf8" });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== ".md") {
        continue;
      }

      const logicalKey = reportLogicalKey(book.id, entry.name);
      const reportPath = path.join(reportsDirectory, entry.name);
      const existingReport = reportsByLogicalKey.get(logicalKey);
      if (existingReport) {
        if (state.reportPathById[existingReport.id] !== reportPath) {
          state.reportPathById[existingReport.id] = reportPath;
          changed = true;
        }
        continue;
      }

      let stat;
      try {
        stat = await fs.stat(reportPath);
      } catch {
        continue;
      }
      const createdAt = (stat.birthtimeMs > 0 ? stat.birthtime : stat.ctime).toISOString();
      const report: ReportAsset = {
        id: createRecoveredReportId(book.projectId, book.id, entry.name, reportsById),
        bookId: book.id,
        fileName: entry.name,
        displayName: path.basename(entry.name, path.extname(entry.name)),
        reportKind: "template-output",
        relativePath: path
          .relative(projectRoot, reportPath)
          .split(path.sep)
          .join("/"),
        byteSize: stat.size,
        createdAt,
        updatedAt: stat.mtime.toISOString()
      };
      state.reports.push(report);
      state.reportPathById[report.id] = reportPath;
      reportsById.set(report.id, report);
      reportsByLogicalKey.set(logicalKey, report);
      changed = true;
    }
  }

  return changed;
}

export function createFileProjectRuntimeStore(
  options: FileProjectRuntimeStoreOptions
): ProjectRuntimeStore {
  const filePath = options.filePath ?? path.join(options.projectRoot, "state", "project-runtime.json");
  let statePromise: Promise<ProjectRuntimeState> | null = null;
  let mutationTail = Promise.resolve();

  async function saveState(state: ProjectRuntimeState): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, `${JSON.stringify(cloneState(state), null, 2)}\n`, "utf8");
  }

  async function loadState(): Promise<ProjectRuntimeState> {
    if (statePromise) {
      return statePromise;
    }

    statePromise = (async () => {
      let raw = "";
      try {
        raw = await fs.readFile(filePath, "utf8");
      } catch {
        return createEmptyState();
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return createEmptyState();
      }

      const normalized = normalizeState(parsed);
      const recoveredPhysicalReports = await reconcilePhysicalReports(
        options.projectRoot,
        normalized.state
      );
      if (normalized.changed || recoveredPhysicalReports) {
        try {
          await saveState(normalized.state);
        } catch {
          // The in-memory recovery is still useful even if the best-effort rewrite fails.
        }
      }
      return normalized.state;
    })();

    return statePromise;
  }

  async function mutate(mutator: (state: ProjectRuntimeState) => void): Promise<void> {
    const pending = mutationTail.then(async () => {
      const state = await loadState();
      mutator(state);
      await saveState(state);
    });
    mutationTail = pending.catch(() => undefined);
    await pending;
  }

  return {
    async load() {
      return cloneState(await loadState());
    },

    async readSnapshot() {
      await mutationTail;
      if (statePromise) {
        return cloneState(await statePromise);
      }

      let raw: string;
      try {
        raw = await fs.readFile(filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return createEmptyState();
        }
        throw error;
      }

      // Readers must not recover interrupted jobs or save/reconcile files. Keep
      // this uncached so a later runtime load still performs its normal recovery.
      return cloneState(normalizeState(JSON.parse(raw), false).state);
    },

    async saveUploadedBook(input) {
      await mutate((state) => {
        state.books = [
          ...state.books.filter((record) => record.book.id !== input.book.id),
          {
            book: cloneBook(input.book),
            upload: cloneUpload(input.upload)
          }
        ];
      });
    },

    async deleteBook(bookId) {
      await mutate((state) => {
        const deletedReportIds = new Set(
          state.reports
            .filter((report) => report.bookId === bookId)
            .map((report) => report.id)
        );
        state.books = state.books.filter((record) => record.book.id !== bookId);
        state.jobs = state.jobs.filter((job) => job.bookId !== bookId);
        state.reports = state.reports.filter((report) => report.bookId !== bookId);
        for (const reportId of deletedReportIds) {
          delete state.reportPathById[reportId];
        }
      });
    },

    async saveJob(job) {
      await mutate((state) => {
        const nextJob = cloneJob(job);
        state.jobs = [
          ...state.jobs.filter((currentJob) => currentJob.id !== nextJob.id),
          nextJob
        ];
      });
    },

    async deleteJob(jobId) {
      await mutate((state) => {
        state.jobs = state.jobs.filter((job) => job.id !== jobId);
      });
    },

    async saveReport(input) {
      await mutate((state) => {
        const nextReport = cloneReport(input.report);
        state.reports = [
          ...state.reports.filter((report) => report.id !== nextReport.id),
          nextReport
        ];
        state.reportPathById[nextReport.id] = input.path;
      });
    },

    async deleteReportsForBook(bookId) {
      let deletedCount = 0;
      await mutate((state) => {
        const deletedReportIds = new Set(
          state.reports
            .filter((report) => report.bookId === bookId)
            .map((report) => report.id)
        );
        deletedCount = deletedReportIds.size;
        state.reports = state.reports.filter((report) => !deletedReportIds.has(report.id));
        for (const reportId of deletedReportIds) {
          delete state.reportPathById[reportId];
        }
      });
      return deletedCount;
    }
  };
}
