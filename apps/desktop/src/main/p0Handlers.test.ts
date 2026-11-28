// @vitest-environment node
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getDefaultConfig
} from "@novel-extractor/config";
import type { ApiKeyRef, Book, Project, ProviderConfig, ReportAsset } from "@novel-extractor/domain";
import type { JobRuntimeState } from "@novel-extractor/jobs";
import type { CreateJobDto, JobDto } from "../shared/ipcTypes";
import { createMemoryCredentialStore, type MemoryCredentialStore } from "./credentials";
import { createIpcContract, createNotImplementedIpcHandlers } from "./ipc";
import * as p0HandlersModule from "./p0Handlers";
import { createP0IpcHandlers } from "./p0Handlers";
import { loadReportCoverageIndex } from "./reportCoverageIndex";
import type {
  ProjectRuntimeJobRecord,
  ProjectRuntimeState,
  ProjectRuntimeStore
} from "./projectRuntimeStore";
import { parseRunLogMetrics } from "./runLogMetrics";

function findWorkspaceRoot(): string {
  const cwd = process.cwd();
  if (existsSync(path.join(cwd, "e2e", "fixtures"))) {
    return cwd;
  }
  return path.resolve(cwd, "../..");
}

const workspaceRoot = findWorkspaceRoot();
const utf8FixturePath = path.join(workspaceRoot, "e2e", "fixtures", "utf8-novel.txt");
const gbkFixturePath = path.join(workspaceRoot, "e2e", "fixtures", "gbk-novel.txt");
const fixedNow = "2026-06-27T00:00:00.000Z";

function requireJobDto(job: JobDto | void): JobDto {
  expect(job).toBeDefined();
  return job as JobDto;
}

interface RecordedChatCompletionRequest {
  authorization?: string;
  body: unknown;
  method?: string;
  url?: string;
}

interface MockOpenAiServer {
  baseUrl: string;
  requests: RecordedChatCompletionRequest[];
  close(): Promise<void>;
}

interface MockOpenAiServerOptions {
  expectedApiKey?: string;
  expectedModel?: string;
  responseContent?: string;
  respond?: (input: {
    body: Record<string, unknown>;
    requestIndex: number;
  }) =>
    | {
        body?: unknown;
        responseContent?: string;
        status?: number;
        totalTokens?: number;
        usage?: unknown;
      }
    | Promise<{
        body?: unknown;
        responseContent?: string;
        status?: number;
        totalTokens?: number;
        usage?: unknown;
      }>;
  totalTokens?: number;
}

function createProviderConfig(input: {
  apiKeyRef: ApiKeyRef;
  baseUrl: string;
  id?: string;
  modelId?: string;
}): ProviderConfig {
  const modelId = input.modelId ?? "mock-model";
  return {
    id: input.id ?? "provider-1",
    presetId: "custom-openai-compatible",
    displayName: "Mock Provider",
    kind: "openai-compatible",
    baseUrl: input.baseUrl,
    apiKeyRef: input.apiKeyRef,
    models: [
      {
        id: modelId,
        displayName: modelId,
        enabled: true,
        isDefault: true
      }
    ],
    enabled: true
  };
}

function createProviderStore(providerConfig: ProviderConfig | ProviderConfig[]) {
  const providerConfigs = Array.isArray(providerConfig) ? providerConfig : [providerConfig];
  return {
    async listProviderConfigs() {
      return providerConfigs;
    },
    async saveProviderConfig(config: ProviderConfig) {
      return config;
    }
  };
}

function normalizeStagedResponseContent(content: string): string {
  return content === "NO_UPDATE"
    ? JSON.stringify({
        result: "no_relevant_candidates",
        reason: "测试窗口没有符合模板要求的候选。",
        cards: []
      })
    : content;
}

function createChatCompletionResponse(input: {
  content?: string;
  toolCalls?: Array<Record<string, unknown>>;
  totalTokens?: number;
  usage?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  const totalTokens = input.totalTokens ?? 37;
  const message: Record<string, unknown> = {
    content: normalizeStagedResponseContent(input.content ?? "")
  };

  if (input.toolCalls?.length) {
    message.tool_calls = input.toolCalls;
  }

  return {
    choices: [{ message }],
    usage: input.usage ?? {
      prompt_tokens: 11,
      completion_tokens: totalTokens - 11,
      total_tokens: totalTokens
    }
  };
}

function createFatalStagedResponse(): { body: Record<string, unknown>; status: number } {
  return {
    body: {
      error: {
        code: "context_length_exceeded",
        message: "maximum context length exceeded"
      }
    },
    status: 400
  };
}

function createCredentialFixture(apiKey: string): {
  credentialStore: MemoryCredentialStore;
  apiKeyRef: ApiKeyRef;
} {
  const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
  const apiKeyRef = credentialStore.saveApiKey({
    providerConfigId: "provider-1",
    apiKey
  });
  return { credentialStore, apiKeyRef };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("error", reject);
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function startMockOpenAiServer(
  options: MockOpenAiServerOptions = {}
): Promise<MockOpenAiServer> {
  const expectedApiKey = options.expectedApiKey ?? "sk-p0-mock";
  const expectedModel = options.expectedModel ?? "mock-model";
  const responseContent =
    options.responseContent ??
    "NO_UPDATE";
  const totalTokens = options.totalTokens ?? 37;
  const requests: RecordedChatCompletionRequest[] = [];

  const server = createServer(async (request, response) => {
    const bodyText = await readRequestBody(request);
    const body = (bodyText ? JSON.parse(bodyText) : {}) as Record<string, unknown>;
    const requestIndex = requests.length;
    requests.push({
      authorization: request.headers.authorization,
      body,
      method: request.method,
      url: request.url
    });

    response.setHeader("Content-Type", "application/json");

    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end(JSON.stringify({ error: "unexpected path" }));
      return;
    }

    if (request.headers.authorization !== `Bearer ${expectedApiKey}`) {
      response.writeHead(401);
      response.end(JSON.stringify({ error: "unexpected authorization" }));
      return;
    }

    if (body.model !== expectedModel) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: `unexpected model ${String(body.model)}` }));
      return;
    }

    const responseOverride = await options.respond?.({ body, requestIndex });
    const status = responseOverride?.status ?? 200;
    const responseBody =
      responseOverride?.body ??
      (() => {
        const windowResponseContent = normalizeStagedResponseContent(
          responseOverride?.responseContent ?? responseContent
        );
        const windowTotalTokens = responseOverride?.totalTokens ?? totalTokens;
        return {
          choices: [{ message: { content: windowResponseContent } }],
          usage: responseOverride?.usage ?? {
            prompt_tokens: 11,
            completion_tokens: windowTotalTokens - 11,
            total_tokens: windowTotalTokens
          }
        };
      })();

    response.writeHead(status);
    response.end(
      JSON.stringify(responseBody)
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => closeServer(server)
  };
}

async function writeTempNovel(
  root: string,
  fileName: string,
  chapterCount: number
): Promise<string> {
  const filePath = path.join(root, fileName);
  const content = Array.from({ length: chapterCount }, (_, index) => {
    const chapterNumber = index + 1;
    return [
      `第${chapterNumber}章 临时章节${chapterNumber}`,
      `这是第 ${chapterNumber} 章的窗口切片测试内容。`
    ].join("\n");
  }).join("\n\n");

  await fs.writeFile(filePath, `${content}\n`, "utf8");
  return filePath;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function createProjectRuntimeStoreFixture(input: {
  failRunningJobSaveOnce?: boolean;
} = {}): ProjectRuntimeStore & { readState(): ProjectRuntimeState } {
  const state: ProjectRuntimeState = {
    schemaVersion: 1,
    books: [],
    jobs: [],
    reports: [],
    reportPathById: {}
  };
  let shouldFailRunningJobSave = input.failRunningJobSaveOnce ?? false;

  return {
    readState() {
      return cloneJson(state);
    },
    async load() {
      return cloneJson(state);
    },
    async readSnapshot() {
      return cloneJson(state);
    },
    async saveUploadedBook(upload) {
      state.books = [
        ...state.books.filter((record) => record.book.id !== upload.book.id),
        {
          book: cloneJson(upload.book),
          upload: cloneJson(upload.upload)
        }
      ];
    },
    async deleteBook(bookId) {
      const deletedReportIds = new Set(
        state.reports.filter((report) => report.bookId === bookId).map((report) => report.id)
      );
      state.books = state.books.filter((record) => record.book.id !== bookId);
      state.jobs = state.jobs.filter((job) => job.bookId !== bookId);
      state.reports = state.reports.filter((report) => report.bookId !== bookId);
      for (const reportId of deletedReportIds) {
        delete state.reportPathById[reportId];
      }
    },
    async saveJob(job) {
      if (shouldFailRunningJobSave && job.status === "running") {
        shouldFailRunningJobSave = false;
        throw new Error("running state persistence failed");
      }
      state.jobs = [
        ...state.jobs.filter((runtimeJob) => runtimeJob.id !== job.id),
        cloneJson(job)
      ];
    },
    async deleteJob(jobId) {
      state.jobs = state.jobs.filter((job) => job.id !== jobId);
    },
    async saveReport(reportInput) {
      state.reports = [
        ...state.reports.filter((report) => report.id !== reportInput.report.id),
        cloneJson(reportInput.report)
      ];
      state.reportPathById[reportInput.report.id] = reportInput.path;
    },
    async deleteReportsForBook(bookId) {
      const deletedReportIds = new Set(
        state.reports.filter((report) => report.bookId === bookId).map((report) => report.id)
      );
      state.reports = state.reports.filter((report) => !deletedReportIds.has(report.id));
      for (const reportId of deletedReportIds) {
        delete state.reportPathById[reportId];
      }
      return deletedReportIds.size;
    }
  };
}

describe("P0 desktop IPC handlers", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-p0-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it("allocates report ids without reusing ids restored from a previous process", () => {
    const generatedIds = ["report-1", "report-1", "report-2", "report-3"];
    const generator = p0HandlersModule.createCollisionSafeIdGenerator(
      {
        createId: () => generatedIds.shift() ?? "report-4"
      },
      (id) => id === "report-1"
    );

    expect(generator.createId("report")).toBe("report-2");
    expect(generator.createId("report")).toBe("report-3");
  });

  it("allocates past more restored report ids than the collision retry buffer", () => {
    const restoredIds = new Set(Array.from({ length: 88 }, (_value, index) => `report-${index + 1}`));
    let nextId = 0;
    const generator = p0HandlersModule.createCollisionSafeIdGenerator(
      {
        createId: (prefix = "id") => `${prefix}-${++nextId}`
      },
      (id) => restoredIds.has(id),
      50,
      () => restoredIds.size
    );

    expect(generator.createId("report")).toBe("report-89");
  });

  function createHandlers(p0Options: Record<string, unknown> = {}) {
    return {
      ...createNotImplementedIpcHandlers(),
      ...createP0IpcHandlers({
        workspaceRoot: tempRoot,
        clock: { now: () => fixedNow },
        getDetailedRuntimeLogsEnabled: () => true,
        ...p0Options
      } as Parameters<typeof createP0IpcHandlers>[0])
    };
  }

  async function waitForJobTerminal(
    contract: ReturnType<typeof createIpcContract>,
    handlers: ReturnType<typeof createHandlers>,
    jobId: string,
    projectId = "project-a"
  ): Promise<JobDto> {
    let terminalJob: JobDto | undefined;
    await vi.waitFor(
      async () => {
        const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId });
        terminalJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === jobId);
        expect(terminalJob?.status).toMatch(/^(completed|failed)$/u);
      },
      { timeout: 15_000 }
    );
    return requireJobDto(terminalJob);
  }

  async function startJobAndWaitForTerminal(
    contract: ReturnType<typeof createIpcContract>,
    handlers: ReturnType<typeof createHandlers>,
    jobId: string,
    projectId = "project-a"
  ): Promise<JobDto> {
    await contract.invoke(handlers, "jobs:start", { jobId });
    return waitForJobTerminal(contract, handlers, jobId, projectId);
  }

  async function readBatchLogTexts(
    jobId: string,
    batchId = "batch-0001",
    projectId = "project-a"
  ): Promise<{
    fullLogPath: string;
    fullText: string;
    simpleLogPath: string;
    simpleText: string;
  }> {
    const batchLogDirectory = path.join(
      tempRoot,
      "projects",
      projectId,
      "runs",
      jobId,
      "logs",
      "batches",
      batchId
    );
    const entries = (await fs.readdir(batchLogDirectory)).sort();
    const fullFileName = entries.find(
      (entry) => entry.startsWith(`${batchId}-`) && entry.endsWith(".txt") && !entry.endsWith(".simple.txt")
    );
    expect(fullFileName).toBeDefined();
    const simpleFileName = fullFileName?.replace(/\.txt$/u, ".simple.txt") ?? "";
    expect(entries).toContain(simpleFileName);
    const fullLogPath = path.join(batchLogDirectory, fullFileName ?? "");
    const simpleLogPath = path.join(batchLogDirectory, simpleFileName);
    return {
      fullLogPath,
      fullText: await fs.readFile(fullLogPath, "utf8"),
      simpleLogPath,
      simpleText: await fs.readFile(simpleLogPath, "utf8")
    };
  }

  it("clears detailed logs only for completed jobs in the selected project", async () => {
    const runtimeStore = createProjectRuntimeStoreFixture();
    const handlers = createHandlers({ projectRuntimeStoreFactory: () => runtimeStore });
    const contract = createIpcContract();
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "日志清理测试.txt"
    });
    const createJobInput = {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 3,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    } satisfies CreateJobDto;
    const completedJob = await contract.invoke(handlers, "jobs:create", createJobInput);
    const failedJob = await contract.invoke(handlers, "jobs:create", createJobInput);
    const storedJobs = runtimeStore.readState().jobs;
    await runtimeStore.saveJob({
      ...(storedJobs.find((job) => job.id === completedJob.id) as ProjectRuntimeJobRecord),
      status: "completed",
      progressText: "任务完成"
    });
    await runtimeStore.saveJob({
      ...(storedJobs.find((job) => job.id === failedJob.id) as ProjectRuntimeJobRecord),
      status: "failed",
      progressText: "任务失败"
    });

    const projectRoot = path.join(tempRoot, "projects", "project-a");
    const completedLogRoot = path.join(projectRoot, "runs", completedJob.id, "logs");
    const failedLogRoot = path.join(projectRoot, "runs", failedJob.id, "logs");
    await fs.mkdir(path.join(completedLogRoot, "batches", "batch-0001"), { recursive: true });
    await fs.mkdir(failedLogRoot, { recursive: true });
    const completedDetailPath = path.join(completedLogRoot, "run.txt");
    const completedSimplePath = path.join(completedLogRoot, "run.simple.txt");
    const completedBatchPath = path.join(completedLogRoot, "batches", "batch-0001", "batch.txt");
    const failedDetailPath = path.join(failedLogRoot, "run.txt");
    await fs.writeFile(completedDetailPath, "completed detail", "utf8");
    await fs.writeFile(completedSimplePath, "GUI progress", "utf8");
    await fs.writeFile(completedBatchPath, "batch detail", "utf8");
    await fs.writeFile(failedDetailPath, "failed diagnostic", "utf8");

    await expect(
      contract.invoke(handlers, "logs:clearCompletedDetailed", {
        projectId: "project-a",
        confirm: true
      })
    ).resolves.toEqual({
      completedJobCount: 1,
      clearedFileCount: 2,
      freedBytes: Buffer.byteLength("completed detail") + Buffer.byteLength("batch detail")
    });
    await expect(fs.readFile(completedDetailPath, "utf8")).resolves.toBe("");
    await expect(fs.readFile(completedBatchPath, "utf8")).resolves.toBe("");
    await expect(fs.readFile(completedSimplePath, "utf8")).resolves.toBe("GUI progress");
    await expect(fs.readFile(failedDetailPath, "utf8")).resolves.toBe("failed diagnostic");
  });

  it("preserves a structured runtime failure code in the persisted job patch", () => {
    const previousJob = {
      id: "job-structured-failure",
      bookId: "book-1",
      flowVersion: "staged-card-v1",
      promptContractVersion: "staged-prompt-v2",
      status: "running",
      progressText: "进度：1/4 模板窗口",
      input: {
        bookId: "book-1",
        templateIds: ["world-building"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 10,
        extractionChapterCount: 10,
        overlapChapterCount: 0,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:01:00.000Z"
    } as ProjectRuntimeJobRecord;
    const runtimeState: JobRuntimeState = {
      jobId: previousJob.id,
      status: "failed",
      completedWindowCount: 1,
      totalWindowCount: 4,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cacheHitTokens: 0,
        cacheMissTokens: 10
      },
      fee: null,
      failureReason: "candidate candidate-0004 exceeded the rejection limit",
      failureCode: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"
    };

    const patch = p0HandlersModule.toJobPatchFromRuntimeState(
      runtimeState,
      previousJob,
      { now: () => "2026-07-02T10:02:00.000Z" }
    );

    expect(patch).toMatchObject({
      status: "failed",
      failureReason: "candidate candidate-0004 exceeded the rejection limit",
      failureCode: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"
    });
  });

  it("freezes the total time estimate when a runtime state pauses", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-1",
      bookId: "book-1",
      status: "running",
      progressText: "进度：1/4 模板窗口",
      tokenText: "Token 100 / 缓存命中率 75.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:02:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 9,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        estimatedTotalMs: 600000
      }
    } as ProjectRuntimeJobRecord;
    const runtimeState: JobRuntimeState = {
      jobId: "job-1",
      status: "paused",
      completedWindowCount: 2,
      totalWindowCount: 4,
      usage: {
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        cacheHitTokens: 60,
        cacheMissTokens: 20
      },
      fee: null
    };

    const patch = buildPatch(runtimeState, previousJob, {
      now: () => "2026-07-02T10:05:00.000Z"
    });

    expect(patch).toMatchObject({
      status: "paused",
      progress: {
        completedWindowCount: 2,
        totalWindowCount: 4
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        completedAt: "2026-07-02T10:05:00.000Z",
        estimatedTotalMs: 600000,
        estimateFrozenAt: "2026-07-02T10:05:00.000Z"
      }
    });
  });

  it("starts a new remaining-window estimate stage when an active runtime resumes", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string },
        options?: { createInitialWindowEstimateMs(): number }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const createInitialWindowEstimateMs = vi.fn(() => 120000);
    const previousJob = {
      id: "job-resume-estimate",
      bookId: "book-1",
      status: "paused",
      progressText: "进度：4/10 模板窗口",
      tokenText: "Token 100 / 缓存命中率 0.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:10:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 30,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      progress: {
        completedWindowCount: 4,
        totalWindowCount: 10,
        skippedWindowCount: 0,
        executedWindowCount: 4
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        completedAt: "2026-07-02T10:10:00.000Z",
        initialWindowEstimateMs: 100000,
        effectiveTotalWindowCount: 10,
        executedWindowElapsedMs: 400000,
        estimatedTotalMs: 1000000,
        estimateFrozenAt: "2026-07-02T10:10:00.000Z"
      }
    } as ProjectRuntimeJobRecord;
    const resumedState = {
      jobId: previousJob.id,
      status: "running",
      completedWindowCount: 4,
      totalWindowCount: 10,
      skippedWindowCount: 0,
      executedWindowCount: 4,
      executedWindowElapsedMs: 400000,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0
      },
      fee: null
    } as JobRuntimeState;

    const resumedPatch = buildPatch(
      resumedState,
      previousJob,
      { now: () => "2026-07-02T10:11:00.000Z" },
      { createInitialWindowEstimateMs }
    );

    expect(createInitialWindowEstimateMs).toHaveBeenCalledTimes(1);
    expect(resumedPatch.timing).toMatchObject({
      accumulatedElapsedMs: 600000,
      startedAt: "2026-07-02T10:11:00.000Z",
      initialWindowEstimateMs: 120000,
      effectiveTotalWindowCount: 6,
      estimateBaselineExecutedWindowCount: 4,
      estimateBaselineExecutedWindowElapsedMs: 400000,
      estimatedTotalMs: 720000
    });

    const nextPatch = buildPatch(
      {
        ...resumedState,
        completedWindowCount: 5,
        executedWindowCount: 5,
        executedWindowElapsedMs: 550000
      },
      {
        ...previousJob,
        status: "running",
        progress: resumedPatch.progress,
        timing: resumedPatch.timing
      } as ProjectRuntimeJobRecord,
      { now: () => "2026-07-02T10:13:30.000Z" },
      { createInitialWindowEstimateMs }
    );

    expect(createInitialWindowEstimateMs).toHaveBeenCalledTimes(1);
    expect(nextPatch.timing?.estimatedTotalMs).toBe(900000);
  });

  it("adds a fixed persisted usage baseline without double-counting runtime state callbacks", () => {
    const buildPatch = p0HandlersModule.toJobPatchFromRuntimeState;
    const previousJob = {
      id: "job-usage-baseline",
      bookId: "book-1",
      status: "running",
      progressText: "进度：0/2 模板窗口",
      usage: {
        inputTokens: 70,
        outputTokens: 30,
        totalTokens: 100,
        cacheHitTokens: 40,
        cacheMissTokens: 30
      },
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 6,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:01:00.000Z"
    } as ProjectRuntimeJobRecord;
    const usageBaseline = previousJob.usage;
    const runtimeState: JobRuntimeState = {
      jobId: previousJob.id,
      status: "running",
      completedWindowCount: 1,
      totalWindowCount: 2,
      usage: {
        inputTokens: 14,
        outputTokens: 6,
        totalTokens: 20,
        cacheHitTokens: 8,
        cacheMissTokens: 6
      },
      fee: null
    };

    const firstPatch = buildPatch(
      runtimeState,
      previousJob,
      { now: () => "2026-07-02T10:02:00.000Z" },
      { usageBaseline }
    );
    const secondPatch = buildPatch(
      {
        ...runtimeState,
        usage: {
          inputTokens: 21,
          outputTokens: 9,
          totalTokens: 30,
          cacheHitTokens: 12,
          cacheMissTokens: 9
        }
      },
      { ...previousJob, ...firstPatch } as ProjectRuntimeJobRecord,
      { now: () => "2026-07-02T10:03:00.000Z" },
      { usageBaseline }
    );

    expect(firstPatch).toMatchObject({
      usage: {
        inputTokens: 84,
        outputTokens: 36,
        totalTokens: 120,
        cacheHitTokens: 48,
        cacheMissTokens: 36
      },
      tokenText: "Token 120 / 缓存命中率 57.14%"
    });
    expect(secondPatch).toMatchObject({
      usage: {
        inputTokens: 91,
        outputTokens: 39,
        totalTokens: 130,
        cacheHitTokens: 52,
        cacheMissTokens: 39
      },
      tokenText: "Token 130 / 缓存命中率 57.14%"
    });
  });

  it("freezes paused time and adds only active segments after resume or failure", () => {
    const pausedTiming = p0HandlersModule.toJobTimingDto(
      {
        status: "paused",
        timing: {
          startedAt: "2026-07-02T10:00:00.000Z",
          completedAt: "2026-07-02T10:05:00.000Z"
        }
      },
      "2026-07-02T10:20:00.000Z"
    );
    const resumedTiming = p0HandlersModule.toJobTimingDto(
      {
        status: "running",
        timing: {
          accumulatedElapsedMs: 300000,
          startedAt: "2026-07-02T10:20:00.000Z"
        }
      },
      "2026-07-02T10:22:00.000Z"
    );
    const failedTiming = p0HandlersModule.toJobTimingDto(
      {
        status: "failed",
        timing: {
          accumulatedElapsedMs: 300000,
          startedAt: "2026-07-02T10:20:00.000Z",
          completedAt: "2026-07-02T10:22:00.000Z"
        }
      },
      "2026-07-02T11:00:00.000Z"
    );

    expect(pausedTiming?.elapsedMs).toBe(300000);
    expect(resumedTiming?.elapsedMs).toBe(420000);
    expect(failedTiming?.elapsedMs).toBe(420000);
  });

  it("estimates total runtime from the average completed window duration", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-1",
      bookId: "book-1",
      status: "running",
      progressText: "进度：1/4 模板窗口",
      tokenText: "Token 100 / 缓存命中率 75.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:02:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 9,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z"
      }
    } as ProjectRuntimeJobRecord;
    const runtimeState: JobRuntimeState = {
      jobId: "job-1",
      status: "running",
      completedWindowCount: 2,
      totalWindowCount: 4,
      usage: {
        inputTokens: 160,
        outputTokens: 40,
        totalTokens: 200,
        cacheHitTokens: 120,
        cacheMissTokens: 40
      },
      fee: null
    };

    const patch = buildPatch(runtimeState, previousJob, {
      now: () => "2026-07-02T10:04:00.000Z"
    });

    expect(patch).toMatchObject({
      status: "running",
      progress: {
        completedWindowCount: 2,
        totalWindowCount: 4
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        estimatedTotalMs: 480000
      }
    });
  });

  it("keeps the total time estimate stable until another window completes", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-1",
      bookId: "book-1",
      status: "running",
      progressText: "进度：1/4 模板窗口",
      tokenText: "Token 100 / 缓存命中率 75.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:01:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 9,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      progress: {
        completedWindowCount: 1,
        totalWindowCount: 4
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        estimatedTotalMs: 240000
      }
    } as ProjectRuntimeJobRecord;
    const runtimeState: JobRuntimeState = {
      jobId: "job-1",
      status: "running",
      completedWindowCount: 1,
      totalWindowCount: 4,
      usage: {
        inputTokens: 120,
        outputTokens: 30,
        totalTokens: 150,
        cacheHitTokens: 90,
        cacheMissTokens: 30
      },
      fee: null
    };

    const patch = buildPatch(runtimeState, previousJob, {
      now: () => "2026-07-02T10:03:00.000Z"
    });

    expect(patch).toMatchObject({
      status: "running",
      progress: {
        completedWindowCount: 1,
        totalWindowCount: 4
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        estimatedTotalMs: 240000
      }
    });
  });

  it("uses a fixed seeded window estimate before the first executed window completes", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string },
        options?: { createInitialWindowEstimateMs(): number }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-1",
      bookId: "book-1",
      status: "running",
      progressText: "进度：0/10 模板窗口",
      tokenText: "Token 0 / 缓存命中率 0.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:00:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 30,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z"
      }
    } as ProjectRuntimeJobRecord;
    const runtimeState = {
      jobId: "job-1",
      status: "running",
      completedWindowCount: 0,
      totalWindowCount: 10,
      skippedWindowCount: 0,
      executedWindowCount: 0,
      executedWindowElapsedMs: 0,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0
      },
      fee: null
    } as JobRuntimeState;

    const patch = buildPatch(
      runtimeState,
      previousJob,
      {
        now: () => "2026-07-02T10:00:30.000Z"
      },
      { createInitialWindowEstimateMs: () => 165000 }
    );

    expect(patch).toMatchObject({
      status: "running",
      progress: {
        completedWindowCount: 0,
        totalWindowCount: 10,
        skippedWindowCount: 0,
        executedWindowCount: 0
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        initialWindowEstimateMs: 165000,
        effectiveTotalWindowCount: 10,
        estimatedTotalMs: 1650000
      }
    });
    expect(patch.timing?.estimatedRemainingMs).toBeUndefined();
    expect(patch.timing?.estimateFrozenAt).toBeUndefined();
  });

  it("keeps the seeded estimate when an executed-window duration sample is zero", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string },
        options?: { createInitialWindowEstimateMs(): number }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-zero-duration",
      bookId: "book-1",
      status: "running",
      progressText: "进度：0/10 模板窗口",
      tokenText: "Token 0 / 缓存命中率 0.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:00:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 30,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        initialWindowEstimateMs: 90000,
        effectiveTotalWindowCount: 10,
        estimateBaselineExecutedWindowCount: 0,
        estimateBaselineExecutedWindowElapsedMs: 0,
        estimatedTotalMs: 900000
      }
    } as ProjectRuntimeJobRecord;

    const patch = buildPatch(
      {
        jobId: previousJob.id,
        status: "running",
        completedWindowCount: 1,
        totalWindowCount: 10,
        skippedWindowCount: 0,
        executedWindowCount: 1,
        executedWindowElapsedMs: 0,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cacheHitTokens: 0,
          cacheMissTokens: 0
        },
        fee: null
      } as JobRuntimeState,
      previousJob,
      { now: () => "2026-07-02T10:01:00.000Z" }
    );

    expect(patch.timing?.estimatedTotalMs).toBe(900000);
  });

  it("keeps the full stage target when windows are skipped before real execution completes", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string },
        options?: { createInitialWindowEstimateMs(): number }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-1",
      bookId: "book-1",
      status: "running",
      progressText: "进度：0/10 模板窗口",
      tokenText: "Token 0 / 缓存命中率 0.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:00:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 30,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      progress: {
        completedWindowCount: 0,
        totalWindowCount: 10,
        skippedWindowCount: 0,
        executedWindowCount: 0
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        initialWindowEstimateMs: 165000,
        effectiveTotalWindowCount: 10,
        estimatedTotalMs: 1650000
      }
    } as ProjectRuntimeJobRecord;
    const runtimeState = {
      jobId: "job-1",
      status: "running",
      completedWindowCount: 1,
      totalWindowCount: 10,
      skippedWindowCount: 1,
      executedWindowCount: 0,
      executedWindowElapsedMs: 0,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0
      },
      fee: null
    } as JobRuntimeState;

    const patch = buildPatch(
      runtimeState,
      previousJob,
      {
        now: () => "2026-07-02T10:01:00.000Z"
      },
      { createInitialWindowEstimateMs: () => 180000 }
    );

    expect(patch).toMatchObject({
      status: "running",
      progress: {
        completedWindowCount: 1,
        totalWindowCount: 10,
        skippedWindowCount: 1,
        executedWindowCount: 0
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        initialWindowEstimateMs: 165000,
        effectiveTotalWindowCount: 10,
        estimatedTotalMs: 1650000
      }
    });
  });

  it("uses the real executed-window average over the effective total window count", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string },
        options?: { createInitialWindowEstimateMs(): number }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-1",
      bookId: "book-1",
      status: "running",
      progressText: "进度：5/10 模板窗口",
      tokenText: "Token 0 / 缓存命中率 0.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:00:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 30,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      progress: {
        completedWindowCount: 5,
        totalWindowCount: 10,
        skippedWindowCount: 5,
        executedWindowCount: 0
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        initialWindowEstimateMs: 165000,
        effectiveTotalWindowCount: 5,
        estimatedTotalMs: 825000
      }
    } as ProjectRuntimeJobRecord;
    const firstExecutedState = {
      jobId: "job-1",
      status: "running",
      completedWindowCount: 6,
      totalWindowCount: 10,
      skippedWindowCount: 5,
      executedWindowCount: 1,
      executedWindowElapsedMs: 180000,
      usage: {
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        cacheHitTokens: 60,
        cacheMissTokens: 20
      },
      fee: null
    } as JobRuntimeState;

    const firstPatch = buildPatch(firstExecutedState, previousJob, {
      now: () => "2026-07-02T10:03:00.000Z"
    });

    expect(firstPatch).toMatchObject({
      progress: {
        completedWindowCount: 6,
        totalWindowCount: 10,
        skippedWindowCount: 5,
        executedWindowCount: 1
      },
      timing: {
        executedWindowElapsedMs: 180000,
        effectiveTotalWindowCount: 5,
        estimatedTotalMs: 900000
      }
    });

    const secondExecutedState = {
      ...firstExecutedState,
      completedWindowCount: 7,
      executedWindowCount: 2,
      executedWindowElapsedMs: 400000
    } as JobRuntimeState;
    const secondPatch = buildPatch(secondExecutedState, {
      ...previousJob,
      progress: firstPatch.progress,
      timing: firstPatch.timing
    } as ProjectRuntimeJobRecord, {
      now: () => "2026-07-02T10:06:40.000Z"
    });

    expect(secondPatch).toMatchObject({
      progress: {
        completedWindowCount: 7,
        totalWindowCount: 10,
        skippedWindowCount: 5,
        executedWindowCount: 2
      },
      timing: {
        executedWindowElapsedMs: 400000,
        effectiveTotalWindowCount: 5,
        estimatedTotalMs: 1000000
      }
    });
  });

  it("keeps the total time estimate at actual elapsed time when a runtime state completes all windows", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-1",
      bookId: "book-1",
      status: "running",
      progressText: "进度：5/6 模板窗口",
      tokenText: "Token 100 / 缓存命中率 75.00%",
      createdAt: "2026-07-02T01:00:00.000Z",
      updatedAt: "2026-07-02T01:06:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 18,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      timing: {
        startedAt: "2026-07-02T01:00:00.000Z",
        estimatedTotalMs: 420000
      }
    } as ProjectRuntimeJobRecord;
    const runtimeState: JobRuntimeState = {
      jobId: "job-1",
      status: "completed",
      completedWindowCount: 6,
      totalWindowCount: 6,
      usage: {
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        cacheHitTokens: 60,
        cacheMissTokens: 20
      },
      fee: null
    };

    const patch = buildPatch(runtimeState, previousJob, {
      now: () => "2026-07-02T01:07:00.000Z"
    });

    expect(patch).toMatchObject({
      status: "completed",
      progress: {
        completedWindowCount: 6,
        totalWindowCount: 6
      },
      timing: {
        startedAt: "2026-07-02T01:00:00.000Z",
        completedAt: "2026-07-02T01:07:00.000Z",
        estimatedTotalMs: 420000
      }
    });
  });

  it("replaces stale total estimates with a seeded estimate before any window completes", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string },
        options?: { createInitialWindowEstimateMs(): number }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-1",
      bookId: "book-1",
      status: "running",
      progressText: "进度：0/6 模板窗口",
      tokenText: "Token 0 / 缓存命中率 0.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:02:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 18,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        estimatedTotalMs: 420000,
        estimateFrozenAt: "2026-07-02T10:01:00.000Z"
      }
    } as ProjectRuntimeJobRecord;
    const runtimeState: JobRuntimeState = {
      jobId: "job-1",
      status: "running",
      completedWindowCount: 0,
      totalWindowCount: 6,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0
      },
      fee: null
    };

    const patch = buildPatch(runtimeState, previousJob, {
      now: () => "2026-07-02T10:05:00.000Z"
    }, { createInitialWindowEstimateMs: () => 165000 });

    expect(patch.timing).toMatchObject({
      startedAt: "2026-07-02T10:00:00.000Z",
      initialWindowEstimateMs: 165000,
      effectiveTotalWindowCount: 6,
      estimatedTotalMs: 990000
    });
    expect(patch.timing?.estimatedRemainingMs).toBeUndefined();
    expect(patch.timing?.estimateFrozenAt).toBeUndefined();
  });

  it("uses template-window target count when creating a job", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const novelPath = await writeTempNovel(tempRoot, "百章模板窗口小说.txt", 100);
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: novelPath,
      displayName: "百章模板窗口小说.txt"
    });
    const templateIds: string[] = [];

    for (let index = 0; index < 37; index += 1) {
      const template = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: `模板窗口创建模板 ${index + 1}`,
        fileName: `模板窗口创建-${index + 1}.md`,
        body: `记录模板窗口创建 ${index + 1}。`
      });
      templateIds.push(template.id);
    }

    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds,
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 10,
      extractionChapterCount: 100,
      overlapChapterCount: 0,
      templateBatchSize: 37,
      skipAlreadyExtracted: true
    });

    expect(job).toMatchObject({
      autoRetryOnFailure: true,
      progressText: "进度：0/370 模板窗口",
      progress: {
        completedWindowCount: 0,
        totalWindowCount: 370
      }
    });
  });

  it("keeps template-window progress while a started job is waiting for the first runtime response", async () => {
    const firstWindowResponse = createDeferred<{
      body?: unknown;
      responseContent?: string;
      status?: number;
      totalTokens?: number;
      usage?: unknown;
    }>();
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-template-window-start",
      respond: ({ requestIndex }) => {
        if (requestIndex === 0) {
          return firstWindowResponse.promise;
        }

        return {
          body: createChatCompletionResponse({
            content: "NO_UPDATE"
          })
        };
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-template-window-start");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });
    const novelPath = await writeTempNovel(tempRoot, "启动模板窗口小说.txt", 100);

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "启动模板窗口小说.txt"
      });
      const templateIds: string[] = [];

      for (let index = 0; index < 37; index += 1) {
        const template = await contract.invoke(handlers, "templates:save", {
          projectId: "project-a",
          scope: "project",
          name: `启动模板窗口模板 ${index + 1}`,
          fileName: `启动模板窗口-${index + 1}.md`,
          body: `记录启动模板窗口 ${index + 1}。`
        });
        templateIds.push(template.id);
      }

      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds,
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 10,
        extractionChapterCount: 100,
        overlapChapterCount: 0,
        templateBatchSize: 37,
        skipAlreadyExtracted: true
      });

      await contract.invoke(handlers, "jobs:start", { jobId: job.id });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(1));

      const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
      expect(runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id)).toMatchObject({
        status: "running",
        progressText: "进度：0/370 模板窗口",
        progress: {
          totalWindowCount: 370
        }
      });

      firstWindowResponse.resolve({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      });
      const completedJob = await waitForJobTerminal(contract, handlers, job.id);
      expect(completedJob.status).toBe("completed");
    } finally {
      firstWindowResponse.resolve({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      });
      await mockServer.close();
    }
  }, 20000);

  it("formats runtime progress patches as template windows", () => {
    const buildPatch = (p0HandlersModule as {
      toJobPatchFromRuntimeState?: (
        state: JobRuntimeState,
        previousJob: ProjectRuntimeJobRecord,
        clock: { now(): string }
      ) => Partial<ProjectRuntimeJobRecord>;
    }).toJobPatchFromRuntimeState;
    if (!buildPatch) {
      throw new Error("toJobPatchFromRuntimeState helper is not exported");
    }
    const previousJob = {
      id: "job-1",
      bookId: "book-1",
      status: "running",
      progressText: "进度：0/370 模板窗口",
      tokenText: "Token 0 / 缓存命中率 0.00%",
      createdAt: "2026-07-02T10:00:00.000Z",
      updatedAt: "2026-07-02T10:00:00.000Z",
      input: {
        bookId: "book-1",
        templateIds: ["template-1", "template-2"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 10,
        extractionChapterCount: 100,
        overlapChapterCount: 0,
        templateBatchSize: 37,
        skipAlreadyExtracted: true
      },
      progress: {
        completedWindowCount: 0,
        totalWindowCount: 370,
        skippedWindowCount: 0,
        executedWindowCount: 0
      },
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        initialWindowEstimateMs: 165000,
        effectiveTotalWindowCount: 370,
        estimatedTotalMs: 61050000
      }
    } as ProjectRuntimeJobRecord;
    const runtimeState: JobRuntimeState = {
      jobId: "job-1",
      status: "running",
      completedWindowCount: 2,
      totalWindowCount: 370,
      skippedWindowCount: 0,
      executedWindowCount: 2,
      executedWindowElapsedMs: 300000,
      usage: {
        inputTokens: 160,
        outputTokens: 40,
        totalTokens: 200,
        cacheHitTokens: 120,
        cacheMissTokens: 40
      },
      fee: null
    };

    const patch = buildPatch(runtimeState, previousJob, {
      now: () => "2026-07-02T10:05:00.000Z"
    });

    expect(patch).toMatchObject({
      progressText: "进度：2/370 模板窗口",
      progress: {
        completedWindowCount: 2,
        totalWindowCount: 370,
        skippedWindowCount: 0,
        executedWindowCount: 2
      }
    });
  });

  it("deletes a running active runtime through the runtime registry", async () => {
    const firstWindowResponse = createDeferred<{
      body?: unknown;
      responseContent?: string;
      status?: number;
      totalTokens?: number;
      usage?: unknown;
    }>();
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-delete-running",
      respond: ({ requestIndex }) => {
        if (requestIndex === 0) {
          return firstWindowResponse.promise;
        }

        return {
          body: createChatCompletionResponse({
            content: "NO_UPDATE"
          })
        };
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-delete-running");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: await writeTempNovel(tempRoot, "删除运行中小说.txt", 4),
        displayName: "删除运行中小说.txt"
      });
      const template = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: "删除运行中模板",
        fileName: "删除运行中.md",
        body: "记录删除运行中的结果。"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: [template.id],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 4,
        overlapChapterCount: 0,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });

      await contract.invoke(handlers, "jobs:start", { jobId: job.id });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(1));
      await vi.waitFor(
        async () => {
          const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
          expect(runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id)?.status).toBe("running");
        },
        { timeout: 15_000 }
      );

      await expect(contract.invoke(handlers, "jobs:delete", { jobId: job.id, confirm: true })).resolves.toBeUndefined();
      const runtimeAfterDelete = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
      expect(runtimeAfterDelete.jobs.find((runtimeJob) => runtimeJob.id === job.id)).toBeUndefined();

      firstWindowResponse.resolve({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(mockServer.requests).toHaveLength(1);
      const runtimeAfterRuntimeSettled = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
      expect(runtimeAfterRuntimeSettled.jobs.find((runtimeJob) => runtimeJob.id === job.id)).toBeUndefined();
    } finally {
      firstWindowResponse.resolve({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      });
      await mockServer.close();
    }
  });

  it("rejects jobs whose selected templates share the same output file name", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const firstTemplate = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "甲模板",
      fileName: "重复.md",
      body: "记录甲模板内容。"
    });
    const secondTemplate = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "乙模板",
      fileName: "重复.md",
      body: "记录乙模板内容。"
    });

    await expect(
      contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: [firstTemplate.id, secondTemplate.id],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      })
    ).rejects.toThrow(/重复\.md.*甲模板.*乙模板/u);
  });

  it("preserves automatic model selection mode when creating jobs", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const template = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "模型选择模板",
      fileName: "模型选择.md",
      body: "记录模型选择模式。"
    });

    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: [template.id],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      modelSelectionMode: "auto",
      singleRunChapterCount: 2,
      extractionChapterCount: 3,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    expect(job.modelSelectionMode).toBe("auto");
  });

  it("preserves the selected model when auto fallback temporarily switches the active model", async () => {
    const firstServer = await startMockOpenAiServer({
      expectedApiKey: "sk-one",
      expectedModel: "model-one",
      respond: () => ({
        body: { error: { message: "rate limit exceeded" } },
        status: 429
      })
    });
    const secondServer = await startMockOpenAiServer({
      expectedApiKey: "sk-two",
      expectedModel: "model-two",
      respond: () => ({
        body: createChatCompletionResponse({ content: "NO_UPDATE" })
      })
    });
    const contract = createIpcContract();
    let apiKeySequence = 0;
    const credentialStore = createMemoryCredentialStore({
      idFactory: () => `api-key-${++apiKeySequence}`
    });
    const firstKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-one",
      apiKey: "sk-one"
    });
    const secondKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-two",
      apiKey: "sk-two"
    });
    const pushedJobs: JobDto[] = [];
    const handlers = createHandlers({
      credentialStore,
      onJobUpdated: (job: JobDto) => {
        pushedJobs.push(job);
      },
      providerStore: createProviderStore([
        createProviderConfig({
          id: "provider-one",
          apiKeyRef: firstKeyRef,
          baseUrl: firstServer.baseUrl,
          modelId: "model-one"
        }),
        createProviderConfig({
          id: "provider-two",
          apiKeyRef: secondKeyRef,
          baseUrl: secondServer.baseUrl,
          modelId: "model-two"
        })
      ])
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "自动切换小说.txt"
      });
      const template = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: "人物",
        fileName: "人物.md",
        body: "记录人物变化。"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: [template.id],
        providerConfigId: "provider-one",
        modelId: "model-one",
        modelSelectionMode: "auto",
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: false
      });

      const completedJob = await startJobAndWaitForTerminal(contract, handlers, job.id);

      expect(completedJob).toMatchObject({
        status: "completed",
        inputSummary: expect.objectContaining({
          modelId: "model-one"
        })
      });
      expect(pushedJobs.length).toBeGreaterThan(0);
      expect(
        pushedJobs.every((pushedJob) => pushedJob.inputSummary?.modelId === "model-one")
      ).toBe(true);
    } finally {
      await firstServer.close();
      await secondServer.close();
    }
  });

  it("retries a transient template batch provider failure after the configured batch interval", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-auto-retry-create",
      respond: ({ requestIndex }) =>
        requestIndex === 0
          ? {
              body: { error: { message: "temporary provider failure" } },
              status: 500
            }
          : {
              body: createChatCompletionResponse({ content: "NO_UPDATE" })
            }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-auto-retry-create");
    const handlers = createHandlers({
      credentialStore,
      failureRetryIntervalMs: 60_000,
      templateBatchFailureRetryIntervalMs: 5,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "自动续跑小说.txt"
      });
      const template = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: "续跑模板",
        fileName: "续跑.md",
        body: "记录续跑结果。"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: [template.id],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        autoRetryOnFailure: true,
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: false
      });

      await contract.invoke(handlers, "jobs:start", { jobId: job.id });
      await vi.waitFor(
        async () => {
          const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
          const completedJob = requireJobDto(runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id));
          expect(completedJob).toMatchObject({
            status: "completed",
            autoRetryOnFailure: true
          });
        },
        { timeout: 15_000 }
      );

      const retryLog = await contract.invoke(handlers, "jobs:readLog", { jobId: job.id });
      const batchLog = await readBatchLogTexts(job.id);
      expect(retryLog.content).not.toContain("自动续跑触发");
      expect(batchLog.fullText).toContain("[错误][批次重试]");
      expect(batchLog.fullText).toContain("temporary provider failure");
      expect(batchLog.fullText).toContain("下次重试延迟毫秒: 5");
      expect(mockServer.requests).toHaveLength(3);
    } finally {
      await mockServer.close();
    }
  }, 20000);

  it("does not schedule a persisted non-retryable failed job after project hydration", async () => {
    const project: Project = {
      id: "project-a",
      displayName: "仙途资料",
      slug: "project-a",
      rootPath: path.join(tempRoot, "projects", "project-a"),
      createdAt: fixedNow
    };
    const book: Book = {
      id: "book-1",
      projectId: project.id,
      displayName: "修真世界.txt",
      sourceAssetId: "source-1",
      sourceTextPath: "assets/books/book-1/source/original.txt",
      chapterCount: 10,
      createdAt: fixedNow
    };
    const runtimeStore = createProjectRuntimeStoreFixture();
    await runtimeStore.saveUploadedBook({
      book,
      upload: {
        bookId: book.id,
        displayName: book.displayName,
        sourceAssetId: book.sourceAssetId,
        sourceTextPath: book.sourceTextPath,
        fileName: book.displayName,
        byteSize: 1024,
        encoding: "utf-8",
        chapterCount: book.chapterCount
      }
    });
    await runtimeStore.saveJob({
      id: "job-1",
      bookId: book.id,
      flowVersion: "staged-card-v1",
      promptContractVersion: "staged-prompt-v2",
      status: "failed",
      progressText: "任务失败，5 分钟后自动续跑",
      failureReason: "candidate candidate-0004 exceeded the rejection limit",
      failureCode: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED",
      input: {
        bookId: book.id,
        templateIds: ["world-building"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        autoRetryOnFailure: true,
        singleRunChapterCount: 10,
        extractionChapterCount: 10,
        overlapChapterCount: 0,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      },
      createdAt: fixedNow,
      updatedAt: fixedNow
    });
    const onJobUpdated = vi.fn();
    const handlers = createHandlers({
      failureRetryIntervalMs: 10,
      onJobUpdated,
      projectRuntimeStoreFactory: () => runtimeStore,
      projectStore: {
        async createProject() {
          return project;
        },
        async ensureProject() {
          return project;
        },
        async getProject() {
          return project;
        },
        async listProjects() {
          return [project];
        }
      }
    });
    const contract = createIpcContract();

    const runtime = await contract.invoke(handlers, "projectRuntime:get", {
      projectId: project.id
    });
    expect(runtime.jobs[0]).toMatchObject({
      status: "failed",
      progressText: "任务失败"
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(onJobUpdated).not.toHaveBeenCalled();
    expect(runtimeStore.readState().jobs[0]).toMatchObject({
      status: "failed",
      failureCode: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"
    });
  });

  it("schedules retry when enabling policy on a failed job and cancels when disabled", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-auto-retry-toggle",
      respond: ({ requestIndex }) =>
        requestIndex === 0
          ? createFatalStagedResponse()
          : {
              body: createChatCompletionResponse({ content: "NO_UPDATE" })
            }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-auto-retry-toggle");
    const handlers = createHandlers({
      credentialStore,
      failureRetryIntervalMs: 5,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "开启续跑小说.txt"
      });
      const template = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: "开启续跑模板",
        fileName: "开启续跑.md",
        body: "记录开启续跑结果。"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: [template.id],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        autoRetryOnFailure: false,
        templateBatchSize: 1,
        skipAlreadyExtracted: false
      });
      const failedJob = await startJobAndWaitForTerminal(contract, handlers, job.id);
      expect(failedJob).toMatchObject({
        status: "failed",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0
        },
        tokenText: "Token 0 / 缓存命中率 0.00%"
      });

      const retryEnabledJob = await contract.invoke(handlers, "jobs:updateRetryPolicy", {
        jobId: job.id,
        autoRetryOnFailure: true
      });
      expect(retryEnabledJob.autoRetryOnFailure).toBe(true);

      await vi.waitFor(
        async () => {
          const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
          const completedJob = requireJobDto(runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id));
          expect(completedJob.status).toBe("completed");
        },
        { timeout: 15_000 }
      );
      expect(mockServer.requests).toHaveLength(3);
      const completedRuntime = await contract.invoke(handlers, "projectRuntime:get", {
        projectId: "project-a"
      });
      expect(completedRuntime.jobs.find((runtimeJob) => runtimeJob.id === job.id)).toMatchObject({
        usage: {
          inputTokens: 22,
          outputTokens: 52,
          totalTokens: 74
        },
        tokenText: "Token 74 / 缓存命中率 0.00%"
      });
    } finally {
      await mockServer.close();
    }
  }, 20000);

  it.each(["disable", "pause"] as const)("cancels a pending failed-job retry through %s", async (action) => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-auto-retry-cancel",
      respond: () => createFatalStagedResponse()
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-auto-retry-cancel");
    const handlers = createHandlers({
      credentialStore,
      failureRetryIntervalMs: 50,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "取消续跑小说.txt"
      });
      const template = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: "取消续跑模板",
        fileName: "取消续跑.md",
        body: "记录取消续跑结果。"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: [template.id],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: false
      });
      const failedJob = await startJobAndWaitForTerminal(contract, handlers, job.id);
      expect(failedJob.status).toBe("failed");

      const retryEnabledJob = await contract.invoke(handlers, "jobs:updateRetryPolicy", {
        jobId: job.id,
        autoRetryOnFailure: true
      });
      expect(retryEnabledJob.progressText).toBe("任务失败，50ms 后自动续跑");
      const stoppedJob = requireJobDto(action === "pause"
        ? await contract.invoke(handlers, "jobs:pause", { jobId: job.id })
        : await contract.invoke(handlers, "jobs:updateRetryPolicy", {
            jobId: job.id,
            autoRetryOnFailure: false
          }));

      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(stoppedJob.status).toBe(action === "pause" ? "paused" : "failed");
      expect(stoppedJob.autoRetryOnFailure).toBe(action === "pause");
      expect(stoppedJob.progressText).toBe(action === "pause" ? "已暂停" : "任务失败");
      expect(mockServer.requests).toHaveLength(1);
    } finally {
      await mockServer.close();
    }
  }, 20000);

  it("stops the failed-job retry loop after the retry is accepted into the queue", async () => {
    const heldResponse = createDeferred<unknown>();
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-auto-retry-queued",
      respond: ({ requestIndex }) => {
        if (requestIndex === 0) {
          return createFatalStagedResponse();
        }
        if (requestIndex === 1) {
          return heldResponse.promise.then((body) => ({ body }));
        }
        return {
          body: createChatCompletionResponse({ content: "NO_UPDATE" })
        };
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-auto-retry-queued");
    const onJobUpdated = vi.fn();
    const handlers = createHandlers({
      credentialStore,
      onJobUpdated,
      failureRetryIntervalMs: 100,
      jobSchedulerDefaults: {
        maxConcurrentJobs: 1,
        maxConcurrentJobsPerBook: 1
      },
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const retryBook = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: await writeTempNovel(tempRoot, "auto-retry-queued.txt", 1),
        displayName: "续跑排队小说.txt"
      });
      const blockingBook = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: await writeTempNovel(tempRoot, "auto-retry-blocking.txt", 1),
        displayName: "占用槽位小说.txt"
      });
      const createInput = {
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 99,
        extractionChapterCount: 99,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      };
      const retryJob = await contract.invoke(handlers, "jobs:create", {
        ...createInput,
        autoRetryOnFailure: true,
        bookId: retryBook.bookId
      });
      const blockingJob = await contract.invoke(handlers, "jobs:create", {
        ...createInput,
        bookId: blockingBook.bookId
      });

      const failedJob = await startJobAndWaitForTerminal(contract, handlers, retryJob.id);
      expect(failedJob).toMatchObject({
        status: "failed",
        progressText: "任务失败，100ms 后自动续跑"
      });
      expect(mockServer.requests).toHaveLength(1);

      await expect(contract.invoke(handlers, "jobs:start", { jobId: blockingJob.id })).resolves.toMatchObject({
        id: blockingJob.id,
        status: "running"
      });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(2));

      await vi.waitFor(
        async () => {
          const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
          const queuedRetryJob = requireJobDto(runtime.jobs.find((runtimeJob) => runtimeJob.id === retryJob.id));
          expect(queuedRetryJob).toMatchObject({
            autoRetryOnFailure: true,
            isQueued: true,
            progressText: "等待可用运行槽",
            status: "failed"
          });
        },
        { timeout: 15_000 }
      );

      expect(onJobUpdated).toHaveBeenCalledWith(expect.objectContaining({
        id: retryJob.id, isQueued: true, progressText: "等待可用运行槽"
      }));
      for (const autoRetryOnFailure of [false, true]) {
        await expect(contract.invoke(handlers, "jobs:updateRetryPolicy", {
          jobId: retryJob.id, autoRetryOnFailure
        })).resolves.toMatchObject({ isQueued: true, progressText: "等待可用运行槽" });
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(mockServer.requests).toHaveLength(2);

      heldResponse.resolve(createChatCompletionResponse({ content: "NO_UPDATE" }));
      const completedBlockingJob = await waitForJobTerminal(contract, handlers, blockingJob.id);
      expect(completedBlockingJob.status).toBe("completed");
      await vi.waitFor(
        async () => {
          const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
          const completedRetryJob = requireJobDto(runtime.jobs.find((runtimeJob) => runtimeJob.id === retryJob.id));
          expect(completedRetryJob.status).toBe("completed");
        },
        { timeout: 15_000 }
      );
      expect(mockServer.requests).toHaveLength(3);
    } finally {
      heldResponse.resolve(createChatCompletionResponse({ content: "NO_UPDATE" }));
      await mockServer.close();
    }
  }, 20000);

  it("puts the full template only in the v2 System while keeping full bodies in rule snapshots", async () => {
    let createdJobId = "";
    const mockServer = await startMockOpenAiServer({
      respond: () => ({
        body: createChatCompletionResponse({ content: "NO_UPDATE" })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-profile-mock");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "凡人修仙传.txt"
      });
      const template = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: "压缩验证模板",
        fileName: "压缩验证.md",
        body: [
          "# 压缩验证模板",
          "状态：模板",
          "",
          "## 字段",
          "- 条目名称",
          "- 当前窗口证据",
          "- 首次出现章节",
          "- 与人物、势力、地点的关系",
          "- 已确认事实和原文未说明事项",
          "",
          "## 禁止事项",
          "- 禁止使用后续章节或全书先验。",
          "- 没有当前窗口证据时不得把模板示例或常识体系词写入正式报告。",
          "- 公开元数据只能写窗口编号、章节范围和章节名。",
          "",
          "## 示例",
          "示例事件链：韩立未来结丹成功。",
          "",
          "## 参考范围",
          "参考范围：全书后续情节。",
          "",
          "待补充：{{条目名称}}"
        ].join("\n")
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: [template.id],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 2,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });
      createdJobId = job.id;

      await expect(contract.invoke(handlers, "jobs:start", { jobId: job.id })).resolves.toMatchObject({
        id: job.id,
        status: "running"
      });
      await vi.waitFor(() => expect(mockServer.requests.length).toBeGreaterThanOrEqual(1));

      const firstRequest = mockServer.requests[0].body as { messages?: Array<{ content?: string; role?: string }> };
      const systemPrompt = firstRequest.messages?.find((message) => message.role === "system")?.content ?? "";
      const userPrompt = firstRequest.messages?.find((message) => message.role === "user")?.content ?? "";
      const requestPayload = JSON.parse(userPrompt) as { protocolVersion?: string };
      expect(requestPayload.protocolVersion).toBe("staged-prompt-v2");
      expect(systemPrompt).toContain(template.body);
      expect(systemPrompt.split(template.body).length - 1).toBe(1);
      expect(userPrompt).not.toContain(template.body);
      expect(userPrompt).not.toContain("promptProfile");
      expect(userPrompt).not.toContain("templateRules");
      expect(userPrompt).not.toContain("mergeRules");

      const rulesSnapshot = await fs.readFile(
        path.join(tempRoot, "projects", "project-a", "runs", job.id, "rules", "提取规则.md"),
        "utf8"
      );
      expect(rulesSnapshot).toContain("状态：模板");
      expect(rulesSnapshot).toContain("示例事件链：韩立未来结丹成功");
      expect(rulesSnapshot).toContain("参考范围：全书后续情节");
      expect(rulesSnapshot).toContain("{{条目名称}}");
    } finally {
      if (createdJobId) {
        await contract.invoke(handlers, "jobs:delete", { jobId: createdJobId, confirm: true }).catch(() => undefined);
      }
      await mockServer.close();
    }
  });

  it("writes canonical global template snapshots and migrates legacy undefined-field hashes", async () => {
    let createdJobId = "";
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-global-template-snapshot",
      respond: () => ({
        body: createChatCompletionResponse({ content: "NO_UPDATE" })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-global-template-snapshot");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });
    const legacyStableJson = (value: unknown): string => {
      if (Array.isArray(value)) {
        return `[${value.map(legacyStableJson).join(",")}]`;
      }
      if (value && typeof value === "object") {
        return `{${Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => `${JSON.stringify(key)}:${legacyStableJson(item)}`)
          .join(",")}}`;
      }
      return JSON.stringify(value) as string;
    };

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "全局模板快照验证.txt"
      });
      const template = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "global",
        name: "全局冻结模板",
        fileName: "全局冻结.md",
        body: "# 全局冻结模板\nGLOBAL_FROZEN_TEMPLATE"
      });
      expect(Object.hasOwn(template, "projectId")).toBe(false);

      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: [template.id],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 2,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });
      createdJobId = job.id;
      await startJobAndWaitForTerminal(contract, handlers, job.id);

      const snapshotPath = path.join(
        tempRoot,
        "projects",
        "project-a",
        "runs",
        job.id,
        "rules",
        "templates.snapshot.json"
      );
      const snapshot = JSON.parse(await fs.readFile(snapshotPath, "utf8")) as {
        version: number;
        promptContractVersion: string;
        templateContentHashes: Record<string, string>;
        templates: Array<Record<string, unknown>>;
        snapshotHash: string;
      };
      expect(Object.hasOwn(snapshot.templates[0]!, "projectId")).toBe(false);

      const legacyIdentity = {
        promptContractVersion: snapshot.promptContractVersion,
        templateContentHashes: snapshot.templateContentHashes,
        templates: snapshot.templates.map((item, index) =>
          index === 0 ? { ...item, projectId: undefined } : item
        )
      };
      const legacySnapshotHash = createHash("sha256")
        .update(legacyStableJson(legacyIdentity))
        .digest("hex");
      expect(snapshot.snapshotHash).not.toBe(legacySnapshotHash);

      await fs.writeFile(
        snapshotPath,
        `${JSON.stringify({ ...snapshot, snapshotHash: legacySnapshotHash }, null, 2)}\n`,
        "utf8"
      );
      await fs.rm(path.join(tempRoot, "projects", "project-a", "runs", job.id, "intermediate"), {
        recursive: true,
        force: true
      });

      await contract.invoke(handlers, "jobs:restart", { jobId: job.id });
      const restarted = await waitForJobTerminal(contract, handlers, job.id);
      expect(restarted.status).toBe("completed");
      const migratedSnapshot = JSON.parse(await fs.readFile(snapshotPath, "utf8")) as {
        snapshotHash: string;
      };
      expect(migratedSnapshot.snapshotHash).not.toBe(legacySnapshotHash);
      expect(mockServer.requests).toHaveLength(2);
    } finally {
      if (createdJobId) {
        await contract.invoke(handlers, "jobs:delete", { jobId: createdJobId, confirm: true }).catch(() => undefined);
      }
      await mockServer.close();
    }
  }, 20_000);

  it("restores from the exact frozen template and fails closed when a v2 sidecar is missing", async () => {
    let createdJobId = "";
    const frozenTemplateBody = "# 冻结模板\nFROZEN_TEMPLATE_BODY_ONLY\n末尾空白保留  ";
    const liveTemplateBody = "# 实时模板\nLIVE_TEMPLATE_BODY_MUST_NOT_APPEAR";
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-frozen-template-mock",
      respond: () => ({
        body: createChatCompletionResponse({ content: "NO_UPDATE" })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-frozen-template-mock");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "冻结模板恢复验证.txt"
      });
      const template = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: "冻结恢复模板",
        fileName: "冻结恢复.md",
        body: frozenTemplateBody
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: [template.id],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 2,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });
      createdJobId = job.id;

      await startJobAndWaitForTerminal(contract, handlers, job.id);
      expect(mockServer.requests).toHaveLength(1);
      const firstRequest = mockServer.requests[0]!.body as {
        messages?: Array<{ content?: string; role?: string }>;
      };
      const firstSystem = String(firstRequest.messages?.find((message) => message.role === "system")?.content ?? "");
      const firstUser = String(firstRequest.messages?.find((message) => message.role === "user")?.content ?? "");
      const firstSystemHash = createHash("sha256").update(firstSystem).digest("hex");
      expect(firstSystem.split(frozenTemplateBody).length - 1).toBe(1);
      expect(firstUser).not.toContain(frozenTemplateBody);

      // 强制重跑该窗口，避免已完成的中间产物短路模型调用；任务规则快照仍应保持不变。
      await fs.rm(path.join(tempRoot, "projects", "project-a", "runs", job.id, "intermediate"), {
        recursive: true,
        force: true
      });

      await contract.invoke(handlers, "templates:save", {
        templateId: template.id,
        projectId: "project-a",
        scope: "project",
        name: "冻结恢复模板",
        fileName: "冻结恢复.md",
        body: liveTemplateBody
      });
      await contract.invoke(handlers, "templates:delete", { templateId: template.id });
      await fs.rm(
        path.join(tempRoot, "projects", "project-a", "runs", job.id, "rules", "提取规则.md")
      );

      await contract.invoke(handlers, "jobs:restart", { jobId: job.id });
      await waitForJobTerminal(contract, handlers, job.id);
      expect(mockServer.requests).toHaveLength(2);
      const restartedRequest = mockServer.requests[1]!.body as {
        messages?: Array<{ content?: string; role?: string }>;
      };
      const restartedSystem = String(
        restartedRequest.messages?.find((message) => message.role === "system")?.content ?? ""
      );
      const restartedUser = String(
        restartedRequest.messages?.find((message) => message.role === "user")?.content ?? ""
      );
      expect(restartedSystem.split(frozenTemplateBody).length - 1).toBe(1);
      expect(restartedSystem).not.toContain(liveTemplateBody);
      expect(createHash("sha256").update(restartedSystem).digest("hex")).toBe(firstSystemHash);
      expect(restartedUser).not.toContain(frozenTemplateBody);
      expect(restartedUser).not.toContain(liveTemplateBody);
      expect(restartedUser).not.toContain("promptProfile");
      expect(restartedUser).not.toContain("templateRules");
      expect(restartedUser).not.toContain("mergeRules");

      const frozenTemplateSnapshot = JSON.parse(
        await fs.readFile(
          path.join(tempRoot, "projects", "project-a", "runs", job.id, "rules", "templates.snapshot.json"),
          "utf8"
        )
      ) as {
        promptContractVersion: string;
        templates: Array<{ body: string }>;
      };
      expect(frozenTemplateSnapshot.promptContractVersion).toBe("staged-prompt-v2");
      expect(frozenTemplateSnapshot.templates[0]?.body).toBe(frozenTemplateBody);
      const rebuiltRules = await fs.readFile(
        path.join(tempRoot, "projects", "project-a", "runs", job.id, "rules", "提取规则.md"),
        "utf8"
      );
      expect(rebuiltRules).toContain("FROZEN_TEMPLATE_BODY_ONLY");
      expect(rebuiltRules).not.toContain("LIVE_TEMPLATE_BODY_MUST_NOT_APPEAR");

      const runRulesPath = path.join(
        tempRoot,
        "projects",
        "project-a",
        "runs",
        job.id,
        "rules",
        "提取规则.md"
      );
      await fs.writeFile(
        runRulesPath,
        rebuiltRules.slice(0, rebuiltRules.indexOf("## 路由失败策略")),
        "utf8"
      );
      await fs.rm(path.join(tempRoot, "projects", "project-a", "runs", job.id, "intermediate"), {
        recursive: true,
        force: true
      });

      await contract.invoke(handlers, "jobs:restart", { jobId: job.id });
      const repairedRestart = await waitForJobTerminal(contract, handlers, job.id);
      expect(repairedRestart.status).toBe("completed");
      expect(mockServer.requests).toHaveLength(3);
      const repairedRequest = mockServer.requests[2]!.body as {
        messages?: Array<{ content?: string; role?: string }>;
      };
      const repairedSystem = String(
        repairedRequest.messages?.find((message) => message.role === "system")?.content ?? ""
      );
      expect(repairedSystem.split(frozenTemplateBody).length - 1).toBe(1);
      expect(await fs.readFile(runRulesPath, "utf8")).toContain("FROZEN_TEMPLATE_BODY_ONLY");

      const latestRulesPath = path.join(
        tempRoot,
        "projects",
        "project-a",
        "rules",
        "提取规则.md"
      );
      const latestRulesBeforeRejectedRestart = await fs.readFile(latestRulesPath, "utf8");
      await fs.rm(
        path.join(
          tempRoot,
          "projects",
          "project-a",
          "runs",
          job.id,
          "rules",
          "templates.snapshot.json"
        )
      );
      await fs.rm(path.join(tempRoot, "projects", "project-a", "runs", job.id, "intermediate"), {
        recursive: true,
        force: true
      });

      await contract.invoke(handlers, "jobs:restart", { jobId: job.id });
      const rejectedRestart = await waitForJobTerminal(contract, handlers, job.id);
      expect(rejectedRestart).toMatchObject({
        status: "failed",
        failureReason: expect.stringContaining("拒绝有损恢复")
      });
      expect(mockServer.requests).toHaveLength(3);
      expect(await fs.readFile(latestRulesPath, "utf8")).toBe(latestRulesBeforeRejectedRestart);
    } finally {
      if (createdJobId) {
        await contract.invoke(handlers, "jobs:delete", { jobId: createdJobId, confirm: true }).catch(() => undefined);
      }
      await mockServer.close();
    }
  }, 20_000);

  it("skips model calls for covered templates when skipAlreadyExtracted is enabled", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-coverage-mock",
      respond: () => ({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-coverage-mock");
    const novelPath = await writeTempNovel(tempRoot, "覆盖索引多窗口小说.txt", 9);
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "覆盖索引多窗口小说.txt"
      });
      const createJobInput = {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 9,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      };

      const firstJob = await contract.invoke(handlers, "jobs:create", createJobInput);
      await startJobAndWaitForTerminal(contract, handlers, firstJob.id);
      expect(mockServer.requests).toHaveLength(4);

      const readFileSpy = vi.spyOn(fs, "readFile");
      try {
        const secondJob = await contract.invoke(handlers, "jobs:create", createJobInput);
        const completedSecondJob = await startJobAndWaitForTerminal(contract, handlers, secondJob.id);
        expect(completedSecondJob).toMatchObject({
          status: "completed",
          progressText: "进度：4/4 模板窗口"
        });
        expect(mockServer.requests).toHaveLength(4);
        const coverageIndexReadCount = readFileSpy.mock.calls.filter(([filePath]) =>
          path.normalize(String(filePath)).endsWith(path.join("metadata", "coverage", "coverage-index.json"))
        ).length;
        expect(coverageIndexReadCount).toBe(1);

        const secondJobLog = await contract.invoke(handlers, "jobs:readLog", {
          jobId: secondJob.id
        });
        const simpleLogText = await fs.readFile(
          path.join(
            tempRoot,
            "projects",
            "project-a",
            (completedSecondJob.logFilePath ?? "").replace(/\.txt$/u, ".simple.txt")
          ),
          "utf8"
        );
        expect(secondJobLog.content).toContain("覆盖索引预检：4 个窗口，4 个已覆盖，0 个待处理");
        expect(secondJobLog.content.match(/覆盖索引预检：/gu)).toHaveLength(1);
        expect(secondJobLog.content).not.toContain("已经提取过，跳过");
        expect(simpleLogText).toContain("覆盖索引预检：4 个窗口，4 个已覆盖，0 个待处理");

        const batchLog = await readBatchLogTexts(secondJob.id);
        expect(batchLog.simpleText).toContain("窗口 1/4（window-0001.txt）已经提取过，跳过");
        expect(batchLog.simpleText).toContain("窗口 4/4（window-0004.txt）已经提取过，跳过");
        expect(batchLog.simpleText.match(/已经提取过，跳过/gu)).toHaveLength(4);
        expect(batchLog.fullText).toContain("[上下文][覆盖索引跳过窗口]");
      } finally {
        readFileSpy.mockRestore();
      }
    } finally {
      await mockServer.close();
    }
  });

  it("resumes interrupted persisted jobs with coverage skip even when the original job disabled skipping", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-resume-coverage",
      respond: () => ({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-resume-coverage");
    const novelPath = await writeTempNovel(tempRoot, "恢复跳过覆盖索引小说.txt", 9);
    const providerStore = createProviderStore(
      createProviderConfig({
        apiKeyRef,
        baseUrl: mockServer.baseUrl
      })
    );
    const handlers = createHandlers({ credentialStore, providerStore });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "恢复跳过覆盖索引小说.txt"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 9,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: false
      });

      await startJobAndWaitForTerminal(contract, handlers, job.id);
      expect(mockServer.requests).toHaveLength(4);

      const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
      const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
        jobs: ProjectRuntimeJobRecord[];
      };
      rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
        storedJob.id === job.id ? { ...storedJob, status: "running" } : storedJob
      );
      await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

      const restartedHandlers = createHandlers({ credentialStore, providerStore });
      const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
        projectId: "project-a"
      });
      expect(runtime.jobs).toEqual([
        expect.objectContaining({
          id: job.id,
          status: "paused"
        })
      ]);

      await contract.invoke(restartedHandlers, "jobs:resume", { jobId: job.id });
      const resumedJob = await waitForJobTerminal(contract, restartedHandlers, job.id);

      expect(resumedJob).toMatchObject({
        id: job.id,
        status: "completed",
        progressText: "进度：4/4 模板窗口"
      });
      expect(mockServer.requests).toHaveLength(4);
    } finally {
      await mockServer.close();
    }
  });

  it("keeps failed-job progress at the validated coverage baseline while a settled runtime resumes", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-failed-resume-progress",
      respond: () => ({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-failed-resume-progress");
    const novelPath = await writeTempNovel(tempRoot, "失败续跑进度小说.txt", 9);
    const providerStore = createProviderStore(
      createProviderConfig({
        apiKeyRef,
        baseUrl: mockServer.baseUrl
      })
    );
    const handlers = createHandlers({ credentialStore, providerStore });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "失败续跑进度小说.txt"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 9,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });

      await startJobAndWaitForTerminal(contract, handlers, job.id);
      expect(mockServer.requests).toHaveLength(4);

      const projectRoot = path.join(tempRoot, "projects", "project-a");
      const coveragePath = path.join(projectRoot, "metadata", "coverage", "coverage-index.json");
      const coverage = JSON.parse(await fs.readFile(coveragePath, "utf8")) as {
        records: unknown[];
      };
      expect(coverage.records).toHaveLength(4);
      coverage.records = coverage.records.slice(0, 1);
      await fs.writeFile(coveragePath, `${JSON.stringify(coverage, null, 2)}\n`, "utf8");

      const runtimePath = path.join(projectRoot, "state", "project-runtime.json");
      const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
        jobs: ProjectRuntimeJobRecord[];
      };
      rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
        storedJob.id === job.id
          ? {
              ...storedJob,
              status: "failed",
              progressText: "进度：1/4 模板窗口",
              progress: {
                completedWindowCount: 1,
                totalWindowCount: 4,
                skippedWindowCount: 0,
                executedWindowCount: 1
              },
              failureReason: "simulated settled failure"
            }
          : storedJob
      );
      await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

      const progressUpdates: number[] = [];
      const restartedHandlers = createHandlers({
        credentialStore,
        providerStore,
        onJobUpdated: (updatedJob: JobDto) => {
          if (updatedJob.id === job.id && updatedJob.progress) {
            progressUpdates.push(updatedJob.progress.completedWindowCount);
          }
        }
      });
      const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
        projectId: "project-a"
      });
      expect(runtime.jobs).toEqual([
        expect.objectContaining({
          id: job.id,
          status: "failed",
          progress: expect.objectContaining({ completedWindowCount: 1 })
        })
      ]);

      const resumed = requireJobDto(
        await contract.invoke(restartedHandlers, "jobs:resume", { jobId: job.id })
      );
      expect(resumed.progress?.completedWindowCount).toBeGreaterThanOrEqual(1);
      const completed = await waitForJobTerminal(contract, restartedHandlers, job.id);

      expect(completed).toMatchObject({
        status: "completed",
        progressText: "进度：4/4 模板窗口",
        progress: {
          completedWindowCount: 4,
          totalWindowCount: 4
        }
      });
      expect(progressUpdates.length).toBeGreaterThan(0);
      expect(Math.min(...progressUpdates)).toBe(1);
      expect(progressUpdates.every((completedWindowCount) => completedWindowCount >= 1)).toBe(true);
      expect(mockServer.requests).toHaveLength(4);
    } finally {
      await mockServer.close();
    }
  });

  it("pauses running jobs at a window boundary and resumes the active runtime", async () => {
    const firstWindowResponse = createDeferred<{
      body?: unknown;
      responseContent?: string;
      status?: number;
      totalTokens?: number;
      usage?: unknown;
    }>();
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-live-pause",
      respond: ({ requestIndex }) => {
        if (requestIndex === 0) {
          return firstWindowResponse.promise;
        }

        return {
          body: createChatCompletionResponse({
            content: "NO_UPDATE"
          })
        };
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-live-pause");
    const novelPath = await writeTempNovel(tempRoot, "运行中暂停小说.txt", 4);
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "运行中暂停小说.txt"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 4,
        overlapChapterCount: 0,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });

      await contract.invoke(handlers, "jobs:start", { jobId: job.id });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(1));

      const pauseRequestedJob = requireJobDto(
        await contract.invoke(handlers, "jobs:pause", { jobId: job.id })
      );
      expect(pauseRequestedJob).toMatchObject({
        id: job.id,
        status: "pause_requested",
        allowedActions: []
      });

      firstWindowResponse.resolve({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      });

      let pausedJob: JobDto | undefined;
      await vi.waitFor(
        async () => {
          const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
          pausedJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id);
          expect(pausedJob?.status).toBe("paused");
        },
        { timeout: 15_000 }
      );
      expect(pausedJob).toMatchObject({
        id: job.id,
        progressText: "进度：1/2 模板窗口",
        usage: {
          inputTokens: 11,
          outputTokens: 26,
          totalTokens: 37
        },
        allowedActions: ["resume", "restart", "delete"]
      });
      expect(mockServer.requests).toHaveLength(1);

      const resumedJob = requireJobDto(
        await contract.invoke(handlers, "jobs:resume", { jobId: job.id })
      );
      expect(resumedJob).toMatchObject({
        id: job.id,
        status: "running",
        allowedActions: ["pause"]
      });

      const completedJob = await waitForJobTerminal(contract, handlers, job.id);
      expect(completedJob).toMatchObject({
        id: job.id,
        status: "completed",
        progressText: "进度：2/2 模板窗口",
        usage: {
          inputTokens: 22,
          outputTokens: 52,
          totalTokens: 74
        }
      });
      expect(mockServer.requests).toHaveLength(2);
    } finally {
      firstWindowResponse.resolve({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      });
      await mockServer.close();
    }
  });

  it("loads persisted project runtime after handlers are recreated", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 2,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    const restartedHandlers = createHandlers();
    const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
      projectId: "project-a"
    });

    expect(runtime.books).toEqual([
      expect.objectContaining({
        bookId: book.bookId,
        displayName: "凡人修仙传.txt",
        fileName: path.basename(utf8FixturePath),
        chapterCount: book.chapterCount
      })
    ]);
    expect(runtime.jobs).toEqual([
      expect.objectContaining({
        id: job.id,
        bookId: book.bookId,
        status: "created",
        progressText: "进度：0/1 模板窗口"
      })
    ]);
  });

  it.each(["任务失败", "窗口 28/108"])(
    "normalizes stale failed-job progress after restart: %s",
    async (staleProgressText) => {
      vi.useFakeTimers();
      try {
        const contract = createIpcContract();
        const runtimeStore = createProjectRuntimeStoreFixture();
        const handlerOptions = {
          failureRetryIntervalMs: 5 * 60_000,
          projectRuntimeStoreFactory: () => runtimeStore
        };
        const handlers = createHandlers(handlerOptions);
        const book = await contract.invoke(handlers, "books:uploadTxt", {
          projectId: "project-a",
          filePath: utf8FixturePath,
          displayName: "自动续跑持久化小说.txt"
        });
        const job = await contract.invoke(handlers, "jobs:create", {
          bookId: book.bookId,
          templateIds: ["pill-analysis"],
          providerConfigId: "provider-1",
          modelId: "mock-model",
          autoRetryOnFailure: true,
          singleRunChapterCount: 2,
          extractionChapterCount: 2,
          overlapChapterCount: 1,
          templateBatchSize: 1,
          skipAlreadyExtracted: true
        });
        const storedJob = runtimeStore.readState().jobs.find((candidate) => candidate.id === job.id);
        expect(storedJob).toBeDefined();
        await runtimeStore.saveJob({
          ...(storedJob as ProjectRuntimeJobRecord),
          status: "failed",
          progressText: staleProgressText,
          failureReason: "旧版本持久化失败"
        });

        const restartedHandlers = createHandlers(handlerOptions);
        const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
          projectId: "project-a"
        });

        expect(runtime.jobs).toEqual([
          expect.objectContaining({
            id: job.id,
            status: "failed",
            autoRetryOnFailure: true,
            progressText: "任务失败，5 分钟后自动续跑"
          })
        ]);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("loads persisted jobs when their selected project template was deleted later", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const template = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "临时项目模板",
      fileName: "temporary-project-template.md",
      body: "# 临时项目模板\n只用于旧任务兼容性测试。"
    });
    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: [template.id],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 2,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    await contract.invoke(handlers, "templates:delete", {
      templateId: template.id
    });

    const restartedHandlers = createHandlers();
    const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
      projectId: "project-a"
    });

    expect(runtime.jobs).toEqual([
      expect.objectContaining({
        id: job.id,
        inputSummary: expect.objectContaining({
          bookDisplayName: "凡人修仙传.txt",
          modelId: "mock-model",
          templateNames: []
        })
      })
    ]);
  });

  it("recovers running persisted jobs as paused and can resume them", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-resume-persisted",
      respond: () => ({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-resume-persisted");
    const providerStore = createProviderStore(
      createProviderConfig({
        apiKeyRef,
        baseUrl: mockServer.baseUrl
      })
    );
    const handlers = createHandlers({ credentialStore, providerStore });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "凡人修仙传.txt"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 2,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });
      const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
      const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as { jobs: Array<{ id: string; status: string }> };
      rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
        storedJob.id === job.id ? { ...storedJob, status: "running" } : storedJob
      );
      await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

      const restartedHandlers = createHandlers({ credentialStore, providerStore });
      const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
        projectId: "project-a"
      });
      expect(runtime.jobs).toEqual([
        expect.objectContaining({
          id: job.id,
          status: "paused",
          allowedActions: ["resume", "restart", "delete"]
        })
      ]);

      await contract.invoke(restartedHandlers, "jobs:resume", { jobId: job.id });
      const resumedJob = await waitForJobTerminal(contract, restartedHandlers, job.id);
      expect(resumedJob).toMatchObject({
        id: job.id,
        status: "completed",
        progressText: "进度：1/1 模板窗口"
      });
      expect(mockServer.requests).toHaveLength(1);
    } finally {
      await mockServer.close();
    }
  });

  it("starts a new active segment on resume while preserving failed-run elapsed time", async () => {
    const resumeStartedAt = "2026-07-02T12:00:00.000Z";
    let now = "2026-07-02T10:00:00.000Z";
    const updatedJobs: JobDto[] = [];
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-resume-timer",
      respond: () => ({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-resume-timer");
    const providerStore = createProviderStore(
      createProviderConfig({
        apiKeyRef,
        baseUrl: mockServer.baseUrl
      })
    );
    const clock = { now: () => now };
    const handlers = createHandlers({ credentialStore, providerStore, clock });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "凡人修仙传.txt"
      });
      const job = requireJobDto(
        await contract.invoke(handlers, "jobs:create", {
          bookId: book.bookId,
          templateIds: ["pill-analysis"],
          providerConfigId: "provider-1",
          modelId: "mock-model",
          singleRunChapterCount: 2,
          extractionChapterCount: 2,
          overlapChapterCount: 1,
          templateBatchSize: 1,
          skipAlreadyExtracted: true
        })
      );
      const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
      const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
        jobs: ProjectRuntimeJobRecord[];
      };
      rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
        storedJob.id === job.id
          ? {
              ...storedJob,
              status: "failed",
              progressText: "任务失败",
              failureReason: "mock failure",
              progress: {
                completedWindowCount: 0,
                totalWindowCount: 1
              },
              timing: {
                startedAt: "2026-07-02T10:00:00.000Z",
                completedAt: "2026-07-02T10:05:00.000Z",
                estimatedTotalMs: 300000
              }
            }
          : storedJob
      );
      await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

      now = resumeStartedAt;
      const restartedHandlers = createHandlers({
        credentialStore,
        providerStore,
        clock,
        onJobUpdated: (updatedJob: JobDto) => updatedJobs.push(updatedJob)
      });
      await contract.invoke(restartedHandlers, "projectRuntime:get", {
        projectId: "project-a"
      });

      await contract.invoke(restartedHandlers, "jobs:resume", { jobId: job.id });

      const completedJob = await waitForJobTerminal(contract, restartedHandlers, job.id);
      expect(completedJob.status).toBe("completed");

      const runningJob = updatedJobs.find((updatedJob) => updatedJob.status === "running");
      expect(runningJob?.timing).toMatchObject({
        startedAt: resumeStartedAt,
        elapsedMs: 300000
      });
    } finally {
      await mockServer.close();
    }
  });

  it("reports unknown estimate state for failed jobs with stale remaining estimates", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const job = requireJobDto(
      await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      })
    );
    const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
    const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
      storedJob.id === job.id
        ? {
            ...storedJob,
            status: "failed",
            progressText: "进度：1/2 模板窗口",
            failureReason: "mock failure",
            progress: {
              completedWindowCount: 1,
              totalWindowCount: 2
            },
            timing: {
              startedAt: "2026-07-02T10:00:00.000Z",
              completedAt: "2026-07-02T10:03:00.000Z",
              estimatedTotalMs: 420000
            }
          }
        : storedJob
    );
    await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

    const restartedHandlers = createHandlers();
    const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
      projectId: "project-a"
    });
    const failedJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id);

    expect(failedJob?.timing).toMatchObject({
      startedAt: "2026-07-02T10:00:00.000Z",
      completedAt: "2026-07-02T10:03:00.000Z",
      estimatedTotalMs: 420000,
      estimateState: "unknown"
    });
    expect(failedJob?.timing?.estimateState).not.toBe("available");
  });

  it("preserves stale total estimates for persisted failed jobs that finished all windows", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const novelPath = await writeTempNovel(tempRoot, "满进度失败小说.txt", 9);

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: novelPath,
      displayName: "满进度失败小说.txt"
    });
    const job = requireJobDto(
      await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 9,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      })
    );
    const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
    const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
      storedJob.id === job.id
        ? {
            ...storedJob,
            status: "failed",
            progressText: "进度：4/4 模板窗口",
            failureReason: "mock failure after all windows completed",
            progress: {
              completedWindowCount: 4,
              totalWindowCount: 4
            },
            timing: {
              startedAt: "2026-07-02T10:00:00.000Z",
              completedAt: "2026-07-02T10:04:00.000Z",
              estimatedTotalMs: 420000
            }
          }
        : storedJob
    );
    await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

    const restartedHandlers = createHandlers();
    const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
      projectId: "project-a"
    });
    const failedJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id);

    expect(failedJob?.timing).toMatchObject({
      startedAt: "2026-07-02T10:00:00.000Z",
      completedAt: "2026-07-02T10:04:00.000Z",
      estimatedTotalMs: 420000,
      estimateState: "unknown"
    });
  });

  it("preserves runtime total estimate for completed jobs with skipped windows", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const novelPath = await writeTempNovel(tempRoot, "半跳过完成小说.txt", 10);

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: novelPath,
      displayName: "半跳过完成小说.txt"
    });
    const job = requireJobDto(
      await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 1,
        extractionChapterCount: 10,
        overlapChapterCount: 0,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      })
    );
    const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
    const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
      storedJob.id === job.id
        ? {
            ...storedJob,
            status: "completed",
            progressText: "进度：10/10 模板窗口",
            progress: {
              completedWindowCount: 10,
              totalWindowCount: 10,
              skippedWindowCount: 5,
              executedWindowCount: 5
            },
            timing: {
              startedAt: "2026-07-02T10:00:00.000Z",
              completedAt: "2026-07-02T10:20:00.000Z",
              effectiveTotalWindowCount: 5,
              executedWindowElapsedMs: 900000,
              estimatedTotalMs: 900000
            }
          }
        : storedJob
    );
    await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

    const restartedHandlers = createHandlers();
    const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
      projectId: "project-a"
    });
    const completedJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id);

    expect(completedJob?.timing).toMatchObject({
      startedAt: "2026-07-02T10:00:00.000Z",
      completedAt: "2026-07-02T10:20:00.000Z",
      elapsedMs: 1200000,
      estimatedTotalMs: 900000,
      estimateState: "available"
    });
  });

  it("keeps zero total estimate for completed jobs when all windows were skipped", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const novelPath = await writeTempNovel(tempRoot, "全跳过完成小说.txt", 10);

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: novelPath,
      displayName: "全跳过完成小说.txt"
    });
    const job = requireJobDto(
      await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 1,
        extractionChapterCount: 10,
        overlapChapterCount: 0,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      })
    );
    const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
    const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
      storedJob.id === job.id
        ? {
            ...storedJob,
            status: "completed",
            progressText: "进度：10/10 模板窗口",
            progress: {
              completedWindowCount: 10,
              totalWindowCount: 10,
              skippedWindowCount: 10,
              executedWindowCount: 0
            },
            timing: {
              startedAt: "2026-07-02T10:00:00.000Z",
              completedAt: "2026-07-02T10:20:00.000Z",
              effectiveTotalWindowCount: 0,
              executedWindowElapsedMs: 0,
              estimatedTotalMs: 0
            }
          }
        : storedJob
    );
    await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

    const restartedHandlers = createHandlers();
    const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
      projectId: "project-a"
    });
    const completedJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id);

    expect(completedJob?.timing).toMatchObject({
      startedAt: "2026-07-02T10:00:00.000Z",
      completedAt: "2026-07-02T10:20:00.000Z",
      elapsedMs: 1200000,
      estimatedTotalMs: 0,
      estimateState: "available"
    });
  });

  it("preserves runtime total estimate for persisted completed jobs that finished all windows", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const novelPath = await writeTempNovel(tempRoot, "六章完成小说.txt", 6);

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: novelPath,
      displayName: "六章完成小说.txt"
    });
    const job = requireJobDto(
      await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 1,
        extractionChapterCount: 6,
        overlapChapterCount: 0,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      })
    );
    const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
    const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
      storedJob.id === job.id
        ? {
            ...storedJob,
            status: "completed",
            progressText: "进度：6/6 模板窗口",
            progress: {
              completedWindowCount: 6,
              totalWindowCount: 6
            },
            timing: {
              startedAt: "2026-07-02T10:00:00.000Z",
              completedAt: "2026-07-02T10:06:00.000Z",
              estimatedTotalMs: 420000
            }
          }
        : storedJob
    );
    await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

    const restartedHandlers = createHandlers();
    const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
      projectId: "project-a"
    });
    const completedJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id);

    expect(completedJob?.timing).toMatchObject({
      startedAt: "2026-07-02T10:00:00.000Z",
      completedAt: "2026-07-02T10:06:00.000Z",
      elapsedMs: 360000,
      estimatedTotalMs: 420000,
      estimateState: "available"
    });
  });

  it("restarts paused jobs without re-requesting already extracted staged coverage", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-restart-persisted",
      respond: () => ({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-restart-persisted");
    const providerStore = createProviderStore(
      createProviderConfig({
        apiKeyRef,
        baseUrl: mockServer.baseUrl
      })
    );
    const handlers = createHandlers({ credentialStore, providerStore });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "凡人修仙传.txt"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 2,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });
      await startJobAndWaitForTerminal(contract, handlers, job.id);
      expect(mockServer.requests).toHaveLength(1);

      const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
      const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as { jobs: Array<{ id: string; status: string }> };
      rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
        storedJob.id === job.id ? { ...storedJob, status: "paused" } : storedJob
      );
      await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

      const restartedHandlers = createHandlers({ credentialStore, providerStore });
      await contract.invoke(restartedHandlers, "projectRuntime:get", { projectId: "project-a" });
      await contract.invoke(restartedHandlers, "jobs:restart", { jobId: job.id });
      const restartedJob = await waitForJobTerminal(contract, restartedHandlers, job.id);

      expect(restartedJob).toMatchObject({
        id: job.id,
        status: "completed",
        usage: {
          inputTokens: 11,
          outputTokens: 26,
          totalTokens: 37
        },
        tokenText: "Token 37 / 缓存命中率 0.00%"
      });
      expect(mockServer.requests).toHaveLength(1);
    } finally {
      await mockServer.close();
    }
  });

  it("opens the final report directory for a job output directory request", async () => {
    const contract = createIpcContract();
    const openPath = vi.fn().mockResolvedValue("");
    const handlers = createHandlers({ shell: { openPath } });
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 2,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    await contract.invoke(handlers, "jobs:openOutputDirectory", { jobId: job.id });

    expect(openPath).toHaveBeenCalledWith(
      path.join(tempRoot, "projects", "project-a", "assets", "books", book.bookId, "reports")
    );
  });

  it("surfaces shell failures when opening a job output directory", async () => {
    const contract = createIpcContract();
    const openPath = vi.fn().mockResolvedValue("无法打开目录");
    const handlers = createHandlers({ shell: { openPath } });
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 2,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    await expect(
      contract.invoke(handlers, "jobs:openOutputDirectory", { jobId: job.id })
    ).rejects.toThrow("无法打开目录");
  });

  it("marks the output directory as available while a job is running", async () => {
    const contract = createIpcContract();
    const runtimeStore = createProjectRuntimeStoreFixture();
    const handlers = createHandlers({
      projectRuntimeStoreFactory: () => runtimeStore
    });
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "运行中小说.txt"
    });
    const pendingJob = requireJobDto(
      await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 2,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      })
    );
    expect(pendingJob.output?.canOpenOutputDirectory).toBe(false);

    const persistedRuntime = runtimeStore.readState();
    runtimeStore.load = async () => ({
      ...persistedRuntime,
      jobs: persistedRuntime.jobs.map((job) =>
        job.id === pendingJob.id ? { ...job, status: "running" } : job
      )
    });

    const runtime = await contract.invoke(handlers, "projectRuntime:get", {
      projectId: "project-a"
    });

    expect(runtime.jobs.find((job) => job.id === pendingJob.id)?.output).toEqual({
      outputDirectoryLabel: "运行中小说.txt",
      canOpenOutputDirectory: true
    });
  });

  it("creates jobs with structured planned window progress instead of chapter count", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const novelPath = await writeTempNovel(tempRoot, "九章小说.txt", 9);

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: novelPath,
      displayName: "九章小说.txt"
    });
    const job = requireJobDto(
      await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 3,
        extractionChapterCount: 9,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      })
    );

    expect(job).toMatchObject({
      progressText: "进度：0/4 模板窗口",
      progress: {
        completedWindowCount: 0,
        totalWindowCount: 4,
        percent: 0
      },
      tokenText: "Token 0 / 缓存命中率 0.00%"
    });
  });

  it("persists the staged-card flow version when creating a new job", async () => {
    const contract = createIpcContract();
    const runtimeStore = createProjectRuntimeStoreFixture();
    const handlers = createHandlers({
      projectRuntimeStoreFactory: () => runtimeStore
    });
    const novelPath = await writeTempNovel(tempRoot, "流程版本小说.txt", 1);
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: novelPath,
      displayName: "流程版本小说.txt"
    });

    await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 1,
      extractionChapterCount: 1,
      overlapChapterCount: 0,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    expect(runtimeStore.readState().jobs).toEqual([
      expect.objectContaining({ flowVersion: "staged-card-v1" })
    ]);
  });

  it("updates completed window progress and usage cache hit text while jobs run", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-usage-cache",
      respond: () => ({
        body: createChatCompletionResponse({
          content: "NO_UPDATE",
          usage: {
            prompt_tokens: 80,
            completion_tokens: 20,
            total_tokens: 100,
            prompt_cache_hit_tokens: 60,
            prompt_cache_miss_tokens: 20
          }
        })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-usage-cache");
    const pushedJobs: JobDto[] = [];
    const handlers = createHandlers({
      credentialStore,
      onJobUpdated: (job: JobDto) => {
        pushedJobs.push(job);
      },
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });
    const novelPath = await writeTempNovel(tempRoot, "九章运行小说.txt", 9);

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "九章运行小说.txt"
      });
      const job = requireJobDto(
        await contract.invoke(handlers, "jobs:create", {
          bookId: book.bookId,
          templateIds: ["pill-analysis"],
          providerConfigId: "provider-1",
          modelId: "mock-model",
          singleRunChapterCount: 3,
          extractionChapterCount: 9,
          overlapChapterCount: 1,
          templateBatchSize: 1,
          skipAlreadyExtracted: true
        })
      );

      const completedJob = await startJobAndWaitForTerminal(contract, handlers, job.id);

      expect(completedJob).toMatchObject({
        status: "completed",
        progressText: "进度：4/4 模板窗口",
        tokenText: "Token 400 / 缓存命中率 75.00%",
        progress: {
          completedWindowCount: 4,
          totalWindowCount: 4,
          percent: 100
        },
        timing: {
          startedAt: expect.any(String),
          completedAt: expect.any(String),
          elapsedMs: expect.any(Number),
          estimatedTotalMs: expect.any(Number),
          estimateState: "available"
        },
        output: {
          outputDirectoryLabel: "九章运行小说.txt",
          canOpenOutputDirectory: true
        },
        inputSummary: {
          bookDisplayName: "九章运行小说.txt",
          templateNames: expect.arrayContaining([expect.any(String)]),
          modelId: "mock-model"
        }
      });
      expect(completedJob.timing?.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(pushedJobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: job.id,
            status: "running",
            progressText: "进度：1/4 模板窗口",
            tokenText: "Token 100 / 缓存命中率 75.00%",
            logFilePath: expect.stringContaining("runs/job-"),
            progress: {
              completedWindowCount: 1,
              totalWindowCount: 4,
              percent: 25
            },
            timing: expect.objectContaining({
              startedAt: expect.any(String),
              estimateState: "available"
            }),
            inputSummary: expect.objectContaining({
              bookDisplayName: "九章运行小说.txt",
              templateNames: expect.arrayContaining([expect.any(String)]),
              modelId: "mock-model"
            })
          }),
          expect.objectContaining({
            id: job.id,
            status: "completed",
            progressText: "进度：4/4 模板窗口",
            tokenText: "Token 400 / 缓存命中率 75.00%",
            progress: {
              completedWindowCount: 4,
              totalWindowCount: 4,
              percent: 100
            },
            output: {
              outputDirectoryLabel: "九章运行小说.txt",
              canOpenOutputDirectory: true
            }
          })
        ])
      );
    } finally {
      await mockServer.close();
    }
  });

  it("notifies initial running jobs with seeded total timing before the first window completes", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-initial-running-timing",
      respond: () => ({
        body: createChatCompletionResponse({
          content: "NO_UPDATE",
          usage: {
            prompt_tokens: 80,
            completion_tokens: 20,
            total_tokens: 100,
            prompt_cache_hit_tokens: 60,
            prompt_cache_miss_tokens: 20
          }
        })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-initial-running-timing");
    const pushedJobs: JobDto[] = [];
    const handlers = createHandlers({
      credentialStore,
      estimateRandom: () => 0.375,
      onJobUpdated: (job: JobDto) => {
        pushedJobs.push(job);
      },
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });
    const novelPath = await writeTempNovel(tempRoot, "首条运行通知小说.txt", 9);

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "首条运行通知小说.txt"
      });
      const job = requireJobDto(
        await contract.invoke(handlers, "jobs:create", {
          bookId: book.bookId,
          templateIds: ["pill-analysis"],
          providerConfigId: "provider-1",
          modelId: "mock-model",
          singleRunChapterCount: 3,
          extractionChapterCount: 9,
          overlapChapterCount: 1,
          templateBatchSize: 1,
          skipAlreadyExtracted: true
        })
      );

      const completedJob = await startJobAndWaitForTerminal(contract, handlers, job.id);
      expect(completedJob.status).toBe("completed");

      const initialRunningJob = pushedJobs.find(
        (pushedJob) => pushedJob.id === job.id && pushedJob.status === "running"
      );
      expect(initialRunningJob).toMatchObject({
        progressText: "进度：0/4 模板窗口",
        progress: {
          completedWindowCount: 0,
          totalWindowCount: 4,
          percent: 0
        },
        timing: {
          startedAt: fixedNow,
          elapsedMs: 0,
          estimatedTotalMs: 405000,
          estimateState: "available"
        }
      });
      expect(initialRunningJob?.timing?.estimatedRemainingMs).toBeUndefined();
    } finally {
      await mockServer.close();
    }
  });

  it("resets stale full progress on the first running restart notification", async () => {
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-restart-stale-progress",
      respond: () => ({
        body: createChatCompletionResponse({
          content: "NO_UPDATE"
        })
      })
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-restart-stale-progress");
    const providerStore = createProviderStore(
      createProviderConfig({
        apiKeyRef,
        baseUrl: mockServer.baseUrl
      })
    );
    const handlers = createHandlers({ credentialStore, providerStore });
    const novelPath = await writeTempNovel(tempRoot, "重启满进度小说.txt", 9);

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "重启满进度小说.txt"
      });
      const job = requireJobDto(
        await contract.invoke(handlers, "jobs:create", {
          bookId: book.bookId,
          templateIds: ["pill-analysis"],
          providerConfigId: "provider-1",
          modelId: "mock-model",
          singleRunChapterCount: 3,
          extractionChapterCount: 9,
          overlapChapterCount: 1,
          templateBatchSize: 1,
          skipAlreadyExtracted: true
        })
      );
      const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
      const rawRuntime = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
        jobs: ProjectRuntimeJobRecord[];
      };
      rawRuntime.jobs = rawRuntime.jobs.map((storedJob) =>
        storedJob.id === job.id
          ? {
              ...storedJob,
              status: "failed",
              progressText: "进度：4/4 模板窗口",
              failureReason: "mock failure after completing all windows",
              progress: {
                completedWindowCount: 4,
                totalWindowCount: 4
              },
              timing: {
                startedAt: "2026-07-02T10:00:00.000Z",
                completedAt: "2026-07-02T10:04:00.000Z",
                estimatedTotalMs: 420000
              }
            }
          : storedJob
      );
      await fs.writeFile(runtimePath, `${JSON.stringify(rawRuntime, null, 2)}\n`, "utf8");

      const pushedJobs: JobDto[] = [];
      const restartedHandlers = createHandlers({
        credentialStore,
        estimateRandom: () => 0.375,
        onJobUpdated: (updatedJob: JobDto) => {
          pushedJobs.push(updatedJob);
        },
        providerStore
      });
      await contract.invoke(restartedHandlers, "projectRuntime:get", { projectId: "project-a" });

      await contract.invoke(restartedHandlers, "jobs:restart", { jobId: job.id });

      const completedJob = await waitForJobTerminal(contract, restartedHandlers, job.id);
      expect(completedJob.status).toBe("completed");

      const initialRunningJob = pushedJobs.find(
        (pushedJob) => pushedJob.id === job.id && pushedJob.status === "running"
      );
      expect(initialRunningJob).toMatchObject({
        progressText: "进度：0/4 模板窗口",
        progress: {
          completedWindowCount: 0,
          totalWindowCount: 4,
          percent: 0
        },
        timing: {
          startedAt: fixedNow,
          elapsedMs: 240000,
          estimatedTotalMs: 405000,
          estimateState: "available"
        }
      });
      expect(initialRunningJob?.timing?.estimatedRemainingMs).toBeUndefined();
    } finally {
      await mockServer.close();
    }
  });

  it("persists created projects across handler instances in the same workspace", async () => {
    const contract = createIpcContract();
    const firstHandlers = createHandlers();

    const createdProject = await contract.invoke(firstHandlers, "project:create", {
      displayName: "仙途资料"
    });

    const reopenedHandlers = createHandlers();
    const projects = await contract.invoke(reopenedHandlers, "project:list");

    expect(projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: createdProject.id,
          displayName: "仙途资料",
          slug: createdProject.slug
        })
      ])
    );
  });

  it("creates distinct project ids across handler instances in the same workspace", async () => {
    const contract = createIpcContract();
    const firstHandlers = createHandlers();
    const firstProject = await contract.invoke(firstHandlers, "project:create", {
      displayName: "仙途资料"
    });

    const restartedHandlers = createHandlers();
    const secondProject = await contract.invoke(restartedHandlers, "project:create", {
      displayName: "网文"
    });
    const projects = await contract.invoke(restartedHandlers, "project:list");

    expect(secondProject.id).not.toBe(firstProject.id);
    expect(projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: firstProject.id, displayName: "仙途资料" }),
        expect.objectContaining({ id: secondProject.id, displayName: "网文" })
      ])
    );
  });

  it("rejects jobs:create payloads missing required extraction boundary fields", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const validPayload: CreateJobDto = {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 3,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    };
    const { overlapChapterCount: _overlapChapterCount, ...missingOverlap } = validPayload;
    const { templateBatchSize: _templateBatchSize, ...missingTemplateBatchSize } = validPayload;
    const { skipAlreadyExtracted: _skipAlreadyExtracted, ...missingSkip } = validPayload;

    await expect(
      contract.invoke(handlers, "jobs:create", missingOverlap as unknown as CreateJobDto)
    ).rejects.toThrow(/重叠章节数/);
    await expect(
      contract.invoke(handlers, "jobs:create", missingTemplateBatchSize as unknown as CreateJobDto)
    ).rejects.toThrow(/单批次模板数/);
    await expect(
      contract.invoke(handlers, "jobs:create", missingSkip as unknown as CreateJobDto)
    ).rejects.toThrow(/跳过已提取/);

    const job = await contract.invoke(handlers, "jobs:create", validPayload);
    expect(job.id).toBe("job-1");

    const runtimePath = path.join(tempRoot, "projects", "project-a", "state", "project-runtime.json");
    const persisted = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
      jobs: Array<{ promptContractVersion?: string }>;
    };
    expect(persisted.jobs[0]?.promptContractVersion).toBe("staged-prompt-v2");

    await contract.invoke(handlers, "jobs:updateRetryPolicy", {
      jobId: job.id,
      autoRetryOnFailure: true
    });
    const afterRetryPolicyUpdate = JSON.parse(await fs.readFile(runtimePath, "utf8")) as {
      jobs: Array<{ promptContractVersion?: string }>;
    };
    expect(afterRetryPolicyUpdate.jobs[0]?.promptContractVersion).toBe("staged-prompt-v2");
  });

  it("does not reuse an existing run directory when handlers are recreated", async () => {
    const contract = createIpcContract();
    const firstHandlers = createHandlers();
    const project = await contract.invoke(firstHandlers, "project:create", {
      displayName: "仙途资料"
    });
    const projectRoot = path.join(tempRoot, "projects", project.slug);
    await fs.mkdir(path.join(projectRoot, "runs", "job-1", "rules"), { recursive: true });
    await fs.writeFile(
      path.join(projectRoot, "runs", "job-1", "rules", "提取规则.md"),
      "# 旧任务规则\n\n> 书籍 ID：book-old\n",
      "utf8"
    );

    const restartedHandlers = createHandlers();
    const book = await contract.invoke(restartedHandlers, "books:uploadTxt", {
      projectId: project.id,
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });

    const job = await contract.invoke(restartedHandlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 3,
      extractionChapterCount: 3,
      overlapChapterCount: 0,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    expect(job.id).toBe("job-2");
  });

  it("rejects jobs:create payloads with illegal cross-field extraction parameters", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const validPayload: CreateJobDto = {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 3,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    };

    await expect(
      contract.invoke(handlers, "jobs:create", {
        ...validPayload,
        singleRunChapterCount: 5,
        extractionChapterCount: 3
      })
    ).rejects.toThrow(/提取章节数/);
    await expect(
      contract.invoke(handlers, "jobs:create", {
        ...validPayload,
        overlapChapterCount: 2
      })
    ).rejects.toThrow(/重叠章节数/);

    const job = await contract.invoke(handlers, "jobs:create", validPayload);
    expect(job.id).toBe("job-1");
  });

  it("deletes all selected-book report files, records, and coverage through IPC", async () => {
    const contract = createIpcContract();
    const project: Project = {
      id: "project-a",
      displayName: "仙途资料",
      slug: "xian-tu",
      rootPath: path.join(tempRoot, "projects", "project-a"),
      createdAt: fixedNow
    };
    const runtimeStore = createProjectRuntimeStoreFixture();
    await fs.mkdir(project.rootPath, { recursive: true });
    const handlers = createHandlers({
      projectRuntimeStoreFactory: () => runtimeStore,
      projectStore: {
        async createProject() {
          return project;
        },
        async ensureProject() {
          return project;
        },
        async getProject() {
          return project;
        },
        async listProjects() {
          return [project];
        }
      }
    });
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: project.id,
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const report: ReportAsset = {
      id: "report-1",
      bookId: book.bookId,
      fileName: "人物分析.md",
      displayName: "人物分析",
      reportKind: "template-output",
      relativePath: `assets/books/${book.bookId}/reports/人物分析.md`,
      byteSize: 12,
      createdAt: fixedNow,
      updatedAt: fixedNow
    };
    const reportPath = path.join(project.rootPath, report.relativePath);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "# 人物分析", "utf8");
    await runtimeStore.saveReport({ report, path: reportPath });
    const coverage = await loadReportCoverageIndex({
      projectRoot: project.rootPath,
      relativePath: getDefaultConfig().coverageIndexDefaults.relativePath,
      corruptionStrategy: "fail"
    });
    coverage.recordCovered({
      bookId: book.bookId,
      templateId: "template-1",
      outputFileName: report.fileName,
      templateHash: "template-hash",
      windowHash: "window-hash",
      rulesSemanticHash: "rules-hash",
      submittedChapterRange: "1-2",
      status: "written",
      updatedAt: fixedNow
    });
    await coverage.save();
    await contract.invoke(handlers, "projectRuntime:get", { projectId: project.id });

    await expect(
      contract.invoke(handlers, "books:deleteReports", { bookId: book.bookId, confirm: true })
    ).resolves.toEqual({ deletedReportCount: 1, deletedFileCount: 1 });

    await expect(contract.invoke(handlers, "books:listReports", { bookId: book.bookId })).resolves.toEqual([]);
    await expect(fs.readdir(path.dirname(reportPath))).resolves.toEqual([]);
    expect(runtimeStore.readState().reports).toEqual([]);
    const reloadedCoverage = await loadReportCoverageIndex({
      projectRoot: project.rootPath,
      relativePath: getDefaultConfig().coverageIndexDefaults.relativePath,
      corruptionStrategy: "fail"
    });
    expect(reloadedCoverage.records()).toEqual([]);
  });

  it("deletes an uploaded book, its jobs, and its asset directory through IPC", async () => {
    const contract = createIpcContract();
    const project: Project = {
      id: "project-a",
      displayName: "仙途资料",
      slug: "xian-tu",
      rootPath: path.join(tempRoot, "projects", "project-a"),
      createdAt: fixedNow
    };
    const runtimeStore = createProjectRuntimeStoreFixture();
    await fs.mkdir(project.rootPath, { recursive: true });
    const handlers = createHandlers({
      projectRuntimeStoreFactory: () => runtimeStore,
      projectStore: {
        async createProject() {
          return project;
        },
        async ensureProject() {
          return project;
        },
        async getProject() {
          return project;
        },
        async listProjects() {
          return [project];
        }
      }
    });
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: project.id,
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 1,
      extractionChapterCount: 1,
      overlapChapterCount: 0,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });
    const bookAssetRoot = path.join(project.rootPath, "assets", "books", book.bookId);

    await expect(
      contract.invoke(handlers, "books:delete", { bookId: book.bookId, confirm: true })
    ).resolves.toEqual({ deletedJobCount: 1, deletedReportCount: 0 });

    await expect(fs.stat(bookAssetRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(runtimeStore.readState()).toMatchObject({ books: [], jobs: [], reports: [] });
    await expect(
      contract.invoke(handlers, "projectRuntime:get", { projectId: project.id })
    ).resolves.toEqual({ books: [], jobs: [], extractedTemplateCountByBookId: {} });
  });

  it("reuses the active run when the same job is started concurrently", async () => {
    const mockServer = await startMockOpenAiServer({
      respond: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return {};
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-p0-mock");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "凡人修仙传.txt"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });

      const firstStart = contract.invoke(handlers, "jobs:start", { jobId: job.id });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const secondStart = contract.invoke(handlers, "jobs:start", { jobId: job.id });
      const startResults = await Promise.all([firstStart, secondStart]);
      await waitForJobTerminal(contract, handlers, job.id);
      const reports = await contract.invoke(handlers, "books:listReports", { bookId: book.bookId });
      const reportFiles = reports.map((report) => report.fileName).sort();
      const runningStartResults = startResults.map((result) => {
        if (!result) {
          throw new Error("jobs:start returned no job dto");
        }
        return result;
      });

      expect(runningStartResults.map((result) => result.status)).toEqual(["running", "running"]);
      expect(mockServer.requests).toHaveLength(2);
      expect(reportFiles).toEqual([]);
    } finally {
      await mockServer.close();
    }
  });

  it("reuses an existing rules snapshot when the same job is started again", async () => {
    const mockServer = await startMockOpenAiServer();
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-p0-mock");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "凡人修仙传.txt"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: false
      });

      const firstCompletedJob = await startJobAndWaitForTerminal(contract, handlers, job.id);
      const secondCompletedJob = await startJobAndWaitForTerminal(contract, handlers, job.id);
      if (!firstCompletedJob || !secondCompletedJob) {
        throw new Error("jobs:start returned no completed job dto");
      }

      expect(firstCompletedJob.status).toBe("completed");
      expect(secondCompletedJob.status).toBe("completed");
      expect(mockServer.requests.length).toBeGreaterThanOrEqual(2);
    } finally {
      await mockServer.close();
    }
  });

  it("restores latest rules from the job snapshot when an older job is started again", async () => {
    const mockServer = await startMockOpenAiServer();
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-p0-mock");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "凡人修仙传.txt"
      });
      const templateA = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: "Job A 规则模板",
        fileName: "job-a.md",
        body: "只输出 job A 规则快照。"
      });
      const templateB = await contract.invoke(handlers, "templates:save", {
        projectId: "project-a",
        scope: "project",
        name: "Job B 规则模板",
        fileName: "job-b.md",
        body: "只输出 job B 规则快照。"
      });
      const createJobInput = {
        bookId: book.bookId,
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      };
      const jobA = await contract.invoke(handlers, "jobs:create", {
        ...createJobInput,
        templateIds: [templateA.id]
      });
      const jobB = await contract.invoke(handlers, "jobs:create", {
        ...createJobInput,
        templateIds: [templateB.id]
      });
      const projectRoot = path.join(tempRoot, "projects", "project-a");
      const latestRulesPath = path.join(projectRoot, "rules", "提取规则.md");
      const jobASnapshotPath = path.join(projectRoot, "runs", jobA.id, "rules", "提取规则.md");
      const jobBSnapshotPath = path.join(projectRoot, "runs", jobB.id, "rules", "提取规则.md");

      await startJobAndWaitForTerminal(contract, handlers, jobA.id);
      const jobASnapshot = await fs.readFile(jobASnapshotPath, "utf8");

      await startJobAndWaitForTerminal(contract, handlers, jobB.id);
      const latestAfterJobB = await fs.readFile(latestRulesPath, "utf8");
      const jobBSnapshot = await fs.readFile(jobBSnapshotPath, "utf8");

      expect(latestAfterJobB).toBe(jobBSnapshot);
      expect(latestAfterJobB).toContain(`> 任务：${jobB.id}`);

      await startJobAndWaitForTerminal(contract, handlers, jobA.id);
      const latestAfterRestartingJobA = await fs.readFile(latestRulesPath, "utf8");

      expect(latestAfterRestartingJobA).toContain(`> 任务：${jobA.id}`);
      expect(latestAfterRestartingJobA).not.toContain(`> 任务：${jobB.id}`);
      expect(latestAfterRestartingJobA).toBe(jobASnapshot);
    } finally {
      await mockServer.close();
    }
  });

  it("keeps jobs running and logs batch retries when the configured provider base URL is unreachable", async () => {
    const mockServer = await startMockOpenAiServer();
    const unreachableBaseUrl = mockServer.baseUrl;
    await mockServer.close();
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-p0-mock");
    const handlers = createHandlers({
      credentialStore,
      templateBatchFailureRetryIntervalMs: 60_000,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: unreachableBaseUrl
        })
      )
    });

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 3,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    await expect(contract.invoke(handlers, "jobs:start", { jobId: job.id })).resolves.toMatchObject({
      id: job.id,
      status: "running",
      timing: {
        startedAt: fixedNow
      }
    });
    await vi.waitFor(async () => {
      const batchLog = await readBatchLogTexts(job.id);
      expect(batchLog.fullText.match(/\[错误\]\[批次重试\]/gu)?.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(batchLog.fullText).toContain("下次重试延迟毫秒: 60000");
    });
    const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
    const runningJob = requireJobDto(runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id));

    expect(runningJob).toMatchObject({
      id: job.id,
      status: "running"
    });
    expect(JSON.stringify(runningJob)).not.toContain("sk-p0-mock");
    await expect(contract.invoke(handlers, "books:listReports", { bookId: book.bookId })).resolves.toEqual([]);
    await contract.invoke(handlers, "jobs:delete", { jobId: job.id, confirm: true });
  });

  it("freezes active elapsed time while waiting for Token Plan reset", async () => {
    const contract = createIpcContract();
    let now = "2026-07-02T10:00:00.000Z";
    const quotaFailureResponse = createDeferred<Response>();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-token-plan-wait");
    const tokenPlanWaitGate = {
      getRemainingDelayMs: vi.fn(() => undefined),
      recordFailure: vi.fn(async () => 60_000)
    };
    const handlers = createHandlers({
      clock: { now: () => now },
      credentialStore,
      fetch: vi.fn(() => quotaFailureResponse.promise),
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: "https://minimax.test/v1"
        })
      ),
      tokenPlanWaitGate
    });
    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 3,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    await contract.invoke(handlers, "jobs:start", { jobId: job.id });
    now = "2026-07-02T10:00:04.000Z";
    quotaFailureResponse.resolve(
      new Response(JSON.stringify({ error: { message: "已达到 Token Plan 用量上限" } }), {
        headers: { "Content-Type": "application/json" },
        status: 500
      })
    );
    await vi.waitFor(async () => {
      const runtime = await contract.invoke(handlers, "projectRuntime:get", {
        projectId: "project-a"
      });
      const waitingJob = requireJobDto(runtime.jobs.find((candidate) => candidate.id === job.id));
      expect(waitingJob.timing?.elapsedTimerState).toBe("waiting_token_plan");
    });

    now = "2026-07-02T13:16:00.000Z";
    const runtime = await contract.invoke(handlers, "projectRuntime:get", {
      projectId: "project-a"
    });
    const waitingJob = requireJobDto(runtime.jobs.find((candidate) => candidate.id === job.id));
    expect(waitingJob.timing).toMatchObject({
      elapsedMs: 4_000,
      elapsedUpdatedAt: "2026-07-02T10:00:04.000Z",
      elapsedTimerState: "waiting_token_plan"
    });
    expect(tokenPlanWaitGate.recordFailure).toHaveBeenCalledOnce();

    await contract.invoke(handlers, "jobs:delete", { jobId: job.id, confirm: true });
  });

  it("freezes failed job timing when pre-run template validation fails", async () => {
    const contract = createIpcContract();
    let now = "2026-07-02T10:00:00.000Z";
    const handlers = createHandlers({
      clock: { now: () => now }
    });

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "凡人修仙传.txt"
    });
    const template = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "运行前删除模板",
      fileName: "deleted-before-run.md",
      body: "# 运行前删除模板"
    });
    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: [template.id],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 3,
      overlapChapterCount: 1,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });
    await contract.invoke(handlers, "templates:delete", {
      templateId: template.id
    });

    const failedJob = await startJobAndWaitForTerminal(contract, handlers, job.id);
    const failedElapsedMs = failedJob.timing?.elapsedMs;
    now = "2026-07-02T10:05:00.000Z";
    const restartedHandlers = createHandlers({
      clock: { now: () => now }
    });
    const runtime = await contract.invoke(restartedHandlers, "projectRuntime:get", {
      projectId: "project-a"
    });
    const reloadedJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id);

    expect(failedJob).toMatchObject({
      id: job.id,
      status: "failed",
      timing: {
        startedAt: "2026-07-02T10:00:00.000Z",
        completedAt: "2026-07-02T10:00:00.000Z"
      }
    });
    expect(failedElapsedMs).toBe(0);
    expect(reloadedJob?.timing).toMatchObject({
      startedAt: "2026-07-02T10:00:00.000Z",
      completedAt: "2026-07-02T10:00:00.000Z",
      elapsedMs: failedElapsedMs
    });
  });

  it("keeps jobs running and logs batch retries when the mock provider rejects the requested model", async () => {
    const mockServer = await startMockOpenAiServer({ expectedModel: "mock-model" });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-p0-mock");
    const handlers = createHandlers({
      credentialStore,
      templateBatchFailureRetryIntervalMs: 60_000,
      providerStore: createProviderStore(
        createProviderConfig({
          apiKeyRef,
          baseUrl: mockServer.baseUrl,
          modelId: "wrong-model"
        })
      )
    });

    try {
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: utf8FixturePath,
        displayName: "凡人修仙传.txt"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "wrong-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 3,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });

      await expect(contract.invoke(handlers, "jobs:start", { jobId: job.id })).resolves.toMatchObject({
        id: job.id,
        status: "running"
      });
      await vi.waitFor(async () => {
        expect(mockServer.requests.length).toBeGreaterThanOrEqual(1);
        const batchLog = await readBatchLogTexts(job.id);
        expect(batchLog.fullText).toContain("HTTP 400");
        expect(batchLog.fullText).toContain("下次重试延迟毫秒: 60000");
      });
      expect(mockServer.requests[0].body).toMatchObject({
        model: "wrong-model"
      });
      const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
      const runningJob = requireJobDto(runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id));
      expect(runningJob).toMatchObject({
        id: job.id,
        status: "running"
      });
      await expect(contract.invoke(handlers, "books:listReports", { bookId: book.bookId })).resolves.toEqual([]);
      await contract.invoke(handlers, "jobs:delete", { jobId: job.id, confirm: true });
    } finally {
      await mockServer.close();
    }
  });

  it("uploads GBK novels through the same Main boundary", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: gbkFixturePath,
      displayName: "GBK 小说.txt"
    });

    expect(book).toMatchObject({
      displayName: "GBK 小说.txt",
      fileName: "gbk-novel.txt",
      encoding: "gbk",
      chapterCount: 2
    });
  });

  it("manages global and project templates with project selection cleanup", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();

    const initialTemplates = await contract.invoke(handlers, "templates:list", {
      projectId: "project-a"
    });
    expect(initialTemplates.templates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "pill-analysis",
          scope: "global",
          name: "丹药分析模板"
        })
      ])
    );

    const globalTemplate = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "global",
      name: "世界观模板",
      fileName: "world.md",
      body: "# 世界观\n记录势力、地名与修炼体系。"
    });
    const projectTemplate = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "网文项目模板",
      fileName: "project.txt",
      body: "只记录当前项目专属伏笔。"
    });

    expect(globalTemplate).toMatchObject({
      scope: "global",
      name: "世界观模板",
      fileName: "world.md",
      body: "# 世界观\n记录势力、地名与修炼体系。"
    });
    expect(Object.hasOwn(globalTemplate, "projectId")).toBe(false);
    expect(projectTemplate).toMatchObject({
      scope: "project",
      projectId: "project-a",
      name: "网文项目模板",
      fileName: "project.txt"
    });

    const projectAList = await contract.invoke(handlers, "templates:list", {
      projectId: "project-a"
    });
    expect(projectAList.templates.map((template) => template.id)).toEqual(
      expect.arrayContaining([globalTemplate.id, projectTemplate.id])
    );

    const projectBList = await contract.invoke(handlers, "templates:list", {
      projectId: "project-b"
    });
    expect(projectBList.templates.map((template) => template.id)).toContain(globalTemplate.id);
    expect(projectBList.templates.map((template) => template.id)).not.toContain(projectTemplate.id);

    await contract.invoke(handlers, "templateSelection:save", {
      projectId: "project-a",
      templateIds: [globalTemplate.id, projectTemplate.id]
    });
    await expect(
      contract.invoke(handlers, "templateSelection:get", { projectId: "project-a" })
    ).resolves.toEqual({
      projectId: "project-a",
      templateIds: [globalTemplate.id, projectTemplate.id]
    });

    await contract.invoke(handlers, "templates:delete", {
      templateId: projectTemplate.id
    });

    const selectionAfterDelete = await contract.invoke(handlers, "templateSelection:get", {
      projectId: "project-a"
    });
    expect(selectionAfterDelete.templateIds).toEqual([globalTemplate.id]);
  });

  it("counts unique extracted outputs for currently available templates by book", async () => {
    const contract = createIpcContract();
    const runtimeStore = createProjectRuntimeStoreFixture();
    const handlers = createHandlers({
      projectRuntimeStoreFactory: () => runtimeStore
    });
    const globalTemplate = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "global",
      name: "全局聚合模板",
      fileName: "全局聚合模板.md",
      body: "全局模板"
    });
    await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "项目聚合模板",
      fileName: "项目聚合模板.md",
      body: "项目模板"
    });
    const deletedTemplate = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "已删除聚合模板",
      fileName: "已删除聚合模板.md",
      body: "历史模板"
    });
    await contract.invoke(handlers, "templates:delete", {
      templateId: deletedTemplate.id
    });

    const firstNovelPath = await writeTempNovel(tempRoot, "counted-book.txt", 1);
    const secondNovelPath = await writeTempNovel(tempRoot, "empty-book.txt", 1);
    const firstBook = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: firstNovelPath,
      displayName: "有提取结果.txt"
    });
    const secondBook = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: secondNovelPath,
      displayName: "无提取结果.txt"
    });

    const reports: ReportAsset[] = [
      {
        id: "count-report-global",
        bookId: firstBook.bookId,
        fileName: "[报告]全局聚合.md",
        displayName: "全局结果",
        reportKind: "template-output",
        relativePath: "reports/[报告]全局聚合.md",
        byteSize: 10,
        createdAt: fixedNow,
        updatedAt: fixedNow
      },
      {
        id: "count-report-project",
        bookId: firstBook.bookId,
        fileName: "[报告]项目聚合.md",
        displayName: "项目结果",
        reportKind: "template-output",
        relativePath: "reports/[报告]项目聚合.md",
        byteSize: 10,
        createdAt: fixedNow,
        updatedAt: fixedNow
      },
      {
        id: "count-report-project-duplicate",
        bookId: firstBook.bookId,
        fileName: "  [报告]项目聚合.MD  ",
        displayName: "项目重复结果",
        reportKind: "template-output",
        relativePath: "reports/project-count-duplicate.md",
        byteSize: 10,
        createdAt: fixedNow,
        updatedAt: fixedNow
      },
      {
        id: "count-report-raw-window",
        bookId: firstBook.bookId,
        fileName: globalTemplate.fileName,
        displayName: "原始窗口",
        reportKind: "raw-window",
        relativePath: "reports/raw-window.md",
        byteSize: 10,
        createdAt: fixedNow,
        updatedAt: fixedNow
      },
      {
        id: "count-report-deleted-template",
        bookId: firstBook.bookId,
        fileName: "[报告]已删除聚合.md",
        displayName: "历史模板结果",
        reportKind: "template-output",
        relativePath: "reports/deleted-count.md",
        byteSize: 10,
        createdAt: fixedNow,
        updatedAt: fixedNow
      }
    ];
    for (const report of reports) {
      await runtimeStore.saveReport({
        report,
        path: path.join(tempRoot, report.relativePath)
      });
    }

    const runtime = await contract.invoke(handlers, "projectRuntime:get", {
      projectId: "project-a"
    });

    expect(runtime.extractedTemplateCountByBookId).toEqual({
      [firstBook.bookId]: 2,
      [secondBook.bookId]: 0
    });
  });

  it("does not auto-select newly created templates before the user chooses them", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();

    const globalTemplate = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "global",
      name: "用户全局模板",
      fileName: "user-global.md",
      body: "用户新增的全局模板。"
    });
    const projectTemplate = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "用户项目模板",
      fileName: "user-project.md",
      body: "用户新增的项目模板。"
    });

    const selection = await contract.invoke(handlers, "templateSelection:get", {
      projectId: "project-a"
    });

    expect(selection.templateIds).toContain("pill-analysis");
    expect(selection.templateIds).not.toContain(globalTemplate.id);
    expect(selection.templateIds).not.toContain(projectTemplate.id);
  });

  it("keeps template ids unique across app restarts", async () => {
    const contract = createIpcContract();
    const firstHandlers = createHandlers();

    const firstTemplate = await contract.invoke(firstHandlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "测试",
      fileName: "test.md",
      body: ""
    });

    const restartedHandlers = createHandlers();
    const secondTemplate = await contract.invoke(restartedHandlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "111",
      fileName: "111.md",
      body: ""
    });

    expect(secondTemplate.id).not.toBe(firstTemplate.id);

    await contract.invoke(restartedHandlers, "templateSelection:save", {
      projectId: "project-a",
      templateIds: [secondTemplate.id]
    });
    const selection = await contract.invoke(restartedHandlers, "templateSelection:get", {
      projectId: "project-a"
    });

    expect(selection.templateIds).toEqual([secondTemplate.id]);
  });

  it("migrates duplicate template ids from older template stores", async () => {
    await fs.writeFile(
      path.join(tempRoot, "templates.json"),
      `${JSON.stringify(
        {
          templates: [
            {
              id: "template-1",
              scope: "project",
              projectId: "project-a",
              name: "测试",
              fileName: "test.md",
              body: "",
              createdAt: fixedNow,
              updatedAt: fixedNow
            },
            {
              id: "template-1",
              scope: "project",
              projectId: "project-a",
              name: "111",
              fileName: "111.md",
              body: "",
              createdAt: fixedNow,
              updatedAt: fixedNow
            }
          ],
          selectionsByProjectId: {
            "project-a": ["template-1"]
          }
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    const contract = createIpcContract();
    const handlers = createHandlers();
    const list = await contract.invoke(handlers, "templates:list", {
      projectId: "project-a"
    });
    const ids = list.templates.map((template) => template.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(list.templates.find((template) => template.name === "111")?.id).not.toBe("template-1");

    const selection = await contract.invoke(handlers, "templateSelection:get", {
      projectId: "project-a"
    });
    expect(selection.templateIds).toEqual([]);
  });

  it("allows saving an empty manual template draft", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers();

    const template = await contract.invoke(handlers, "templates:save", {
      projectId: "project-a",
      scope: "project",
      name: "空白模板",
      fileName: "空白模板.md",
      body: ""
    });

    expect(template).toMatchObject({
      projectId: "project-a",
      scope: "project",
      name: "空白模板",
      fileName: "空白模板.md",
      body: ""
    });
  });

  it("starts jobs for different books concurrently up to the configured limit", async () => {
    const firstResponse = createDeferred<ReturnType<typeof createChatCompletionResponse>>();
    const secondResponse = createDeferred<ReturnType<typeof createChatCompletionResponse>>();
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-parallel-books",
      respond: ({ requestIndex }) => {
        if (requestIndex === 0) {
          return firstResponse.promise.then((body) => ({ body }));
        }
        if (requestIndex === 1) {
          return secondResponse.promise.then((body) => ({ body }));
        }
        return { body: createChatCompletionResponse({ content: "NO_UPDATE" }) };
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-parallel-books");
    const handlers = createHandlers({
      credentialStore,
      jobSchedulerDefaults: {
        maxConcurrentJobs: 2
      },
      providerStore: createProviderStore(createProviderConfig({ apiKeyRef, baseUrl: mockServer.baseUrl }))
    });

    try {
      const firstNovelPath = await writeTempNovel(tempRoot, "parallel-book-a.txt", 1);
      const secondNovelPath = await writeTempNovel(tempRoot, "parallel-book-b.txt", 1);
      const firstBook = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: firstNovelPath,
        displayName: "第一本书.txt"
      });
      const secondBook = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: secondNovelPath,
        displayName: "第二本书.txt"
      });
      const firstJob = await contract.invoke(handlers, "jobs:create", {
        bookId: firstBook.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 99,
        extractionChapterCount: 99,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });
      const secondJob = await contract.invoke(handlers, "jobs:create", {
        bookId: secondBook.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 99,
        extractionChapterCount: 99,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });

      await expect(contract.invoke(handlers, "jobs:start", { jobId: firstJob.id })).resolves.toMatchObject({
        id: firstJob.id,
        status: "running"
      });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(1));
      await expect(contract.invoke(handlers, "jobs:start", { jobId: secondJob.id })).resolves.toMatchObject({
        id: secondJob.id,
        status: "running"
      });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(2));

      firstResponse.resolve(createChatCompletionResponse({ content: "NO_UPDATE" }));
      secondResponse.resolve(createChatCompletionResponse({ content: "NO_UPDATE" }));
      await waitForJobTerminal(contract, handlers, firstJob.id);
      await waitForJobTerminal(contract, handlers, secondJob.id);
    } finally {
      await mockServer.close();
    }
  });

  it("queues a second job for the same book while another book can run", async () => {
    const heldResponses = [createDeferred(), createDeferred()];
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-book-lock",
      respond: ({ requestIndex }) => {
        if (requestIndex < heldResponses.length) {
          return heldResponses[requestIndex].promise.then(() => ({
            body: createChatCompletionResponse({ content: "NO_UPDATE" })
          }));
        }
        return { body: createChatCompletionResponse({ content: "NO_UPDATE" }) };
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-book-lock");
    const handlers = createHandlers({
      credentialStore,
      jobSchedulerDefaults: {
        maxConcurrentJobs: 2
      },
      providerStore: createProviderStore(createProviderConfig({ apiKeyRef, baseUrl: mockServer.baseUrl }))
    });

    try {
      const sameBookNovelPath = await writeTempNovel(tempRoot, "same-book-lock.txt", 1);
      const otherBookNovelPath = await writeTempNovel(tempRoot, "other-book-lock.txt", 1);
      const firstBook = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: sameBookNovelPath,
        displayName: "同书.txt"
      });
      const secondBook = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: otherBookNovelPath,
        displayName: "别的书.txt"
      });
      const createInput = {
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 99,
        extractionChapterCount: 99,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      };
      const sameBookFirst = await contract.invoke(handlers, "jobs:create", {
        ...createInput,
        bookId: firstBook.bookId
      });
      const sameBookSecond = await contract.invoke(handlers, "jobs:create", {
        ...createInput,
        bookId: firstBook.bookId
      });
      const otherBook = await contract.invoke(handlers, "jobs:create", {
        ...createInput,
        bookId: secondBook.bookId
      });

      await contract.invoke(handlers, "jobs:start", { jobId: sameBookFirst.id });
      const queuedSameBook = requireJobDto(await contract.invoke(handlers, "jobs:start", { jobId: sameBookSecond.id }));
      await contract.invoke(handlers, "jobs:start", { jobId: otherBook.id });

      expect(queuedSameBook).toMatchObject({
        id: sameBookSecond.id,
        status: "created",
        progressText: "等待同书任务完成"
      });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(2));

      await contract.invoke(handlers, "jobs:delete", { jobId: sameBookSecond.id, confirm: true });
      heldResponses[0].resolve();
      heldResponses[1].resolve();
      await waitForJobTerminal(contract, handlers, sameBookFirst.id);
      await waitForJobTerminal(contract, handlers, otherBook.id);
    } finally {
      await mockServer.close();
    }
  });

  it("pauses a queued background job before it starts", async () => {
    const heldResponse = createDeferred();
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-queued-pause",
      respond: ({ requestIndex }) => {
        if (requestIndex === 0) {
          return heldResponse.promise.then(() => ({
            body: createChatCompletionResponse({ content: "NO_UPDATE" })
          }));
        }
        return { body: createChatCompletionResponse({ content: "NO_UPDATE" }) };
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-queued-pause");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(createProviderConfig({ apiKeyRef, baseUrl: mockServer.baseUrl }))
    });

    try {
      const novelPath = await writeTempNovel(tempRoot, "queued-pause.txt", 1);
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "排队暂停.txt"
      });
      const createInput = {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 99,
        extractionChapterCount: 99,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      };
      const firstJob = await contract.invoke(handlers, "jobs:create", createInput);
      const queuedJob = await contract.invoke(handlers, "jobs:create", createInput);

      await contract.invoke(handlers, "jobs:start", { jobId: firstJob.id });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(1));
      await expect(contract.invoke(handlers, "jobs:start", { jobId: queuedJob.id })).resolves.toMatchObject({
        id: queuedJob.id,
        status: "created",
        isQueued: true,
        progressText: "等待同书任务完成"
      });

      await expect(contract.invoke(handlers, "jobs:pause", { jobId: queuedJob.id })).resolves.toMatchObject({
        status: "paused", isQueued: false
      });

      heldResponse.resolve();
      const completedJob = await waitForJobTerminal(contract, handlers, firstJob.id);
      expect(completedJob.status).toBe("completed");
      expect(mockServer.requests).toHaveLength(1);
      await contract.invoke(handlers, "jobs:resume", { jobId: queuedJob.id });
      expect((await waitForJobTerminal(contract, handlers, queuedJob.id)).status).toBe("completed");
      // The first job has already covered this same book/template window.
      expect(mockServer.requests).toHaveLength(1);
    } finally {
      heldResponse.resolve();
      await mockServer.close();
    }
  });

  it("rejects resume and restart for a queued background job instead of silently keeping the old queue entry", async () => {
    const heldResponse = createDeferred();
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-queued-resume-restart",
      respond: ({ requestIndex }) => {
        if (requestIndex === 0) {
          return heldResponse.promise.then(() => ({
            body: createChatCompletionResponse({ content: "NO_UPDATE" })
          }));
        }
        return { body: createChatCompletionResponse({ content: "NO_UPDATE" }) };
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-queued-resume-restart");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(createProviderConfig({ apiKeyRef, baseUrl: mockServer.baseUrl }))
    });

    try {
      const novelPath = await writeTempNovel(tempRoot, "queued-resume-restart.txt", 1);
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "排队继续重启.txt"
      });
      const createInput = {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 99,
        extractionChapterCount: 99,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      };
      const firstJob = await contract.invoke(handlers, "jobs:create", createInput);
      const queuedJob = await contract.invoke(handlers, "jobs:create", createInput);

      await contract.invoke(handlers, "jobs:start", { jobId: firstJob.id });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(1));
      await expect(contract.invoke(handlers, "jobs:start", { jobId: queuedJob.id })).resolves.toMatchObject({
        id: queuedJob.id,
        status: "created",
        progressText: "等待同书任务完成"
      });

      await expect(contract.invoke(handlers, "jobs:resume", { jobId: queuedJob.id })).rejects.toThrow(
        /排队中的任务暂不支持继续/u
      );
      await expect(contract.invoke(handlers, "jobs:restart", { jobId: queuedJob.id })).rejects.toThrow(
        /排队中的任务暂不支持重新开始/u
      );
      await expect(contract.invoke(handlers, "jobs:delete", { jobId: queuedJob.id, confirm: true })).resolves.toBeUndefined();

      heldResponse.resolve();
      const completedJob = await waitForJobTerminal(contract, handlers, firstJob.id);
      expect(completedJob.status).toBe("completed");
      expect(mockServer.requests).toHaveLength(1);
    } finally {
      heldResponse.resolve();
      await mockServer.close();
    }
  });

  it("does not revive a deleted job when queued persistence finishes after deletion", async () => {
    const heldResponse = createDeferred<unknown>();
    const queuedSaveEntered = createDeferred();
    const finishQueuedSave = createDeferred();
    let queuedJobId = "";
    const baseRuntimeStore = createProjectRuntimeStoreFixture();
    const runtimeStore: ProjectRuntimeStore = {
      ...baseRuntimeStore,
      async saveJob(job) {
        if (job.id === queuedJobId && job.progressText === "等待可用运行槽") {
          queuedSaveEntered.resolve();
          await finishQueuedSave.promise;
        }
        await baseRuntimeStore.saveJob(job);
      }
    };
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-delete-pending-queued",
      respond: ({ requestIndex }) => {
        if (requestIndex === 0) {
          return heldResponse.promise.then((body) => ({ body }));
        }
        return { body: createChatCompletionResponse({ content: "NO_UPDATE" }) };
      }
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-delete-pending-queued");
    const handlers = createHandlers({
      credentialStore,
      jobSchedulerDefaults: {
        maxConcurrentJobs: 1,
        maxConcurrentJobsPerBook: 1
      },
      projectRuntimeStoreFactory: () => runtimeStore,
      providerStore: createProviderStore(createProviderConfig({ apiKeyRef, baseUrl: mockServer.baseUrl }))
    });

    try {
      const firstNovelPath = await writeTempNovel(tempRoot, "delete-pending-first.txt", 1);
      const secondNovelPath = await writeTempNovel(tempRoot, "delete-pending-second.txt", 1);
      const firstBook = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: firstNovelPath,
        displayName: "删除竞态一.txt"
      });
      const secondBook = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: secondNovelPath,
        displayName: "删除竞态二.txt"
      });
      const createInput = {
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 99,
        extractionChapterCount: 99,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      };
      const firstJob = await contract.invoke(handlers, "jobs:create", {
        ...createInput,
        bookId: firstBook.bookId
      });
      const queuedJob = await contract.invoke(handlers, "jobs:create", {
        ...createInput,
        bookId: secondBook.bookId
      });
      queuedJobId = queuedJob.id;

      await expect(contract.invoke(handlers, "jobs:start", { jobId: firstJob.id })).resolves.toMatchObject({
        id: firstJob.id,
        status: "running"
      });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(1));

      const queuedStart = contract.invoke(handlers, "jobs:start", { jobId: queuedJob.id });
      await queuedSaveEntered.promise;
      await expect(contract.invoke(handlers, "jobs:delete", { jobId: queuedJob.id, confirm: true })).resolves.toBeUndefined();

      const runtimeAfterDelete = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
      expect(runtimeAfterDelete.jobs.map((runtimeJob) => runtimeJob.id)).not.toContain(queuedJob.id);

      finishQueuedSave.resolve();
      await expect(queuedStart).rejects.toThrow(/Job not found/u);

      const runtimeAfterQueuedHook = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
      expect(runtimeAfterQueuedHook.jobs.map((runtimeJob) => runtimeJob.id)).not.toContain(queuedJob.id);
      expect(mockServer.requests).toHaveLength(1);

      heldResponse.resolve(createChatCompletionResponse({ content: "NO_UPDATE" }));
      const completedJob = await waitForJobTerminal(contract, handlers, firstJob.id);
      expect(completedJob.status).toBe("completed");
      expect(mockServer.requests).toHaveLength(1);
    } finally {
      finishQueuedSave.resolve();
      heldResponse.resolve(createChatCompletionResponse({ content: "NO_UPDATE" }));
      await mockServer.close();
    }
  });

  it("marks a job failed when scheduler running-state persistence fails before window execution", async () => {
    const contract = createIpcContract();
    const runtimeStore = createProjectRuntimeStoreFixture({ failRunningJobSaveOnce: true });
    const handlers = createHandlers({
      projectRuntimeStoreFactory: () => runtimeStore
    });

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "运行状态保存失败.txt"
    });
    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 2,
      overlapChapterCount: 1,
      autoRetryOnFailure: false,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    await expect(contract.invoke(handlers, "jobs:start", { jobId: job.id })).resolves.toMatchObject({
      id: job.id,
      status: "failed",
      progressText: "任务失败",
      failureReason: "running state persistence failed"
    });

    const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
    const failedJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id);
    expect(failedJob).toMatchObject({
      status: "failed",
      progressText: "任务失败",
      failureReason: "running state persistence failed"
    });
  });

  it("marks a job failed when task logger initialization fails after the scheduler starts it", async () => {
    const contract = createIpcContract();
    const handlers = createHandlers({
      getAppVersion: () => {
        throw new Error("version metadata unavailable");
      }
    });

    const book = await contract.invoke(handlers, "books:uploadTxt", {
      projectId: "project-a",
      filePath: utf8FixturePath,
      displayName: "日志初始化失败.txt"
    });
    const job = await contract.invoke(handlers, "jobs:create", {
      bookId: book.bookId,
      templateIds: ["pill-analysis"],
      providerConfigId: "provider-1",
      modelId: "mock-model",
      singleRunChapterCount: 2,
      extractionChapterCount: 2,
      overlapChapterCount: 1,
      autoRetryOnFailure: false,
      templateBatchSize: 1,
      skipAlreadyExtracted: true
    });

    await expect(contract.invoke(handlers, "jobs:start", { jobId: job.id })).resolves.toMatchObject({
      id: job.id,
      status: "running"
    });

    await vi.waitFor(
      async () => {
        const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
        const failedJob = runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id);
        expect(failedJob).toMatchObject({
          status: "failed",
          progressText: "任务失败",
          failureReason: "version metadata unavailable"
        });
      },
      { timeout: 1_000 }
    );
  });

  it("requests pause for a running background job and reports the boundary-paused state", async () => {
    const heldResponse = createDeferred<unknown>();
    const mockServer = await startMockOpenAiServer({
      expectedApiKey: "sk-running-pause",
      respond: () =>
        heldResponse.promise.then((body) => ({
          body
        }))
    });
    const contract = createIpcContract();
    const { credentialStore, apiKeyRef } = createCredentialFixture("sk-running-pause");
    const handlers = createHandlers({
      credentialStore,
      providerStore: createProviderStore(createProviderConfig({ apiKeyRef, baseUrl: mockServer.baseUrl }))
    });

    try {
      const novelPath = await writeTempNovel(tempRoot, "running-pause.txt", 4);
      const book = await contract.invoke(handlers, "books:uploadTxt", {
        projectId: "project-a",
        filePath: novelPath,
        displayName: "运行中暂停.txt"
      });
      const job = await contract.invoke(handlers, "jobs:create", {
        bookId: book.bookId,
        templateIds: ["pill-analysis"],
        providerConfigId: "provider-1",
        modelId: "mock-model",
        singleRunChapterCount: 2,
        extractionChapterCount: 4,
        overlapChapterCount: 1,
        templateBatchSize: 1,
        skipAlreadyExtracted: true
      });

      await expect(contract.invoke(handlers, "jobs:start", { jobId: job.id })).resolves.toMatchObject({
        id: job.id,
        status: "running"
      });
      await vi.waitFor(() => expect(mockServer.requests).toHaveLength(1));
      await expect(contract.invoke(handlers, "jobs:pause", { jobId: job.id })).resolves.toMatchObject({
        id: job.id,
        status: "pause_requested",
        allowedActions: []
      });

      heldResponse.resolve(createChatCompletionResponse({ content: "NO_UPDATE" }));
      await vi.waitFor(
        async () => {
          const runtime = await contract.invoke(handlers, "projectRuntime:get", { projectId: "project-a" });
          expect(runtime.jobs.find((runtimeJob) => runtimeJob.id === job.id)).toMatchObject({
            status: "paused",
            allowedActions: ["resume", "restart", "delete"]
          });
        },
        { timeout: 15_000 }
      );
      await contract.invoke(handlers, "jobs:resume", { jobId: job.id });
      const completedJob = await waitForJobTerminal(contract, handlers, job.id);
      expect(completedJob.status).toBe("completed");
    } finally {
      heldResponse.resolve(createChatCompletionResponse({ content: "NO_UPDATE" }));
      await mockServer.close();
    }
  });
});

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}
