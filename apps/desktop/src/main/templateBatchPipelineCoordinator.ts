import type { TemplateBatchSchedulingStrategy } from "@novel-extractor/config";
import type { TokenUsage } from "@novel-extractor/jobs";
import type {
  AdaptiveConcurrencyRamp,
  AdaptiveConcurrencySnapshot
} from "./adaptiveConcurrencyRamp";

export class TemplateBatchPipelineAbortError extends Error {
  constructor(
    message: string,
    readonly code: "cancelled" | "deleted" | "fatal_config",
    readonly failureCode?: string
  ) {
    super(message);
  }
}

export interface TemplateBatchPipelineBatch {
  batchId: string;
  batchIndex: number;
}

export interface TemplateBatchPipelineWindow {
  windowId: string;
}

export interface TemplateBatchPipelineProcessResult {
  completedTemplateTargetCount: number;
  skippedTemplateTargetCount: number;
  executedTemplateTargetCount: number;
  /** Portion of completed/skipped already included in the runtime's durable coverage baseline. */
  previouslyCoveredTemplateTargetCount?: number;
  executedWindowElapsedMs?: number;
  usage: TokenUsage;
  usageAlreadyPersisted?: boolean;
}

export interface RunTemplateBatchPipelinesInput<
  TBatch extends TemplateBatchPipelineBatch,
  TWindow extends TemplateBatchPipelineWindow
> {
  batches: readonly TBatch[];
  windows: readonly TWindow[];
  retryIntervalMs: number;
  schedulingStrategy?: TemplateBatchSchedulingStrategy;
  /** Window-index lead allowed when dispatching the next window. Defaults to 3. */
  maxLeadWindows?: number;
  concurrencyRamp?: AdaptiveConcurrencyRamp;
  sleep(ms: number): Promise<"elapsed" | "woken">;
  now?(): number;
  onConcurrencyChanged?(snapshot: AdaptiveConcurrencySnapshot): Promise<void> | void;
  onFatalStop?(error: unknown): void;
  waitForRunPermission?(): Promise<void>;
  shouldAbort?(): TemplateBatchPipelineAbortError | null;
  processWindow(input: { batch: TBatch; window: TWindow; windowIndex: number }): Promise<TemplateBatchPipelineProcessResult>;
  onProgress(progress: {
    batch: TBatch;
    window: TWindow;
    windowIndex: number;
    completedTemplateTargetCount: number;
    skippedTemplateTargetCount: number;
    executedTemplateTargetCount: number;
    previouslyCoveredTemplateTargetCount?: number;
    executedWindowElapsedMs?: number;
    usage: TokenUsage;
    usageAlreadyPersisted?: boolean;
  }): Promise<void> | void;
  onBatchFailure(input: {
    batch: TBatch;
    window: TWindow;
    windowIndex: number;
    error: unknown;
    nextRetryDelayMs: number;
  }): Promise<void> | void;
  onRetryWaitCompleted?(input: {
    batch: TBatch;
    window: TWindow;
    windowIndex: number;
    retryDelayMs: number;
    sleepResult: "elapsed" | "woken";
    actualWaitMs: number;
    wakeDelayMs: number;
  }): Promise<void> | void;
}

export async function runTemplateBatchPipelines<
  TBatch extends TemplateBatchPipelineBatch,
  TWindow extends TemplateBatchPipelineWindow
>(input: RunTemplateBatchPipelinesInput<TBatch, TWindow>): Promise<void> {
  const maxLeadWindows = input.maxLeadWindows ?? 3;
  if (!Number.isInteger(maxLeadWindows) || maxLeadWindows < 0) {
    throw new RangeError("maxLeadWindows must be a non-negative integer");
  }

  let abortedError: TemplateBatchPipelineAbortError | null = null;
  let fatalError: unknown;
  let hasFatalError = false;

  function readAbort(): TemplateBatchPipelineAbortError | null {
    return abortedError ?? input.shouldAbort?.() ?? null;
  }

  function rememberAbort(error: TemplateBatchPipelineAbortError): void {
    abortedError ??= error;
  }

  function rememberFatal(error: unknown): void {
    if (!hasFatalError) {
      fatalError = error;
      hasFatalError = true;
      try {
        input.onFatalStop?.(error);
      } catch {
        // Preserve the original fatal error; waking waiters is best-effort.
      }
    }
  }

  function throwIfStopped(): void {
    if (hasFatalError) {
      throw fatalError;
    }
    const error = readAbort();
    if (error) {
      throw error;
    }
  }

  async function waitForRunPermission(): Promise<void> {
    await input.waitForRunPermission?.();
    throwIfStopped();
  }

  async function waitForBatchRetry(
    batch: TBatch,
    window: TWindow,
    windowIndex: number
  ): Promise<"elapsed" | "woken"> {
    const now = input.now ?? Date.now;
    const waitStartedAtMs = now();
    const sleepResult = await input.sleep(input.retryIntervalMs);
    const actualWaitMs = Math.max(0, now() - waitStartedAtMs);
    await input.onRetryWaitCompleted?.({
      batch,
      window,
      windowIndex,
      retryDelayMs: input.retryIntervalMs,
      sleepResult,
      actualWaitMs,
      wakeDelayMs: Math.max(0, actualWaitMs - input.retryIntervalMs)
    });
    return sleepResult;
  }

  async function runBatch(batch: TBatch): Promise<void> {
    try {
      for (let windowIndex = 0; windowIndex < input.windows.length; windowIndex += 1) {
        throwIfStopped();
        await waitForRunPermission();

        const window = input.windows[windowIndex];
        while (true) {
          throwIfStopped();
          let result: TemplateBatchPipelineProcessResult;
          try {
            result = await input.processWindow({ batch, window, windowIndex });
          } catch (error) {
            if (error instanceof TemplateBatchPipelineAbortError) {
              rememberAbort(error);
              return;
            }

            await input.onBatchFailure({
              batch,
              window,
              windowIndex,
              error,
              nextRetryDelayMs: input.retryIntervalMs
            });
            throwIfStopped();

            const sleepResult = await waitForBatchRetry(batch, window, windowIndex);
            throwIfStopped();
            if (sleepResult === "woken") {
              await waitForRunPermission();
            }
            continue;
          }

          await input.onProgress({
            batch,
            window,
            windowIndex,
            completedTemplateTargetCount: result.completedTemplateTargetCount,
            skippedTemplateTargetCount: result.skippedTemplateTargetCount,
            executedTemplateTargetCount: result.executedTemplateTargetCount,
            previouslyCoveredTemplateTargetCount: result.previouslyCoveredTemplateTargetCount,
            executedWindowElapsedMs: result.executedWindowElapsedMs,
            usage: result.usage,
            usageAlreadyPersisted: result.usageAlreadyPersisted
          });
          if (
            result.executedTemplateTargetCount > 0 &&
            input.concurrencyRamp?.recordSuccess()
          ) {
            await input.onConcurrencyChanged?.(input.concurrencyRamp.snapshot());
            startWorkers();
          }
          throwIfStopped();
          break;
        }
      }
    } catch (error) {
      if (error instanceof TemplateBatchPipelineAbortError) {
        rememberAbort(error);
        return;
      }
      rememberFatal(error);
      throw error;
    }
  }

  async function runLeastServedRoundRobin(): Promise<void> {
    type BatchState = {
      batch: TBatch;
      windowIndex: number;
      servedTemplateTargetCount: number;
      readySequence: number;
      status: "ready" | "running" | "retrying" | "done";
      skipNextPermissionCheck: boolean;
    };

    let nextReadySequence = input.batches.length;
    let activeWindowCount = 0;
    let retryWaiterCount = 0;
    let schedulerDone = false;
    let resolveSchedulerDone: (() => void) | undefined;
    const allSchedulerWorkDone = new Promise<void>((resolve) => {
      resolveSchedulerDone = resolve;
    });
    const states: BatchState[] = input.batches.map((batch, index) => ({
      batch,
      windowIndex: 0,
      servedTemplateTargetCount: 0,
      readySequence: index,
      status: input.windows.length > 0 ? "ready" : "done",
      skipNextPermissionCheck: false
    }));

    function targetConcurrency(): number {
      return Math.min(
        input.batches.length,
        input.concurrencyRamp?.snapshot().currentConcurrency ?? input.batches.length
      );
    }

    function allBatchesDone(): boolean {
      return states.every((state) => state.status === "done");
    }

    function minimumRunnableWindowIndex(): number | undefined {
      let minimum: number | undefined;
      for (const state of states) {
        if (state.status === "done" || state.status === "retrying") {
          continue;
        }
        minimum =
          minimum === undefined
            ? state.windowIndex
            : Math.min(minimum, state.windowIndex);
      }
      return minimum;
    }

    function finishSchedulerIfDone(): void {
      if (
        !schedulerDone &&
        activeWindowCount === 0 &&
        retryWaiterCount === 0 &&
        (allBatchesDone() || hasFatalError || abortedError)
      ) {
        schedulerDone = true;
        resolveSchedulerDone?.();
      }
    }

    function selectNextReadyBatch(): BatchState | undefined {
      const minimumWindowIndex = minimumRunnableWindowIndex();
      if (minimumWindowIndex === undefined) {
        return undefined;
      }
      let selected: BatchState | undefined;
      for (const state of states) {
        if (
          state.status !== "ready" ||
          (state.windowIndex !== minimumWindowIndex &&
            state.windowIndex - minimumWindowIndex >= maxLeadWindows)
        ) {
          continue;
        }
        if (
          !selected ||
          state.servedTemplateTargetCount < selected.servedTemplateTargetCount ||
          (state.servedTemplateTargetCount === selected.servedTemplateTargetCount &&
            state.readySequence < selected.readySequence)
        ) {
          selected = state;
        }
      }
      return selected;
    }

    function rememberRunError(error: unknown): void {
      if (error instanceof TemplateBatchPipelineAbortError) {
        rememberAbort(error);
      } else {
        rememberFatal(error);
      }
    }

    function startRetryWait(state: BatchState): void {
      state.status = "retrying";
      retryWaiterCount += 1;
      void (async () => {
        try {
          const window = input.windows[state.windowIndex];
          const sleepResult = await waitForBatchRetry(
            state.batch,
            window,
            state.windowIndex
          );
          throwIfStopped();
          if (sleepResult === "woken") {
            await waitForRunPermission();
          }
          throwIfStopped();
          state.skipNextPermissionCheck = true;
          state.readySequence = nextReadySequence;
          nextReadySequence += 1;
          state.status = "ready";
        } catch (error) {
          rememberRunError(error);
          state.status = "done";
        } finally {
          retryWaiterCount -= 1;
          startReadyWindows();
          finishSchedulerIfDone();
        }
      })();
    }

    async function runWindow(state: BatchState): Promise<void> {
      try {
        throwIfStopped();
        if (state.skipNextPermissionCheck) {
          state.skipNextPermissionCheck = false;
        } else {
          await waitForRunPermission();
        }

        const windowIndex = state.windowIndex;
        const window = input.windows[windowIndex];
        let result: TemplateBatchPipelineProcessResult;
        try {
          result = await input.processWindow({ batch: state.batch, window, windowIndex });
        } catch (error) {
          if (error instanceof TemplateBatchPipelineAbortError) {
            throw error;
          }

          await input.onBatchFailure({
            batch: state.batch,
            window,
            windowIndex,
            error,
            nextRetryDelayMs: input.retryIntervalMs
          });
          throwIfStopped();
          startRetryWait(state);
          return;
        }

        await input.onProgress({
          batch: state.batch,
          window,
          windowIndex,
          completedTemplateTargetCount: result.completedTemplateTargetCount,
          skippedTemplateTargetCount: result.skippedTemplateTargetCount,
          executedTemplateTargetCount: result.executedTemplateTargetCount,
          previouslyCoveredTemplateTargetCount: result.previouslyCoveredTemplateTargetCount,
          executedWindowElapsedMs: result.executedWindowElapsedMs,
          usage: result.usage,
          usageAlreadyPersisted: result.usageAlreadyPersisted
        });

        state.servedTemplateTargetCount += Math.max(
          0,
          result.completedTemplateTargetCount -
            (result.previouslyCoveredTemplateTargetCount ?? 0)
        );
        if (
          result.executedTemplateTargetCount > 0 &&
          input.concurrencyRamp?.recordSuccess()
        ) {
          await input.onConcurrencyChanged?.(input.concurrencyRamp.snapshot());
        }
        throwIfStopped();

        state.windowIndex += 1;
        if (state.windowIndex >= input.windows.length) {
          state.status = "done";
        } else {
          state.readySequence = nextReadySequence;
          nextReadySequence += 1;
          state.status = "ready";
        }
      } catch (error) {
        rememberRunError(error);
        state.status = "done";
      }
    }

    function startReadyWindows(): void {
      const abortError = readAbort();
      if (abortError) {
        rememberAbort(abortError);
      }

      while (
        !hasFatalError &&
        !abortedError &&
        activeWindowCount < targetConcurrency()
      ) {
        const state = selectNextReadyBatch();
        if (!state) {
          break;
        }
        state.status = "running";
        activeWindowCount += 1;
        void runWindow(state)
          .catch((error) => {
            rememberRunError(error);
            state.status = "done";
          })
          .finally(() => {
            activeWindowCount -= 1;
            startReadyWindows();
            finishSchedulerIfDone();
          });
      }
      finishSchedulerIfDone();
    }

    startReadyWindows();
    await allSchedulerWorkDone;
  }

  if ((input.schedulingStrategy ?? "least_served_round_robin") === "least_served_round_robin") {
    await runLeastServedRoundRobin();
    if (hasFatalError) {
      throw fatalError;
    }
    if (abortedError) {
      throw abortedError;
    }
    return;
  }

  let nextBatchIndex = 0;
  let activeWorkers = 0;
  let workersDone = false;
  let resolveWorkersDone: (() => void) | undefined;
  const allWorkersDone = new Promise<void>((resolve) => {
    resolveWorkersDone = resolve;
  });

  function targetConcurrency(): number {
    return Math.min(
      input.batches.length,
      input.concurrencyRamp?.snapshot().currentConcurrency ?? input.batches.length
    );
  }

  function finishWorkersIfDone(): void {
    if (
      !workersDone &&
      activeWorkers === 0 &&
      (nextBatchIndex >= input.batches.length || hasFatalError || abortedError)
    ) {
      workersDone = true;
      resolveWorkersDone?.();
    }
  }

  async function runWorker(): Promise<void> {
    while (!hasFatalError) {
      const abortError = readAbort();
      if (abortError) {
        rememberAbort(abortError);
        return;
      }

      const batch = input.batches[nextBatchIndex];
      if (!batch) {
        return;
      }
      nextBatchIndex += 1;
      await runBatch(batch);
    }
  }

  function startWorkers(): void {
    const abortError = readAbort();
    if (abortError) {
      rememberAbort(abortError);
    }

    while (
      !hasFatalError &&
      !abortedError &&
      activeWorkers < targetConcurrency() &&
      nextBatchIndex < input.batches.length
    ) {
      activeWorkers += 1;
      void runWorker()
        .catch((error) => {
          rememberFatal(error);
        })
        .finally(() => {
          activeWorkers -= 1;
          if (!hasFatalError && !abortedError) {
            startWorkers();
          }
          finishWorkersIfDone();
        });
    }
    finishWorkersIfDone();
  }

  startWorkers();
  await allWorkersDone;
  if (hasFatalError) {
    throw fatalError;
  }
  if (abortedError) {
    throw abortedError;
  }
}
