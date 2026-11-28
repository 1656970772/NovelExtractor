import { describe, expect, it } from "vitest";

import type { ExtractionJob } from "./extractionViewModel";
import {
  filterJobs,
  formatDuration,
  formatTimestamp,
  getBulkRunnableJobs,
  getBulkPausableJobs,
  getJobCardViewModel,
  getFilterCount,
  getEstimatedTotalTimeLabel,
  sortJobQueue,
  JOB_QUEUE_FILTERS
} from "./jobQueueViewModel";

const jobs: ExtractionJob[] = [
  { id: "running-1", status: "running", progressText: "运行中" },
  { id: "pausing-1", status: "pause_requested", progressText: "暂停中" },
  { id: "paused-1", status: "paused", progressText: "暂停中" },
  { id: "failed-1", status: "failed", progressText: "失败" },
  { id: "completed-1", status: "completed", progressText: "完成" },
  { id: "pending-1", status: "pending", progressText: "等待中" }
];

describe("jobQueueViewModel", () => {
  it("prioritizes active runners and then queued jobs while preserving recency within each group", () => {
    const input: ExtractionJob[] = [
      { id: "done", status: "completed", createdAt: "2026-07-04T00:00:00Z" },
      { id: "queued-new", status: "failed", isQueued: true, createdAt: "2026-07-03T00:00:00Z" },
      { id: "running", status: "running", createdAt: "2026-07-01T00:00:00Z" },
      { id: "pausing", status: "pause_requested", createdAt: "2026-07-02T00:00:00Z" },
      { id: "queued-old", status: "pending", isQueued: true, createdAt: "2026-07-01T00:00:00Z" }
    ];
    expect(sortJobQueue(input).map((job) => job.id)).toEqual([
      "pausing", "running", "queued-new", "queued-old", "done"
    ]);
    expect(input[0]!.id).toBe("done");
  });
  it("keeps the configured filter order and counts active pause requests as running", () => {
    expect(JOB_QUEUE_FILTERS.map((filter) => `${filter.label}:${getFilterCount(jobs, filter.key)}`)).toEqual([
      "全部:6",
      "进行中:2",
      "暂停:1",
      "失败:1",
      "已完成:1"
    ]);
  });

  it("filters pending jobs only into the all queue", () => {
    const allJobs = filterJobs(jobs, "all");

    expect(allJobs).toEqual(jobs);
    expect(allJobs).not.toBe(jobs);
    expect(filterJobs(jobs, "running").map((job) => job.id)).toEqual(["running-1", "pausing-1"]);
    expect(filterJobs(jobs, "paused").map((job) => job.id)).toEqual(["paused-1"]);
    expect(filterJobs(jobs, "failed").map((job) => job.id)).toEqual(["failed-1"]);
    expect(filterJobs(jobs, "completed").map((job) => job.id)).toEqual(["completed-1"]);
  });

  it("formats missing, negative, minute, and hour durations", () => {
    expect(formatDuration()).toBe("--");
    expect(formatDuration(Number.NaN)).toBe("--");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("--");
    expect(formatDuration(-1500)).toBe("00:00");
    expect(formatDuration(59_999)).toBe("00:59");
    expect(formatDuration(60_000)).toBe("01:00");
    expect(formatDuration(3_723_000)).toBe("01:02:03");
  });

  it("builds stable card display values from structured job fields", () => {
    const card = getJobCardViewModel({
      id: "job-card",
      status: "running",
      progressText: "窗口 2/5",
      progress: { completedWindowCount: 2, totalWindowCount: 5, percent: 140 },
      timing: {
        completedAt: "2026-07-02T10:12:48.000Z",
        elapsedMs: 332_000,
        estimatedTotalMs: 478_000,
        estimateState: "available"
      } as ExtractionJob["timing"],
      inputSummary: {
        bookDisplayName: "凡人修仙传",
        templateNames: ["丹药分析", "人物关系"],
        modelId: "deepseek-chat"
      }
    });

    expect(card.title).toBe("凡人修仙传");
    expect("templateNamesText" in card).toBe(false);
    expect(card.modelText).toBe("deepseek-chat");
    expect(card.progressCountText).toBe("2 / 5");
    expect(card.progressPercentText).toBe("100%");
    expect(card.progressWidthPercent).toBe(100);
    expect(card.elapsedText).toBe("00:05:32");
    expect(card.estimatedTotalText).toBe("00:07:58");
    expect(card.completedAtText).toBe("2026-07-02 18:12:48");
  });

  it("uses the current clock for running elapsed time without changing the total estimate", () => {
    const card = getJobCardViewModel(
      {
        id: "running-live",
        status: "running",
        timing: {
          startedAt: "2026-07-02T10:00:00.000Z",
          elapsedMs: 5_000,
          estimatedTotalMs: 240_000,
          estimateState: "available"
        } as ExtractionJob["timing"]
      },
      { nowMs: Date.parse("2026-07-02T10:00:12.000Z") }
    );

    expect(card.elapsedText).toBe("00:00:12");
    expect(card.estimatedTotalText).toBe("00:04:00");
  });

  it("keeps pause-requested jobs on the live elapsed timer until they are truly paused", () => {
    const card = getJobCardViewModel(
      {
        id: "pausing-live",
        status: "pause_requested",
        timing: {
          startedAt: "2026-07-02T10:00:00.000Z",
          elapsedMs: 5_000,
          estimatedTotalMs: 240_000,
          estimateState: "available"
        } as ExtractionJob["timing"]
      },
      { nowMs: Date.parse("2026-07-02T10:00:12.000Z") }
    );

    expect(card.elapsedText).toBe("00:00:12");
    expect(card.estimatedTotalText).toBe("00:04:00");
  });

  it("selects pending, paused and failed jobs in FIFO order while excluding queued jobs", () => {
    expect(
      getBulkRunnableJobs([
        { id: "paused-new", status: "paused", createdAt: "2026-07-03T10:00:00.000Z" },
        { id: "failed-old", status: "failed", createdAt: "2026-07-01T10:00:00.000Z" },
        { id: "pending-old", status: "pending", createdAt: "2026-07-02T10:00:00.000Z" },
        { id: "running", status: "running", createdAt: "2026-06-30T10:00:00.000Z" },
        { id: "queued", status: "failed", isQueued: true }
      ]).map((job) => job.id)
    ).toEqual(["failed-old", "pending-old", "paused-new"]);
  });

  it("counts queued jobs as running regardless of their saved status and pauses them first", () => {
    const queuedJobs: ExtractionJob[] = [
      ...jobs,
      { id: "queued-pending", status: "pending", isQueued: true },
      { id: "queued-paused", status: "paused", isQueued: true },
      { id: "queued-failed", status: "failed", isQueued: true }
    ];
    expect(getFilterCount(queuedJobs, "running")).toBe(5);
    expect(getFilterCount(queuedJobs, "paused")).toBe(1);
    expect(getFilterCount(queuedJobs, "failed")).toBe(1);
    expect(getBulkPausableJobs(queuedJobs).map((job) => job.id)).toEqual([
      "queued-pending", "queued-paused", "queued-failed", "running-1"
    ]);
  });

  it("freezes elapsed time while the job is waiting for Token Plan reset", () => {
    const card = getJobCardViewModel(
      {
        id: "token-plan-waiting",
        status: "running",
        timing: {
          startedAt: "2026-07-02T10:00:00.000Z",
          elapsedMs: 127_000,
          elapsedTimerState: "waiting_token_plan",
          elapsedUpdatedAt: "2026-07-02T10:02:07.000Z",
          estimatedTotalMs: 3_190_000,
          estimateState: "available"
        } as ExtractionJob["timing"]
      },
      { nowMs: Date.parse("2026-07-02T13:18:07.000Z") }
    );

    expect(card.elapsedText).toBe("00:02:07");
    expect(card.estimatedTotalText).toBe("00:53:10");
  });

  it("formats timestamps without depending on locale settings", () => {
    expect(formatTimestamp()).toBe("--");
    expect(formatTimestamp("2026-07-02T10:12:48.000Z")).toBe("2026-07-02 18:12:48");
    expect(formatTimestamp("not-an-iso-timestamp-value")).toBe("--");
  });

  it("renders UTC completion timestamps in the current local time zone", () => {
    expect(formatTimestamp("2026-07-05T03:23:30.000Z")).toBe("2026-07-05 11:23:30");
  });

  it("formats frozen card remaining time with three duration segments", () => {
    const card = getJobCardViewModel({
      id: "paused-card",
      status: "paused",
      timing: {
        elapsedMs: 180_000,
        estimatedTotalMs: 420_000,
        estimateState: "frozen"
      } as ExtractionJob["timing"]
    });

    expect(card.estimatedTotalText).toBe("已暂停 00:07:00");
  });

  it("labels frozen paused total time", () => {
    expect(
      getEstimatedTotalTimeLabel({
        id: "paused-frozen",
        status: "paused",
        timing: { estimateState: "frozen", estimatedTotalMs: 420_000 } as ExtractionJob["timing"]
      })
    ).toBe("已暂停 07:00");
  });

  it("labels calculating total time", () => {
    expect(
      getEstimatedTotalTimeLabel({
        id: "running-calculating",
        status: "running",
        timing: { estimateState: "calculating" }
      })
    ).toBe("计算中");
  });

  it("falls back when total time is unavailable", () => {
    expect(getEstimatedTotalTimeLabel({ id: "without-timing", status: "running" })).toBe("--");
    expect(
      getEstimatedTotalTimeLabel({
        id: "unknown",
        status: "running",
        timing: { estimateState: "unknown" }
      })
    ).toBe("--");
    expect(
      getEstimatedTotalTimeLabel({
        id: "failed-stale",
        status: "failed",
        timing: { estimateState: "unknown", estimatedTotalMs: 420_000 } as ExtractionJob["timing"]
      })
    ).toBe("--");
  });
});
