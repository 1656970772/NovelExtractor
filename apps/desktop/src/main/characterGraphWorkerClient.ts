/// <reference types="electron-vite/node" />
import type { Worker } from "node:worker_threads";
import { DEFAULT_CHARACTER_GRAPH_POLICY } from "@novel-extractor/config";
import type { CharacterGraphDto } from "../shared/graphTypes";
import type { BuildCharacterGraphInput } from "./characterGraph";

type GraphWorkerMessage =
  | { ok: true; graph: CharacterGraphDto }
  | { ok: false; error: string };

/** Owns one disposable worker; every result, error and timeout ends that worker. */
export function waitForCharacterGraphWorker(worker: Worker, timeoutMs: number): Promise<CharacterGraphDto> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(undefined, new Error("人物图谱整理超时，请稍后重试或缩小角色报告")), timeoutMs);
    timer.unref();

    function finish(graph?: CharacterGraphDto, error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void Promise.resolve().then(() => worker.terminate()).then(() => {
        worker.removeAllListeners();
        if (error) reject(error);
        else resolve(graph!);
      }, (terminationError: unknown) => {
        worker.removeAllListeners();
        reject(error ?? terminationError);
      });
    }

    worker.once("message", (message: GraphWorkerMessage) => {
      if (message?.ok === true && message.graph && typeof message.graph.bookId === "string") {
        finish(message.graph);
      } else if (message?.ok === false && typeof message.error === "string") {
        finish(undefined, new Error(message.error));
      } else {
        finish(undefined, new Error("人物图谱线程返回了无效结果，请重试"));
      }
    });
    worker.once("error", (error) => finish(undefined, error));
    worker.once("messageerror", (error) => finish(undefined, error));
    worker.once("exit", (code) => finish(undefined, new Error(`人物图谱线程提前退出（${code}），请重试`)));
  });
}

export async function buildCharacterGraphInWorker(input: BuildCharacterGraphInput): Promise<CharacterGraphDto> {
  const { default: createWorker } = await import("./characterGraphWorker?nodeWorker");
  const worker = createWorker({ workerData: input });
  return waitForCharacterGraphWorker(worker, (input.policy ?? DEFAULT_CHARACTER_GRAPH_POLICY).graphBuildTimeoutMs);
}
