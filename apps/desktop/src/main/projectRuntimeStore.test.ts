import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getDefaultConfig } from "@novel-extractor/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book, ReportAsset } from "@novel-extractor/domain";
import type { BookUploadResultDto } from "../shared/ipcTypes";
import { createFileProjectRuntimeStore, type ProjectRuntimeJobRecord } from "./projectRuntimeStore";

const fixedNow = "2026-07-02T11:30:00.000Z";

function createBookRecord(): { book: Book; upload: BookUploadResultDto } {
  const book: Book = {
    id: "book-1",
    projectId: "project-a",
    displayName: "凡人修仙传",
    sourceAssetId: "source-1",
    sourceTextPath: "assets/books/book-1/source/original.txt",
    chapterCount: 2,
    createdAt: fixedNow
  };
  const upload: BookUploadResultDto = {
    bookId: book.id,
    displayName: book.displayName,
    sourceAssetId: book.sourceAssetId,
    sourceTextPath: book.sourceTextPath,
    fileName: "凡人修仙传.txt",
    byteSize: 2048,
    encoding: "utf-8",
    chapterCount: book.chapterCount
  };
  return { book, upload };
}

function createRunningJob(): ProjectRuntimeJobRecord {
  return {
    id: "job-1",
    bookId: "book-1",
    flowVersion: "staged-card-v1",
    promptContractVersion: "staged-prompt-v2",
    status: "running",
    progressText: "进度：1/4",
    tokenText: "Token 100 / 缓存命中率 75.00%",
    logFilePath: "runs/job-1/logs/live.txt",
    createdAt: fixedNow,
    updatedAt: fixedNow,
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
    }
  };
}

describe("project runtime store", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-runtime-store-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it("persists uploaded books, jobs, and reports without storing upload-time chapter slices", async () => {
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const { book, upload } = createBookRecord();
    const job = {
      ...createRunningJob(),
      progress: {
        completedWindowCount: 1,
        totalWindowCount: 4
      },
      timing: {
        startedAt: "2026-07-02T11:00:00.000Z",
        tokenPlanWaitStartedAt: "2026-07-02T11:02:07.000Z",
        tokenPlanWaitElapsedMs: 60000,
        tokenPlanWaitFrozenElapsedMs: 67000,
        estimatedTotalMs: 180000,
        estimateFrozenAt: "2026-07-02T11:20:00.000Z"
      }
    } as ProjectRuntimeJobRecord;
    const report: ReportAsset = {
      id: "report-1",
      bookId: "book-1",
      fileName: "丹药分析.md",
      displayName: "丹药分析",
      reportKind: "template-output",
      relativePath: "assets/books/book-1/reports/丹药分析.md",
      byteSize: 128,
      createdAt: fixedNow,
      updatedAt: fixedNow
    };

    await store.saveUploadedBook({ book, upload });
    await store.saveJob(job);
    await store.saveReport({ report, path: path.join(tempRoot, report.relativePath) });

    const reopened = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const state = await reopened.load();

    expect(state.schemaVersion).toBe(1);
    expect(state.books).toEqual([{ book, upload }]);
    expect(state.jobs).toHaveLength(1);
    expect(state.jobs[0]).toMatchObject({
      id: "job-1",
      status: "paused",
      progressText: "进度：1/4",
      tokenText: "Token 100 / 缓存命中率 75.00%"
    });
    expect(state.jobs[0].progress).toEqual({
      completedWindowCount: 1,
      totalWindowCount: 4
    });
    expect(state.jobs[0].timing).toEqual({
      startedAt: "2026-07-02T11:00:00.000Z",
      completedAt: fixedNow,
      tokenPlanWaitStartedAt: "2026-07-02T11:02:07.000Z",
      tokenPlanWaitElapsedMs: 60000,
      tokenPlanWaitFrozenElapsedMs: 67000,
      estimatedTotalMs: 180000,
      estimateFrozenAt: "2026-07-02T11:20:00.000Z"
    });
    expect(state.reports).toEqual([report]);
    expect(state.reportPathById).toEqual({
      "report-1": path.join(tempRoot, report.relativePath)
    });
  });

  it("deep clones optional structured job progress and timing records", async () => {
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const job = {
      ...createRunningJob(),
      progress: {
        completedWindowCount: 1,
        totalWindowCount: 4
      },
      timing: {
        startedAt: "2026-07-02T11:00:00.000Z",
        estimatedTotalMs: 180000
      },
      usage: {
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        cacheHitTokens: 60,
        cacheMissTokens: 20
      }
    } as ProjectRuntimeJobRecord;

    await store.saveJob(job);
    const firstLoad = await store.load();
    firstLoad.jobs[0].progress!.completedWindowCount = 99;
    firstLoad.jobs[0].timing!.estimatedTotalMs = 1;
    firstLoad.jobs[0].usage!.totalTokens = 1;

    const secondLoad = await store.load();

    expect(secondLoad.jobs[0].progress).toEqual({
      completedWindowCount: 1,
      totalWindowCount: 4
    });
    expect(secondLoad.jobs[0].timing).toEqual({
      startedAt: "2026-07-02T11:00:00.000Z",
      estimatedTotalMs: 180000
    });
    expect(secondLoad.jobs[0].usage?.totalTokens).toBe(100);
  });

  it("serializes concurrent mutations so an older snapshot cannot overwrite newer state", async () => {
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const { book, upload } = createBookRecord();
    const report: ReportAsset = {
      id: "report-1",
      bookId: book.id,
      fileName: "角色分析.md",
      displayName: "角色分析",
      reportKind: "template-output",
      relativePath: "assets/books/book-1/reports/角色分析.md",
      byteSize: 128,
      createdAt: fixedNow,
      updatedAt: fixedNow
    };
    const originalWriteFile = fs.writeFile.bind(fs);
    let activeWrites = 0;
    let maxActiveWrites = 0;
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      activeWrites += 1;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      try {
        return await originalWriteFile(...args);
      } finally {
        activeWrites -= 1;
      }
    });

    try {
      await Promise.all([
        store.saveUploadedBook({ book, upload }),
        store.saveJob(createRunningJob()),
        store.saveReport({ report, path: path.join(tempRoot, report.relativePath) })
      ]);
    } finally {
      writeSpy.mockRestore();
    }

    expect(maxActiveWrites).toBe(1);
    const reopened = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    await expect(reopened.load()).resolves.toMatchObject({
      books: [{ book: { id: book.id } }],
      jobs: [{ id: "job-1" }],
      reports: [{ id: report.id }],
      reportPathById: { [report.id]: path.join(tempRoot, report.relativePath) }
    });
  });

  it("deletes report records and paths for only the selected book", async () => {
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const reports: ReportAsset[] = [
      {
        id: "report-1",
        bookId: "book-1",
        fileName: "丹药分析.md",
        displayName: "丹药分析",
        reportKind: "template-output",
        relativePath: "assets/books/book-1/reports/丹药分析.md",
        byteSize: 128,
        createdAt: fixedNow,
        updatedAt: fixedNow
      },
      {
        id: "report-2",
        bookId: "book-2",
        fileName: "人物分析.md",
        displayName: "人物分析",
        reportKind: "template-output",
        relativePath: "assets/books/book-2/reports/人物分析.md",
        byteSize: 256,
        createdAt: fixedNow,
        updatedAt: fixedNow
      }
    ];
    for (const report of reports) {
      await store.saveReport({ report, path: path.join(tempRoot, report.relativePath) });
    }

    await expect(store.deleteReportsForBook("book-1")).resolves.toBe(1);
    const state = await store.load();

    expect(state.reports).toEqual([reports[1]]);
    expect(state.reportPathById).toEqual({
      "report-2": path.join(tempRoot, reports[1].relativePath)
    });
  });

  it("deletes a book together with its jobs and report records", async () => {
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const { book, upload } = createBookRecord();
    const report: ReportAsset = {
      id: "report-1",
      bookId: book.id,
      fileName: "丹药分析.md",
      displayName: "丹药分析",
      reportKind: "template-output",
      relativePath: "assets/books/book-1/reports/丹药分析.md",
      byteSize: 128,
      createdAt: fixedNow,
      updatedAt: fixedNow
    };

    await store.saveUploadedBook({ book, upload });
    await store.saveJob(createRunningJob());
    await store.saveReport({ report, path: path.join(tempRoot, report.relativePath) });

    await store.deleteBook(book.id);

    await expect(store.load()).resolves.toEqual({
      schemaVersion: 1,
      books: [],
      jobs: [],
      reports: [],
      reportPathById: {}
    });
  });

  it("recovers unregistered physical reports with stable collision-safe ids", async () => {
    const { book, upload } = createBookRecord();
    const initialStore = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    await initialStore.saveUploadedBook({ book, upload });

    const reportsDirectory = path.join(tempRoot, "assets", "books", book.id, "reports");
    const reportPath = path.join(reportsDirectory, "法宝分析.md");
    await fs.mkdir(reportsDirectory, { recursive: true });
    await fs.writeFile(reportPath, "# 法宝分析\n", "utf8");
    await fs.writeFile(path.join(reportsDirectory, "旧报告.md.bak"), "backup", "utf8");

    const firstReopen = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const firstState = await firstReopen.load();

    expect(firstState.reports).toHaveLength(1);
    expect(firstState.reports[0]).toMatchObject({
      id: expect.stringMatching(/^report-recovered-[a-f0-9]{24}$/u),
      bookId: book.id,
      fileName: "法宝分析.md",
      displayName: "法宝分析",
      reportKind: "template-output",
      relativePath: "assets/books/book-1/reports/法宝分析.md"
    });
    expect(firstState.reportPathById[firstState.reports[0].id]).toBe(reportPath);

    const secondReopen = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const secondState = await secondReopen.load();
    expect(secondState.reports).toEqual(firstState.reports);
    expect(secondState.reportPathById).toEqual(firstState.reportPathById);
  });

  it("keeps loading legacy jobs without structured progress or timing records", async () => {
    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    const legacyJob = createRunningJob();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          books: [],
          chaptersByBookId: {},
          jobs: [legacyJob],
          reports: [],
          reportPathById: {}
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const state = await store.load();

    expect(state.jobs).toHaveLength(1);
    expect(state.jobs[0]).toMatchObject({
      id: "job-1",
      status: "paused",
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 100,
        cacheHitTokens: 0,
        cacheMissTokens: 0
      }
    });
    expect(state.jobs[0].progress).toBeUndefined();
    expect(state.jobs[0].timing).toBeUndefined();
    const persisted = JSON.parse(await fs.readFile(filePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    expect(persisted.jobs[0].usage?.totalTokens).toBe(100);
  });

  it("migrates jobs without a flow version to the staged card flow", async () => {
    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    const legacyJob = {
      ...createRunningJob(),
      status: "completed"
    } as ProjectRuntimeJobRecord;
    delete (legacyJob as Partial<ProjectRuntimeJobRecord>).flowVersion;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          books: [],
          jobs: [legacyJob],
          reports: [],
          reportPathById: {}
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const state = await store.load();

    expect(state.jobs[0].flowVersion).toBe("staged-card-v1");
    const persisted = JSON.parse(await fs.readFile(filePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    expect(persisted.jobs[0].flowVersion).toBe("staged-card-v1");
  });

  it("migrates persisted jobs without a prompt contract version to v1", async () => {
    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    const legacyJob = {
      ...createRunningJob(),
      status: "completed"
    } as ProjectRuntimeJobRecord;
    delete (legacyJob as Partial<ProjectRuntimeJobRecord>).promptContractVersion;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          books: [],
          jobs: [legacyJob],
          reports: [],
          reportPathById: {}
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const state = await store.load();

    expect(state.jobs[0].promptContractVersion).toBe("staged-prompt-v1");
    const persisted = JSON.parse(await fs.readFile(filePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    expect(persisted.jobs[0].promptContractVersion).toBe("staged-prompt-v1");
  });

  it("migrates persisted legacy-direct jobs to the staged card flow without dropping them", async () => {
    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    const legacyJob = {
      ...createRunningJob(),
      status: "completed",
      flowVersion: "legacy-direct-v1"
    };
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify({
        schemaVersion: 1,
        books: [],
        jobs: [legacyJob],
        reports: [],
        reportPathById: {}
      }, null, 2)}\n`,
      "utf8"
    );

    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const state = await store.load();

    expect(state.jobs).toHaveLength(1);
    expect(state.jobs[0]).toMatchObject({ id: legacyJob.id, flowVersion: "staged-card-v1" });
    const persisted = JSON.parse(await fs.readFile(filePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    expect(persisted.jobs[0].flowVersion).toBe("staged-card-v1");
  });

  it("normalizes legacy job model selection and retry policy fields", async () => {
    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    const legacyJob = {
      ...createRunningJob(),
      status: "completed"
    } as ProjectRuntimeJobRecord;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          books: [],
          jobs: [legacyJob],
          reports: [],
          reportPathById: {}
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const state = await store.load();

    expect(state.jobs[0].input).toMatchObject({
      modelSelectionMode: "explicit",
      autoRetryOnFailure: false
    });

    const persisted = JSON.parse(await fs.readFile(filePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    expect(persisted.jobs[0].input).toMatchObject({
      modelSelectionMode: "explicit",
      autoRetryOnFailure: false
    });
  });

  it("normalizes legacy jobs missing template batch size and rewrites runtime state", async () => {
    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    const legacyJob = {
      ...createRunningJob(),
      status: "completed"
    } as ProjectRuntimeJobRecord;
    delete (legacyJob.input as Partial<ProjectRuntimeJobRecord["input"]>).templateBatchSize;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          books: [],
          jobs: [legacyJob],
          reports: [],
          reportPathById: {}
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    const defaultTemplateBatchSize =
      getDefaultConfig().extractionRuleDefaults.templateBatching.maxTemplatesPerCall;
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const state = await store.load();

    expect(state.jobs[0].input.templateBatchSize).toBe(defaultTemplateBatchSize);

    const persisted = JSON.parse(await fs.readFile(filePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    expect(persisted.jobs[0].input.templateBatchSize).toBe(defaultTemplateBatchSize);
  });

  it("normalizes persisted invalid template batch sizes and rewrites runtime state", async () => {
    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    const invalidTemplateBatchSizes = [0, -1, 1.5];
    const jobs = invalidTemplateBatchSizes.map(
      (templateBatchSize, index): ProjectRuntimeJobRecord => ({
        ...createRunningJob(),
        id: `job-${index + 1}`,
        status: "completed",
        input: {
          ...createRunningJob().input,
          templateBatchSize
        }
      })
    );
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          books: [],
          jobs,
          reports: [],
          reportPathById: {}
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    const defaultTemplateBatchSize =
      getDefaultConfig().extractionRuleDefaults.templateBatching.maxTemplatesPerCall;
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const state = await store.load();

    expect(state.jobs.map((job) => job.input.templateBatchSize)).toEqual(
      invalidTemplateBatchSizes.map(() => defaultTemplateBatchSize)
    );

    const persisted = JSON.parse(await fs.readFile(filePath, "utf8")) as {
      jobs: ProjectRuntimeJobRecord[];
    };
    expect(persisted.jobs.map((job) => job.input.templateBatchSize)).toEqual(
      invalidTemplateBatchSizes.map(() => defaultTemplateBatchSize)
    );
  });

  it("returns an empty runtime state when the file is missing or corrupted", async () => {
    const missingStore = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    await expect(missingStore.load()).resolves.toMatchObject({
      schemaVersion: 1,
      books: [],
      jobs: [],
      reports: []
    });

    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "{not-json", "utf8");

    const corruptedStore = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    await expect(corruptedStore.load()).resolves.toMatchObject({
      schemaVersion: 1,
      books: [],
      jobs: [],
      reports: []
    });
  });

  it("persists structured failure codes for retry classification", async () => {
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    await store.saveJob({
      ...createRunningJob(),
      status: "failed",
      progressText: "任务失败",
      failureReason: "candidate candidate-0004 exceeded the rejection limit",
      failureCode: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"
    });

    await expect(store.load()).resolves.toMatchObject({
      jobs: [
        {
          status: "failed",
          failureCode: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"
        }
      ]
    });
  });

  it("reads snapshots without pausing jobs, reconciling reports, or rewriting the runtime file", async () => {
    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    const reportDirectory = path.join(tempRoot, "assets", "books", "book-1", "reports");
    const runningJob = createRunningJob();
    const raw = JSON.stringify({
      schemaVersion: 1,
      books: [createBookRecord()],
      jobs: [runningJob],
      reports: [],
      reportPathById: {}
    });
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.mkdir(reportDirectory, { recursive: true });
    await fs.writeFile(filePath, raw, "utf8");
    await fs.writeFile(path.join(reportDirectory, "角色卡.md"), "### 韩立\n", "utf8");
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });

    const snapshot = await store.readSnapshot();

    expect(snapshot.jobs[0].status).toBe("running");
    expect(snapshot.reports).toEqual([]);
    expect(await fs.readFile(filePath, "utf8")).toBe(raw);
    // Reading a snapshot must not suppress the normal recovery on later load.
    expect((await store.load()).jobs[0].status).toBe("paused");
    expect((await store.load()).reports).toHaveLength(1);
  });

  it("waits for queued mutations and returns independent snapshots of cached running jobs", async () => {
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    const pendingSave = store.saveJob(createRunningJob());
    const snapshot = await store.readSnapshot();
    await pendingSave;

    expect(snapshot.jobs[0].status).toBe("running");
    snapshot.jobs[0].status = "failed";
    snapshot.jobs[0].input.templateIds.push("changed-by-reader");
    const nextSnapshot = await store.readSnapshot();
    expect(nextSnapshot.jobs[0].status).toBe("running");
    expect(nextSnapshot.jobs[0].input.templateIds).toEqual(["pill-analysis"]);
  });

  it("keeps missing snapshots read-only and rejects invalid JSON instead of hiding corruption", async () => {
    const store = createFileProjectRuntimeStore({ projectRoot: tempRoot });
    await expect(store.readSnapshot()).resolves.toMatchObject({ books: [], jobs: [], reports: [] });
    expect(await fs.readdir(tempRoot)).toEqual([]);

    const filePath = path.join(tempRoot, "state", "project-runtime.json");
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "{broken-json", "utf8");
    await expect(store.readSnapshot()).rejects.toThrow(SyntaxError);
    expect(await fs.readFile(filePath, "utf8")).toBe("{broken-json");
  });
});
