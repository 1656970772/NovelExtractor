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
  concurrencyRamp?: AdaptiveConcurrencyRamp;
  sleep(ms: number): Promise<"elapsed" | "woken">;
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
}

export async function runTemplateBatchPipelines<
  TBatch extends TemplateBatchPipelineBatch,
  TWindow extends TemplateBatchPipelineWindow
>(input: RunTemplateBatchPipelinesInput<TBatch, TWindow>): Promise<void> {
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

            const sleepResult = await input.sleep(input.retryIntervalMs);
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
