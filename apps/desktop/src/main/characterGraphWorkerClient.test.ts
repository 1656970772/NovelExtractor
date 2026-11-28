import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { waitForCharacterGraphWorker } from "./characterGraphWorkerClient";

const workers: Worker[] = [];
const spawn = (source: string) => {
  const worker = new Worker(source, { eval: true });
  workers.push(worker);
  return worker;
};

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
});

describe("character graph worker lifecycle", () => {
  it("resolves a result and terminates a worker even if it would otherwise stay alive", async () => {
    const worker = spawn("require('node:worker_threads').parentPort.postMessage({ok:true,graph:{bookId:'book-a'}}); setInterval(() => {}, 1000);");
    await expect(waitForCharacterGraphWorker(worker, 5000)).resolves.toEqual({ bookId: "book-a" });
    expect(worker.threadId).toBe(-1);
    expect(worker.eventNames()).toEqual([]);
  });

  it("rejects reported construction failures and cleans up the worker", async () => {
    const worker = spawn("require('node:worker_threads').parentPort.postMessage({ok:false,error:'invalid report'}); setInterval(() => {}, 1000);");
    await expect(waitForCharacterGraphWorker(worker, 5000)).rejects.toThrow("invalid report");
    expect(worker.threadId).toBe(-1);
  });

  it("rejects unexpected worker errors and exits without a result", async () => {
    const errorWorker = spawn("throw new Error('worker crashed')");
    await expect(waitForCharacterGraphWorker(errorWorker, 5000)).rejects.toThrow("worker crashed");
    const exitedWorker = spawn("process.exit(2)");
    await expect(waitForCharacterGraphWorker(exitedWorker, 5000)).rejects.toThrow("提前退出（2）");
    expect(errorWorker.threadId).toBe(-1);
    expect(exitedWorker.threadId).toBe(-1);
  });

  it("terminates timed-out work instead of leaving a background thread alive", async () => {
    const worker = spawn("while(true) {}");
    await expect(waitForCharacterGraphWorker(worker, 30)).rejects.toThrow("整理超时");
    expect(worker.threadId).toBe(-1);
    expect(worker.eventNames()).toEqual([]);
  });

  it("rejects malformed worker messages", async () => {
    const worker = spawn("require('node:worker_threads').parentPort.postMessage({unexpected:true}); setInterval(() => {}, 1000);");
    await expect(waitForCharacterGraphWorker(worker, 5000)).rejects.toThrow("无效结果");
    expect(worker.threadId).toBe(-1);
  });
});
