import { parentPort, workerData } from "node:worker_threads";
import { buildCharacterGraph, type BuildCharacterGraphInput } from "./characterGraph";

if (!parentPort) throw new Error("人物图谱整理需要在后台线程运行");

try {
  parentPort.postMessage({ ok: true, graph: buildCharacterGraph(workerData as BuildCharacterGraphInput) });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : "人物图谱整理失败" });
} finally {
  parentPort.close();
}
