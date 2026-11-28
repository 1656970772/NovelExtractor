import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedMockOpenAiRequest {
  authorization?: string;
  body: unknown;
  method?: string;
  url?: string;
}

export interface MockOpenAiCompatibleServer {
  baseUrl: string;
  requests: RecordedMockOpenAiRequest[];
  close(): Promise<void>;
}

export interface MockOpenAiCompatibleServerOptions {
  expectedApiKey?: string;
  expectedModel?: string;
  responseContent?: string;
  totalTokens?: number;
}

export const MOCK_OPENAI_COMPATIBLE_RESPONSE_CONTENT = [
  "### 凝气丹",
  "",
  "- **品阶**：炼气初期",
  "- **功效**：补气、护脉",
  "- **材料**：青灵草、白玉砂、寒潭水",
  "- **备注**：<script>window.e2eUnsafe = true</script> [危险链接](javascript:alert(1))"
].join("\n");

function createToolCall(id: string, name: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    id,
    type: "function",
    function: {
      name,
      arguments: JSON.stringify(args)
    }
  };
}

function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("error", reject);
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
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

export async function startMockOpenAiCompatibleServer(
  options: MockOpenAiCompatibleServerOptions = {}
): Promise<MockOpenAiCompatibleServer> {
  const expectedApiKey = options.expectedApiKey ?? "sk-e2e-mock";
  const expectedModel = options.expectedModel ?? "mock-model";
  const responseContent = options.responseContent ?? MOCK_OPENAI_COMPATIBLE_RESPONSE_CONTENT;
  const totalTokens = options.totalTokens ?? 128;
  const requests: RecordedMockOpenAiRequest[] = [];

  const server = createServer(async (request, response) => {
    const bodyText = await readRequestBody(request);
    const body = bodyText ? JSON.parse(bodyText) : {};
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

    const userContent = body.messages?.find((message: { role: string }) => message.role === "user")?.content;
    const instruction = JSON.parse(userContent ?? "{}").instruction;
    let message: { content: string; tool_calls?: Record<string, unknown>[] };
    switch (instruction?.stage) {
      case "extract":
        message = {
          content: JSON.stringify({
            result: "candidates_found",
            cards: [{
              cardName: "凝气丹",
              summary: "适合炼气初期使用的丹药，可以补气、护脉。",
              cardMarkdown: responseContent,
              evidence: [{ chapterTitle: "第一章 初入坊市", excerpt: "此丹药适合炼气初期修士稳住灵力。" }]
            }]
          })
        };
        break;
      case "scope_review":
        message = {
          content: JSON.stringify({
            candidateId: instruction.requiredCandidateIds[0],
            decision: "accept",
            reason: "候选丹药符合当前模板。"
          })
        };
        break;
      case "match":
        message = {
          content: "",
          tool_calls: [
            createToolCall("call-e2e-match-pill-card", "submit_match_result", {
              result: "new",
              matchedCardIds: [],
              createCandidateCard: true,
              reason: "正式报告尚无凝气丹卡片。"
            })
          ]
        };
        break;
      default:
        response.writeHead(400);
        response.end(JSON.stringify({ error: `unexpected stage ${String(instruction?.stage)}` }));
        return;
    }

    response.writeHead(200);
    response.end(
      JSON.stringify({
        choices: [{ message }],
        usage: {
          prompt_tokens: 39,
          completion_tokens: totalTokens - 39,
          total_tokens: totalTokens
        }
      })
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
