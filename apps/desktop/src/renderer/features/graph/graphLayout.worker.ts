import { computeGraphLayout } from "./graphLayout";
import type { GraphLayoutInput, GraphLayoutReply } from "./graphLayout";

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<GraphLayoutInput>) => void) | null;
  postMessage(reply: GraphLayoutReply): void;
};

workerScope.onmessage = (event) => {
  try {
    workerScope.postMessage({ result: computeGraphLayout(event.data) });
  } catch (error) {
    workerScope.postMessage({ error: error instanceof Error ? error.message : "人物网络布局失败" });
  }
};
