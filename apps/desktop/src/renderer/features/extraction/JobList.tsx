import { useEffect, useState } from "react";
import type { TaskAction } from "@novel-extractor/config";
import { getTaskActionConfig, getTaskStatusConfig } from "@novel-extractor/config";
import { ProgressBar } from "../../components/ProgressBar";
import { JobLogPanel } from "./JobLogPanel";
import type { ExtractionJob } from "./extractionViewModel";
import {
  filterJobs,
  getBulkRunnableJobs,
  getBulkPausableJobs,
  getJobCardViewModel,
  getFilterCount,
  isRuntimeActiveJobStatus,
  sortJobQueue,
  JOB_QUEUE_FILTERS,
  type JobQueueFilter
} from "./jobQueueViewModel";
import { useTransientScrollbar } from "./useTransientScrollbar";

export interface JobListProps {
  jobs: readonly ExtractionJob[];
  activeJobId?: string;
  onJobAction?: (jobId: string, action: TaskAction) => Promise<void>;
  onDeleteJob?: (jobId: string) => Promise<void>;
  onOpenJobLog?: (jobId: string) => Promise<void>;
  onReadJobLog?: (jobId: string) => Promise<string>;
  onOpenOutputDirectory?: (jobId: string) => Promise<void>;
  onRetryPolicyChange?: (jobId: string, autoRetryOnFailure: boolean) => Promise<void>;
}

const STATUS_CONFIG = getTaskStatusConfig();
const TASK_ACTION_CONFIG = getTaskActionConfig();

function canOpenOutputDirectory(job: ExtractionJob): boolean {
  return (
    (job.status === "running" || job.status === "completed") &&
    Boolean(job.output?.canOpenOutputDirectory)
  );
}

export function JobList({
  activeJobId,
  jobs,
  onDeleteJob,
  onJobAction,
  onOpenJobLog,
  onOpenOutputDirectory,
  onReadJobLog,
  onRetryPolicyChange
}: JobListProps) {
  const [deleteCandidate, setDeleteCandidate] = useState<ExtractionJob | null>(null);
  const [activeFilter, setActiveFilter] = useState<JobQueueFilter>("all");
  const [isStartingAll, setIsStartingAll] = useState(false);
  const [isPausingAll, setIsPausingAll] = useState(false);
  const [startAllError, setStartAllError] = useState<string | undefined>();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const sortedJobs = sortJobQueue(jobs);
  const visibleJobs = filterJobs(sortedJobs, activeFilter);
  const bulkRunnableJobs = getBulkRunnableJobs(jobs);
  const bulkPausableJobs = getBulkPausableJobs(jobs);
  const hasRunningTimedJob = jobs.some(
    (job) =>
      isRuntimeActiveJobStatus(job.status) &&
      Boolean(job.timing?.startedAt) &&
      job.timing?.elapsedTimerState !== "waiting_token_plan"
  );
  const listScrollbar = useTransientScrollbar();

  useEffect(() => {
    if (!hasRunningTimedJob) {
      return undefined;
    }

    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);

    return () => window.clearInterval(timer);
  }, [hasRunningTimedJob]);

  function runAction(job: ExtractionJob, action: TaskAction): void {
    if (action === "delete") {
      setDeleteCandidate(job);
      return;
    }

    if (!onJobAction) {
      return;
    }

    void onJobAction(job.id, action).catch(() => undefined);
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteCandidate || !onDeleteJob) {
      setDeleteCandidate(null);
      return;
    }

    try {
      await onDeleteJob(deleteCandidate.id);
      setDeleteCandidate(null);
    } catch {
      // The owning page owns the visible error state, so this boundary only prevents unhandled rejections.
    }
  }

  function openOutputDirectory(job: ExtractionJob): void {
    if (!canOpenOutputDirectory(job)) {
      return;
    }

    void onOpenOutputDirectory?.(job.id).catch(() => undefined);
  }

  function updateRetryPolicy(job: ExtractionJob, checked: boolean): void {
    void onRetryPolicyChange?.(job.id, checked).catch(() => undefined);
  }

  async function startAllRunnableJobs(): Promise<void> {
    if (!onJobAction || isStartingAll || isPausingAll || bulkRunnableJobs.length === 0) {
      return;
    }

    setIsStartingAll(true);
    setStartAllError(undefined);
    let failedCount = 0;

    for (const job of bulkRunnableJobs) {
      try {
        await onJobAction(job.id, job.status === "pending" ? "start" : "resume");
      } catch {
        failedCount += 1;
      }
    }

    if (failedCount > 0) {
      setStartAllError(`${failedCount} 个任务未能加入运行队列`);
    }
    setIsStartingAll(false);
  }

  async function pauseAllJobs(): Promise<void> {
    if (!onJobAction || isStartingAll || isPausingAll || bulkPausableJobs.length === 0) {
      return;
    }
    setIsPausingAll(true);
    setStartAllError(undefined);
    let failedCount = 0;
    for (const job of bulkPausableJobs) {
      try {
        await onJobAction(job.id, "pause");
      } catch {
        failedCount += 1;
      }
    }
    if (failedCount > 0) {
      setStartAllError(`${failedCount} 个任务未能暂停`);
    }
    setIsPausingAll(false);
  }

  return (
    <section className="tool-panel tool-panel--wide jobs-panel" aria-labelledby="jobs-title">
      <div className="panel-heading">
        <h2 id="jobs-title">提取任务</h2>
        <div className="panel-heading__actions">
          <span>{visibleJobs.length} 项</span>
          <button
            className="button button--secondary button--compact jobs-panel__start-all"
            disabled={isStartingAll || isPausingAll || bulkRunnableJobs.length === 0 || !onJobAction}
            onClick={() => {
              void startAllRunnableJobs();
            }}
            type="button"
          >
            {isStartingAll ? "正在启动…" : "开始全部任务"}
          </button>
          <button
            className="button button--secondary button--compact jobs-panel__start-all"
            disabled={isStartingAll || isPausingAll || bulkPausableJobs.length === 0 || !onJobAction}
            onClick={() => { void pauseAllJobs(); }}
            type="button"
          >
            {isPausingAll ? "正在暂停…" : "暂停全部任务"}
          </button>
        </div>
      </div>
      <div className="job-filter-tabs" role="group" aria-label="任务状态筛选">
        {JOB_QUEUE_FILTERS.map((filter) => (
          <button
            aria-pressed={activeFilter === filter.key}
            className="job-filter-tab"
            key={filter.key}
            onClick={() => setActiveFilter(filter.key)}
            type="button"
          >
            <span>{filter.label}</span>
            {" "}
            <span>{getFilterCount(jobs, filter.key)}</span>
          </button>
        ))}
      </div>
      {startAllError ? (
        <p className="form-error jobs-panel__start-all-error" role="alert">
          {startAllError}
        </p>
      ) : null}
      {visibleJobs.length === 0 ? (
        <p className="empty-text">{jobs.length === 0 ? "暂无提取任务" : "当前筛选暂无任务"}</p>
      ) : (
        <ul
          className={[
            "job-list",
            "transient-scrollbar",
            listScrollbar.isScrollbarActive ? "transient-scrollbar--active" : undefined
          ]
            .filter(Boolean)
            .join(" ")}
          onScroll={listScrollbar.onScroll}
        >
          {visibleJobs.map((job) => {
            const statusConfig = STATUS_CONFIG[job.status];
            const visualStatus = job.isQueued ? "pending" : job.status;
            const card = getJobCardViewModel(job, { nowMs });
            const jobRowClassName = [
              "job-row",
              "job-card",
              `job-card--${visualStatus}`,
              job.id === activeJobId ? "job-card--active" : undefined
            ]
              .filter(Boolean)
              .join(" ");
            const shouldShowProgress =
              card.hasStructuredProgress || card.progressText !== card.title;
            const outputDirectoryAction =
              canOpenOutputDirectory(job) ? (
                <button
                  className="button button--secondary button--compact"
                  onClick={() => openOutputDirectory(job)}
                  type="button"
                >
                  打开输出目录
                </button>
              ) : null;

            return (
              <li className={jobRowClassName} key={job.id}>
                <div className="job-card__header">
                  <div className="job-card__identity">
                    <div className="job-card__title-line">
                      <h3 className="job-card__title">{card.title}</h3>
                      <span className={`job-card__status job-card__status--${visualStatus}`}>
                        {job.isQueued ? "排队中" : statusConfig.label}
                      </span>
                    </div>
                    <div className="job-card__meta">
                      <span>模型：{card.modelText}</span>
                    </div>
                  </div>
                  <div className="job-row__actions">
                    {job.status === "pause_requested" ? (
                      <button
                        className="button button--secondary button--compact"
                        disabled
                        type="button"
                      >
                        暂停中
                      </button>
                    ) : null}
                    {(job.isQueued ? ["pause"] as const : statusConfig.allowedActions).map((action) => (
                      <button
                        className="button button--secondary button--compact"
                        key={action}
                        onClick={() => runAction(job, action)}
                        type="button"
                      >
                        {TASK_ACTION_CONFIG[action].label}
                      </button>
                    ))}
                  </div>
                </div>
                {shouldShowProgress ? (
                  <div className="job-card__progress">
                    <div className="job-card__progress-heading">
                      {card.hasStructuredProgress ? (
                        <>
                          <span>{card.progressCountText}</span>
                          {card.progressPercentText ? <strong>{card.progressPercentText}</strong> : null}
                        </>
                      ) : (
                        <span>{card.progressText}</span>
                      )}
                    </div>
                    {card.hasStructuredProgress ? (
                      <ProgressBar
                        indicatorClassName={`job-card__progress-bar--${visualStatus}`}
                        label={`任务进度 ${card.progressPercentText ?? "--"}`}
                        value={card.progressWidthPercent}
                      />
                    ) : null}
                  </div>
                ) : null}
                <div className="job-card__details">
                  {job.isQueued ? <span>{card.progressText}</span> : null}
                  {job.status === "completed" ? (
                    <>
                      <span>耗时：{card.elapsedText}</span>
                      <span>完成时间：{card.completedAtText}</span>
                    </>
                  ) : null}
                  {job.status === "failed" && !job.isQueued ? (
                    <div className="job-card__failure-meta">
                      <span>失败时间：{card.failedAtText}</span>
                      {job.autoRetryOnFailure && card.hasStructuredProgress ? (
                        <span className="job-card__retry-status">{card.progressText}</span>
                      ) : null}
                    </div>
                  ) : null}
                  {isRuntimeActiveJobStatus(job.status) || job.status === "paused" ? (
                    <>
                      <span>已用时：{card.elapsedText}</span>
                      <span>预计总耗时：{card.estimatedTotalText}</span>
                    </>
                  ) : null}
                  {job.tokenText ? <span className="job-row__token">{job.tokenText}</span> : null}
                  {job.failureReason && !job.isQueued ? (
                    <p className="danger-text job-row__failure">{job.failureReason}</p>
                  ) : null}
                </div>
                <div className="job-card__footer">
                  <label className="job-card__retry-toggle">
                    <input
                      checked={Boolean(job.autoRetryOnFailure)}
                      disabled={job.status === "completed" || !onRetryPolicyChange}
                      onChange={(event) => updateRetryPolicy(job, event.currentTarget.checked)}
                      type="checkbox"
                    />
                    <span>失败后自动续跑</span>
                  </label>
                  <JobLogPanel
                    footerActions={outputDirectoryAction}
                    jobId={job.id}
                    logFilePath={job.logFilePath}
                    onOpenLog={onOpenJobLog}
                    onReadLog={onReadJobLog}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {deleteCandidate ? (
        <div className="delete-confirm__backdrop">
          <div
            aria-labelledby="delete-job-title"
            aria-modal="true"
            className="delete-confirm"
            role="dialog"
          >
            <h3 id="delete-job-title">确认删除任务</h3>
            <p>确认后只移除任务记录和运行日志索引。共享报告文件不在本次操作范围内。</p>
            <div className="delete-confirm__actions">
              <button
                className="button button--secondary"
                onClick={() => setDeleteCandidate(null)}
                type="button"
              >
                取消
              </button>
              <button
                className="button button--primary"
                onClick={() => {
                  void confirmDelete();
                }}
                type="button"
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
