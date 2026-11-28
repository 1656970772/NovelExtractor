import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getDefaultConfig } from "@novel-extractor/config";
import type { ApiKeyRef, ProviderConfig } from "@novel-extractor/domain";
import * as templatePromptProfile from "@novel-extractor/extraction/templatePromptProfile";
import type { JobRuntime, JobRuntimeState } from "@novel-extractor/jobs";
import { hashReportContent, parseReportCards } from "@novel-extractor/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryCredentialStore } from "./credentials";
import { createMiniMaxTokenPlanWaitGate } from "./minimaxTokenPlanWaitGate";
import type { StagedCardProcessingState } from "./stagedCardArtifacts";
import { StagedCardPipelineError } from "./stagedCardPipeline";
import { createTaskTextLogger } from "./taskTextLogger";
import { createWindowRunService, summarizeStagedScopeReviews } from "./windowRunService";
import { toReportCardIndexIdentity } from "./templateBatchArtifacts";

const scratchDirs: string[] = [];
function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function toReportCardIndexPath(projectRoot: string, outputFileName: string): string {
  const normalizedOutputFileName = outputFileName.replace(/\\/gu, "/");
  const reportRelativePath = `assets/books/book-1/reports/${normalizedOutputFileName}`;
  const reportIdentity = toReportCardIndexIdentity(reportRelativePath, normalizedOutputFileName);
  return path.join(projectRoot, "metadata", "card-index", "book-1", `${reportIdentity}.index.json`);
}

afterEach(async () => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { force: true, recursive: true });
    }
  }
});

describe("window run coverage context", () => {
  it("summarizes durable scope decisions without confusing later candidate status", () => {
    const candidates: StagedCardProcessingState["candidates"] = [
      {
        candidateId: "accepted-and-written",
        ordinal: 0,
        status: "written_new",
        scopeReview: {
          result: "accepted",
          reason: "符合模板。",
          reviewedAt: "2026-08-19T00:00:00.000Z",
          templateHash: "template-hash",
          candidateHash: "candidate-hash-1",
          evidenceHash: "evidence-hash-1"
        }
      },
      {
        candidateId: "rejected",
        ordinal: 1,
        status: "rejected_out_of_scope",
        scopeReview: {
          result: "rejected_out_of_scope",
          reason: "不属于模板。",
          reviewedAt: "2026-08-19T00:00:00.000Z",
          templateHash: "template-hash",
          candidateHash: "candidate-hash-2",
          evidenceHash: "evidence-hash-2"
        }
      },
      {
        candidateId: "uncertain",
        ordinal: 2,
        status: "scope_uncertain",
        scopeReview: {
          result: "uncertain",
          reason: "证据不足。",
          reviewedAt: "2026-08-19T00:00:00.000Z",
          templateHash: "template-hash",
          candidateHash: "candidate-hash-3",
          evidenceHash: "evidence-hash-3"
        }
      },
      { candidateId: "sensitive", ordinal: 3, status: "skipped_sensitive" },
      { candidateId: "pending", ordinal: 4, status: "pending_scope_review" }
    ];

    expect(summarizeStagedScopeReviews({ candidates })).toEqual({
      extracted: 5,
      accepted: 1,
      rejected: 1,
      uncertain: 1,
      pending: 1,
      skipped: 1
    });
  });

  it("logs V2 scope-review counts for each production template window", async () => {
    const projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "novel-extractor-scope-review-log-")
    );
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const append = vi.fn(async () => {});
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const system = String(
        messagesOf(body).find((message) => message.role === "system")?.content ?? ""
      );
      if (!system.includes("独立中间卡片")) {
        throw new Error(`unexpected staged request: ${system}`);
      }
      return new Response(
        JSON.stringify(
          createChatCompletionResponse({
            content: JSON.stringify({
              result: "no_relevant_candidates",
              reason: "当前窗口没有符合模板的候选。",
              cards: []
            })
          })
        ),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const template = createTemplate({
      id: "template-1",
      name: "人物",
      fileName: "人物.md"
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-19T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({ projectRoot, templates: [template] }),
        job: {
          ...createWindowRunJob({ templateIds: [template.id] }),
          promptContractVersion: "staged-prompt-v2"
        }
      })
    ).resolves.toMatchObject({ ok: true });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(
      ["上下文", "候选模板准入统计"],
      expect.objectContaining({
        窗口: "1/1",
        模板ID: template.id,
        报告文件: template.fileName,
        提取候选数: 0,
        准入通过数: 0,
        越界拒绝数: 0,
        不确定数: 0,
        待审核数: 0,
        敏感跳过数: 0
      })
    );
    expect(append).toHaveBeenCalledWith(
      ["大模型返回"],
      expect.objectContaining({
        阶段: "extract",
        请求耗时毫秒: expect.any(Number),
        交互总耗时毫秒: expect.any(Number),
        请求日志写入耗时毫秒: expect.any(Number),
        请求日志写入累计耗时毫秒: expect.any(Number)
      })
    );
    expect(append).toHaveBeenCalledWith(
      ["性能", "覆盖索引持久化"],
      expect.objectContaining({
        全局索引耗时毫秒: expect.any(Number),
        批次索引耗时毫秒: expect.any(Number),
        总耗时毫秒: expect.any(Number),
        进程RSS字节: expect.any(Number),
        堆已用字节: expect.any(Number)
      })
    );
  });

  it("switches to the next provider default model after a MiniMax HTTP 529 overload", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-auto-model-switch-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const minimaxKeyRef = credentialStore.saveApiKey({
      providerConfigId: "minimax-provider",
      apiKey: "sk-minimax"
    });
    const deepSeekKeyRef = credentialStore.saveApiKey({
      providerConfigId: "deepseek-provider",
      apiKey: "sk-deepseek"
    });
    const providers = [
      createProviderConfig(minimaxKeyRef, {
        id: "minimax-provider",
        baseUrl: "https://minimax.local/v1",
        modelId: "minimax-chat",
        displayName: "MiniMax"
      }),
      createProviderConfig(deepSeekKeyRef, {
        id: "deepseek-provider",
        baseUrl: "https://deepseek.local/v1",
        modelId: "deepseek-chat",
        displayName: "DeepSeek"
      })
    ];
    const requestUrls: string[] = [];
    const requestBodies: Record<string, unknown>[] = [];
    const append = vi.fn(async () => {});
    const onModelCandidateChanged = vi.fn();
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requestUrls.push(String(url));
      requestBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);

      if (requestUrls.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: "server_error",
              message: "当前服务集群负载较高，请稍后重试，感谢您的耐心等待。 (2064)"
            }
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 529
          }
        );
      }

      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });

    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onModelCandidateChanged,
      onRuntimeState: async () => {},
      providerStore: createProviderStore(providers),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: createWindowRunJob({
        modelId: "minimax-chat",
        modelSelectionMode: "auto",
        providerConfigId: "minimax-provider",
        templateIds: ["template-1"]
      })
    });

    expect(result.ok).toBe(true);
    expect(requestUrls).toEqual([
      "https://minimax.local/v1/chat/completions",
      "https://deepseek.local/v1/chat/completions"
    ]);
    expect(requestBodies[1]).toMatchObject({ model: "deepseek-chat" });
    expect(append).toHaveBeenCalledWith(
      ["上下文", "模型切换"],
      expect.objectContaining({
        从: expect.stringContaining("MiniMax / minimax-chat"),
        到: expect.stringContaining("DeepSeek / deepseek-chat")
      })
    );
    expect(
      onModelCandidateChanged.mock.calls.map(([event]) => event.candidate.modelId)
    ).toEqual(["deepseek-chat", "minimax-chat"]);
  }, 20000);

  it("keeps switching through ordinary fallback failures after the primary model is sensitive", async () => {
    const projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "novel-extractor-sensitive-model-switch-")
    );
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const firstKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-first",
      apiKey: "sk-first"
    });
    const secondKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-second",
      apiKey: "sk-second"
    });
    const firstProvider = createProviderConfig(firstKeyRef, {
      id: "provider-first",
      baseUrl: "https://first.local/v1",
      modelId: "model-first",
      displayName: "首选供应商"
    });
    firstProvider.models.push({
      id: "model-first-alternate",
      displayName: "同供应商备用模型",
      enabled: true,
      isDefault: false
    });
    const providers = [
      firstProvider,
      createProviderConfig(secondKeyRef, {
        id: "provider-second",
        baseUrl: "https://second.local/v1",
        modelId: "model-second",
        displayName: "备用供应商"
      })
    ];
    const requestUrls: string[] = [];
    const requestBodies: Record<string, unknown>[] = [];
    const append = vi.fn(async () => {});
    const onModelCandidateChanged = vi.fn();
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requestUrls.push(String(url));
      requestBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (requestUrls.length === 1) {
        return createSensitiveInputResponse();
      }
      if (requestUrls.length === 2) {
        return new Response(
          JSON.stringify({ error: { code: "invalid_request", message: "ordinary fallback failure" } }),
          { headers: { "Content-Type": "application/json" }, status: 400, statusText: "Bad Request" }
        );
      }
      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onModelCandidateChanged,
      onRuntimeState: async () => {},
      providerStore: createProviderStore(providers),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({
          projectRoot,
          templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
        }),
        job: createWindowRunJob({
          modelId: "model-first",
          modelSelectionMode: "explicit",
          providerConfigId: "provider-first",
          templateIds: ["template-1"]
        })
      })
    ).resolves.toMatchObject({ ok: true });

    expect(requestUrls).toEqual([
      "https://first.local/v1/chat/completions",
      "https://first.local/v1/chat/completions",
      "https://second.local/v1/chat/completions"
    ]);
    expect(requestBodies.map((body) => body.model)).toEqual([
      "model-first",
      "model-first-alternate",
      "model-second"
    ]);
    expect(append).toHaveBeenCalledWith(
      ["上下文", "模型切换"],
      expect.objectContaining({
        原因: "sensitive_input",
        从: expect.stringContaining("首选供应商 / model-first"),
        到: expect.stringContaining("同供应商备用模型")
      })
    );
    expect(append).toHaveBeenCalledWith(
      ["上下文", "模型切换"],
      expect.objectContaining({
        原因: "message_fragment",
        从: expect.stringContaining("同供应商备用模型"),
        到: expect.stringContaining("备用供应商 / model-second")
      })
    );
    expect(onModelCandidateChanged).toHaveBeenCalledTimes(3);
    expect(onModelCandidateChanged).toHaveBeenCalledWith({
      jobId: "job-1",
      candidate: expect.objectContaining({
        providerConfigId: "provider-second",
        modelId: "model-second"
      })
    });
  }, 20000);

  it("clears sensitive recovery before processing the next candidate artifact", async () => {
    const projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "novel-extractor-sensitive-candidate-scope-")
    );
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const primaryKeyRef = credentialStore.saveApiKey({
      providerConfigId: "primary-provider",
      apiKey: "sk-primary"
    });
    const fallbackKeyRef = credentialStore.saveApiKey({
      providerConfigId: "fallback-provider",
      apiKey: "sk-fallback"
    });
    const requestBodies: Record<string, unknown>[] = [];
    const append = vi.fn(async () => {});
    const onModelCandidateChanged = vi.fn();
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (requestBodies.length === 1) {
        return createSensitiveInputResponse();
      }
      return new Response(JSON.stringify(createChatCompletionResponse({ content: "{}" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-27T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onModelCandidateChanged,
      onRuntimeState: async () => {},
      providerStore: createProviderStore([
        createProviderConfig(primaryKeyRef, {
          id: "primary-provider",
          baseUrl: "https://primary.local/v1",
          modelId: "primary-model",
          displayName: "Primary"
        }),
        createProviderConfig(fallbackKeyRef, {
          id: "fallback-provider",
          baseUrl: "https://fallback.local/v1",
          modelId: "fallback-model",
          displayName: "Fallback"
        })
      ]),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        const completeScopeReview = async (candidateId: string) =>
          input.model.complete({
            stage: "scope_review",
            context: {
              messages: [{ role: "user", content: candidateId }],
              toolNames: [],
              manifest: {
                stage: "scope_review",
                promptKind: "scope_review",
                windowId: "1",
                templateId: "template-1",
                candidateId,
                scopeReviewAttempt: 1,
                includedArtifacts: [
                  { name: "candidate", hash: candidateId, charCount: candidateId.length }
                ],
                containsRawNovelText: false,
                enabledTools: [],
                inputChars: candidateId.length,
                estimatedOutputChars: 10,
                interactionChars: candidateId.length + 10,
                budgetChars: 10_000
              }
            },
            toolNames: [],
            toolChoice: "none"
          });

        await completeScopeReview("candidate-0003");
        expect(input.retryModelFallback?.sensitiveRecoveryManifest?.()).toMatchObject({
          candidateId: "candidate-0003"
        });
        await completeScopeReview("candidate-0004");
        expect(input.retryModelFallback?.sensitiveRecoveryManifest?.()).toBeUndefined();
        return {
          status: "completed",
          coverageOutcome: "no_update",
          reportIndexConsistent: true
        };
      }
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: createWindowRunJob({
        modelId: "primary-model",
        modelSelectionMode: "explicit",
        providerConfigId: "primary-provider",
        templateIds: ["template-1"]
      })
    });

    expect(result.ok).toBe(true);
    expect(requestBodies.map((body) => body.model)).toEqual([
      "primary-model",
      "fallback-model",
      "primary-model"
    ]);
    expect(onModelCandidateChanged.mock.calls.map(([event]) => event.candidate.modelId)).toEqual([
      "fallback-model",
      "primary-model"
    ]);
    expect(append).toHaveBeenCalledWith(
      ["上下文", "模型切换"],
      expect.objectContaining({ 原因: "sensitive_request_scope_ended" })
    );
  }, 20_000);

  it("always switches to a new model for sensitive input in explicit mode", async () => {
    const projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "novel-extractor-sensitive-model-switch-disabled-")
    );
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const firstKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-first",
      apiKey: "sk-first"
    });
    const secondKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-second",
      apiKey: "sk-second"
    });
    const requestUrls: string[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async (url: string | URL | Request) => {
        requestUrls.push(String(url));
        return createSensitiveInputResponse();
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore([
        createProviderConfig(firstKeyRef, {
          id: "provider-first",
          baseUrl: "https://first.local/v1",
          modelId: "model-first"
        }),
        createProviderConfig(secondKeyRef, {
          id: "provider-second",
          baseUrl: "https://second.local/v1",
          modelId: "model-second"
        })
      ]),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({
          projectRoot,
          templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
        }),
        job: createWindowRunJob({
          modelId: "model-first",
          modelSelectionMode: "explicit",
          providerConfigId: "provider-first",
          templateIds: ["template-1"]
        })
      })
    ).resolves.toMatchObject({ ok: true });

    expect(requestUrls.some((url) => url.startsWith("https://first.local/"))).toBe(true);
    expect(requestUrls.some((url) => url.startsWith("https://second.local/"))).toBe(true);
  }, 20000);

  it("keeps auto fallback state independent for each parallel template batch", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-auto-model-batch-isolation-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const providerAKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-a",
      apiKey: "sk-provider-a"
    });
    const providerBKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-b",
      apiKey: "sk-provider-b"
    });
    const providers = [
      createProviderConfig(providerAKeyRef, {
        id: "provider-a",
        baseUrl: "https://provider-a.local/v1",
        modelId: "model-a",
        displayName: "Provider A"
      }),
      createProviderConfig(providerBKeyRef, {
        id: "provider-b",
        baseUrl: "https://provider-b.local/v1",
        modelId: "model-b",
        displayName: "Provider B"
      })
    ];
    const templates = [
      createTemplate({ id: "template-1", name: "报告一", fileName: "报告一.md" }),
      createTemplate({ id: "template-2", name: "报告二", fileName: "报告二.md" })
    ];
    const requestRecords: Array<{ templateId: string; url: string; model: unknown }> = [];
    const failedInitialProviderTemplates = new Set<string>();
    const append = vi.fn(async () => {});
    const onModelCandidateChanged = vi.fn();
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const userPrompt = messagesOf(body).find((message) => message.role === "user")?.content as string | undefined;
      const templateId = userPrompt?.includes("报告二.md") ? "template-2" : "template-1";
      const record = { templateId, url: String(url), model: body.model };
      requestRecords.push(record);

      if (record.url === "https://provider-a.local/v1/chat/completions" && !failedInitialProviderTemplates.has(templateId)) {
        failedInitialProviderTemplates.add(templateId);
        return new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
          headers: { "Content-Type": "application/json" },
          status: 429
        });
      }

      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });

    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onModelCandidateChanged,
      onRuntimeState: async () => {},
      providerStore: createProviderStore(providers),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates }),
      job: createWindowRunJob({
        modelId: "model-a",
        modelSelectionMode: "auto",
        providerConfigId: "provider-a",
        templateBatchSize: 1,
        templateIds: templates.map((template) => template.id)
      })
    });

    expect(result.ok).toBe(true);
    // If a future refactor shares RuntimeChatClient across batches, template-2's first request starts on provider B.
    for (const template of templates) {
      const records = requestRecords.filter((record) => record.templateId === template.id);
      expect(records.map((record) => ({ url: record.url, model: record.model }))).toEqual([
        { url: "https://provider-a.local/v1/chat/completions", model: "model-a" },
        { url: "https://provider-b.local/v1/chat/completions", model: "model-b" }
      ]);
    }
    expect(onModelCandidateChanged).toHaveBeenCalledTimes(4);
    expect(append).toHaveBeenCalledWith(
      ["上下文", "模型切换"],
      expect.objectContaining({ 批次ID: "batch-0001" })
    );
    expect(append).toHaveBeenCalledWith(
      ["上下文", "模型切换"],
      expect.objectContaining({ 批次ID: "batch-0002" })
    );
  }, 20000);

  it("retries the same provider and window for a switchable LLM failure in explicit mode", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-explicit-no-switch-"));
      scratchDirs.push(projectRoot);
      await writeSingleWindowText(projectRoot);
      const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
      const minimaxKeyRef = credentialStore.saveApiKey({
        providerConfigId: "minimax-provider",
        apiKey: "sk-minimax"
      });
      const deepSeekKeyRef = credentialStore.saveApiKey({
        providerConfigId: "deepseek-provider",
        apiKey: "sk-deepseek"
      });
      const requestUrls: string[] = [];
      const requestBodies: Record<string, unknown>[] = [];
      const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        requestUrls.push(String(url));
        requestBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        if (requestUrls.length === 1) {
          return new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
            headers: { "Content-Type": "application/json" },
            status: 429
          });
        }
        return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
          headers: { "Content-Type": "application/json" },
          status: 200
        });
      });

      const service = createWindowRunService({
        clock: { now: () => "2026-07-01T00:00:00.000Z" },
        credentialStore,
        fetch,
        findExistingReport: () => undefined,
        idGenerator: { createId: (prefix: string) => `${prefix}-1` },
        onRuntimeState: async () => {},
        providerStore: createProviderStore([
          createProviderConfig(minimaxKeyRef, {
            id: "minimax-provider",
            baseUrl: "https://minimax.local/v1",
            modelId: "minimax-chat"
          }),
          createProviderConfig(deepSeekKeyRef, {
            id: "deepseek-provider",
            baseUrl: "https://deepseek.local/v1",
            modelId: "deepseek-chat"
          })
        ]),
        registerReport: () => {},
        taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any
      });

      const runPromise = service.runJobWindows({
        artifacts: createWindowArtifacts({
          projectRoot,
          templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
        }),
        job: createWindowRunJob({
          modelId: "minimax-chat",
          modelSelectionMode: "explicit",
          providerConfigId: "minimax-provider",
          templateIds: ["template-1"]
        })
      });

      await vi.waitFor(() => {
        expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(runPromise).resolves.toMatchObject({ ok: true });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(requestUrls).toEqual([
        "https://minimax.local/v1/chat/completions",
        "https://minimax.local/v1/chat/completions"
      ]);
      expect(messagesOf(requestBodies[1]).find((message) => message.role === "user")?.content).toBe(
        messagesOf(requestBodies[0]).find((message) => message.role === "user")?.content
      );
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  }, 20000);

  it("fails immediately without retrying an explicit context limit error", async () => {
    vi.useFakeTimers();
    try {
      const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-context-limit-"));
      scratchDirs.push(projectRoot);
      await writeSingleWindowText(projectRoot);
      const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
      const apiKeyRef = credentialStore.saveApiKey({
        providerConfigId: "provider-1",
        apiKey: "sk-context-limit"
      });
      const fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "context_length_exceeded",
              message: "This model's maximum context length is 128000 tokens"
            }
          }),
          { headers: { "Content-Type": "application/json" }, status: 400 }
        )
      );
      const service = createWindowRunService({
        clock: { now: () => "2026-07-01T00:00:00.000Z" },
        credentialStore,
        fetch,
        findExistingReport: () => undefined,
        idGenerator: { createId: (prefix: string) => `${prefix}-1` },
        onRuntimeState: async () => {},
        providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
        registerReport: () => {},
        templateBatchFailureRetryIntervalMs: 60_000
      });

      const result = await service.runJobWindows({
        artifacts: createWindowArtifacts({
          projectRoot,
          templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
        }),
        job: createWindowRunJob({ templateIds: ["template-1"] })
      });

      expect(result).toMatchObject({ ok: false });
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  }, 20000);

  it("bisects after a MiniMax 422 sensitive request even when fallback ends with an ordinary error", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-sensitive-window-"));
    scratchDirs.push(projectRoot);
    const windowText = [
      "# 第151章 安全开端",
      "",
      "第一章安全内容。",
      "",
      "# 第152章 敏感章节",
      "",
      "SENSITIVE_TRIGGER",
      "",
      "# 第153章 安全结尾",
      "",
      "第三章安全内容。"
    ].join("\n");
    const windowTextPath = path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt");
    await fs.mkdir(path.dirname(windowTextPath), { recursive: true });
    await fs.writeFile(windowTextPath, windowText, "utf8");

    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-sensitive-window"
    });
    const fallbackApiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-2",
      apiKey: "sk-sensitive-window-fallback"
    });
    const taskLogger = await createTaskTextLogger({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      jobId: "job-1",
      projectRoot,
      taskInfo: "任务 job-1，书籍 测试小说，模型 primary-model，模板 1 个"
    });
    const append = vi.spyOn(taskLogger, "append");
    const requestBodies: Record<string, unknown>[] = [];
    const requestUrls: string[] = [];
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requestUrls.push(String(url));
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      const messages = messagesOf(body);
      const userContent = String(messages.find((message) => message.role === "user")?.content ?? "");

      if (userContent.includes("SENSITIVE_TRIGGER")) {
        if (String(url).startsWith("https://fallback.local/")) {
          return new Response(
            JSON.stringify({ error: { code: "invalid_request", message: "fallback rejected request" } }),
            { headers: { "Content-Type": "application/json" }, status: 400, statusText: "Bad Request" }
          );
        }
        return createSensitiveInputResponse(422);
      }

      return new Response(
        JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const artifacts = createWindowArtifacts({
      projectRoot,
      templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
    });
    Object.assign(artifacts.runtimeWindowManifest.windows[0], {
      windowHash: sha256(windowText),
      contextChapterRange: "151-153",
      submittedChapterRange: "151-153",
      contextChapterTitles: ["第151章 安全开端", "第152章 敏感章节", "第153章 安全结尾"],
      submittedChapterTitles: ["第151章 安全开端", "第152章 敏感章节", "第153章 安全结尾"],
      characterCount: windowText.length
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore([
        createProviderConfig(apiKeyRef, {
          id: "provider-1",
          baseUrl: "https://primary.local/v1",
          modelId: "primary-model",
          displayName: "主模型"
        }),
        createProviderConfig(fallbackApiKeyRef, {
          id: "provider-2",
          baseUrl: "https://fallback.local/v1",
          modelId: "fallback-model",
          displayName: "备用模型"
        })
      ]),
      registerReport: () => {},
      taskLogger,
      templateBatchFailureRetryIntervalMs: 1
    });

    const result = await service.runJobWindows({
      artifacts,
      job: createWindowRunJob({
        modelId: "primary-model",
        modelSelectionMode: "explicit",
        providerConfigId: "provider-1",
        templateIds: ["template-1"]
      })
    });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });

    expect(requestBodies).toHaveLength(8);
    expect(requestUrls.slice(0, 2)).toEqual([
      "https://primary.local/v1/chat/completions",
      "https://fallback.local/v1/chat/completions"
    ]);
    expect(requestBodies.every((body) => messagesOf(body).length > 1)).toBe(true);
    expect(
      requestBodies.every(
        (body) => body.tools === undefined || (Array.isArray(body.tools) && body.tools.length === 0)
      )
    ).toBe(true);
    const submittedPrompts = requestBodies.map((body) =>
      String(messagesOf(body).find((message) => message.role === "user")?.content ?? "")
    );
    expect(submittedPrompts.some((prompt) =>
      prompt.includes("第151章 安全开端") &&
      prompt.includes("第152章 敏感章节") &&
      !prompt.includes("第153章 安全结尾")
    )).toBe(true);
    expect(submittedPrompts.some((prompt) =>
      prompt.includes("第151章 安全开端") && !prompt.includes("第152章 敏感章节")
    )).toBe(true);
    expect(submittedPrompts.some((prompt) =>
      prompt.includes("第153章 安全结尾") && !prompt.includes("第152章 敏感章节")
    )).toBe(true);
    const bisectionWindowFileNames = (await fs.readdir(path.dirname(windowTextPath))).filter((fileName) =>
      fileName.includes(".sensitive-bisect-")
    );
    expect(bisectionWindowFileNames).toHaveLength(4);
    expect(append).toHaveBeenCalledWith(
      ["简要流程", "输入敏感章节跳过"],
      expect.objectContaining({
        窗口: "1/1",
        跳过章节编号: ["152"]
      })
    );
    expect(append).toHaveBeenCalledWith(
      ["上下文", "输入敏感窗口二分"],
      expect.objectContaining({
        父章节范围: "151-153",
        左半窗: "151-152",
        右半窗: "153"
      })
    );
    expect(append).toHaveBeenCalledWith(
      ["上下文", "输入敏感窗口二分"],
      expect.objectContaining({ 父章节范围: "151-152", 左半窗: "151", 右半窗: "152" })
    );
    expect(append).toHaveBeenCalledWith(
      ["上下文", "输入敏感单章跳过"],
      expect.objectContaining({ 章节编号: "152" })
    );
    const jobSimpleLog = await fs.readFile(taskLogger.simpleAbsolutePath, "utf8");
    expect(jobSimpleLog).toContain(
      "切换模型：主模型 / primary-model → 备用模型 / fallback-model（输入敏感）"
    );
    expect(jobSimpleLog).toContain("模型候选均失败，开始二分敏感窗口 1/1，共 3 章");
    expect(jobSimpleLog).toContain(
      "二分敏感窗口：[第151章-第153章] → [第151章-第152章]、[第153章]"
    );
    expect(jobSimpleLog).toContain("处理二分子窗口：[第151章-第152章]");
    expect(jobSimpleLog).toContain("单章仍触发输入敏感，跳过第152章");
    expect(jobSimpleLog).toContain("敏感窗口二分完成：窗口 1/1，跳过第152章");
  }, 20000);

  it("retries a non-sensitive HTTP 529 without skipping the sensitive-recovery window", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-sensitive-probe-529-"));
    scratchDirs.push(projectRoot);
    const windowText = [
      "# 第151章 安全章节",
      "",
      "SAFE_PROBE_529",
      "",
      "# 第152章 敏感章节",
      "",
      "SENSITIVE_TRIGGER"
    ].join("\n");
    const windowTextPath = path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt");
    await fs.mkdir(path.dirname(windowTextPath), { recursive: true });
    await fs.writeFile(windowTextPath, windowText, "utf8");

    const artifacts = createWindowArtifacts({
      projectRoot,
      templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
    });
    Object.assign(artifacts.runtimeWindowManifest.windows[0], {
      windowHash: sha256(windowText),
      contextChapterRange: "151-152",
      submittedChapterRange: "151-152",
      contextChapterTitles: ["第151章 安全章节", "第152章 敏感章节"],
      submittedChapterTitles: ["第151章 安全章节", "第152章 敏感章节"],
      characterCount: windowText.length
    });
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-sensitive-probe-529"
    });
    const append = vi.fn(async (_tags: readonly string[], _value: unknown) => {});
    let safeChildFailureCount = 0;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const messages = messagesOf(body);
      const userContent = String(messages.find((message) => message.role === "user")?.content ?? "");

      if (
        userContent.includes("SAFE_PROBE_529") &&
        !userContent.includes("SENSITIVE_TRIGGER") &&
        safeChildFailureCount === 0
      ) {
        safeChildFailureCount += 1;
        return new Response(
          JSON.stringify({ error: { code: "server_error", message: "system overloaded" } }),
          { headers: { "Content-Type": "application/json" }, status: 529, statusText: "Overloaded" }
        );
      }
      if (userContent.includes("SENSITIVE_TRIGGER")) {
        return createSensitiveInputResponse();
      }

      return new Response(
        JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 1
    });

    await expect(
      service.runJobWindows({
        artifacts,
        job: createWindowRunJob({ templateIds: ["template-1"] })
      })
    ).resolves.toMatchObject({ ok: true });

    const retryCall = append.mock.calls.find(
      ([tags]) => JSON.stringify(tags) === JSON.stringify(["错误", "批次重试"])
    );
    expect(retryCall?.[1]).toEqual(
      expect.objectContaining({
        窗口ID: "window-1",
        窗口序号: 1,
        错误: expect.stringContaining("system overloaded")
      })
    );
    expect(append).toHaveBeenCalledWith(
      ["上下文", "输入敏感单章跳过"],
      expect.objectContaining({ 章节编号: "152" })
    );
    expect(append).not.toHaveBeenCalledWith(
      ["上下文", "输入敏感单章跳过"],
      expect.objectContaining({ 章节编号: "151" })
    );
  }, 20000);

  it("completes the original window as no-update when every bisected single chapter is sensitive", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-all-sensitive-window-"));
    scratchDirs.push(projectRoot);
    const windowText = [
      "# 第151章 敏感一",
      "",
      "SENSITIVE_TRIGGER_ONE",
      "",
      "# 第152章 敏感二",
      "",
      "SENSITIVE_TRIGGER_TWO"
    ].join("\n");
    const windowTextPath = path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt");
    await fs.mkdir(path.dirname(windowTextPath), { recursive: true });
    await fs.writeFile(windowTextPath, windowText, "utf8");

    const artifacts = createWindowArtifacts({
      projectRoot,
      templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
    });
    Object.assign(artifacts.runtimeWindowManifest.windows[0], {
      windowHash: sha256(windowText),
      contextChapterRange: "151-152",
      submittedChapterRange: "151-152",
      contextChapterTitles: ["第151章 敏感一", "第152章 敏感二"],
      submittedChapterTitles: ["第151章 敏感一", "第152章 敏感二"],
      characterCount: windowText.length
    });
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-all-sensitive-window"
    });
    const append = vi.fn(async () => {});
    const requestBodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return createSensitiveInputResponse();
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 1
    });

    await expect(
      service.runJobWindows({
        artifacts,
        job: createWindowRunJob({ templateIds: ["template-1"] })
      })
    ).resolves.toMatchObject({ ok: true });

    expect(requestBodies).toHaveLength(3);
    expect(requestBodies.every((body) => messagesOf(body).length > 1)).toBe(true);
    expect(append).toHaveBeenCalledWith(
      ["简要流程", "输入敏感章节跳过"],
      expect.objectContaining({
        跳过章节编号: ["151", "152"],
        成功子窗口数: 0
      })
    );
  }, 20000);

  it("runs the full recursive bisection independently for parallel template batches", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-sensitive-window-shared-"));
    scratchDirs.push(projectRoot);
    const windowText = [
      "# 第151章 安全开端",
      "",
      "第一章安全内容。",
      "",
      "# 第152章 敏感章节",
      "",
      "SENSITIVE_TRIGGER",
      "",
      "# 第153章 安全结尾",
      "",
      "第三章安全内容。"
    ].join("\n");
    const windowTextPath = path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt");
    await fs.mkdir(path.dirname(windowTextPath), { recursive: true });
    await fs.writeFile(windowTextPath, windowText, "utf8");

    const templates = [
      createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" }),
      createTemplate({ id: "template-2", name: "势力", fileName: "势力.md" })
    ];
    const artifacts = createWindowArtifacts({ projectRoot, templates });
    Object.assign(artifacts.runtimeWindowManifest.windows[0], {
      windowHash: sha256(windowText),
      contextChapterRange: "151-153",
      submittedChapterRange: "151-153",
      contextChapterTitles: ["第151章 安全开端", "第152章 敏感章节", "第153章 安全结尾"],
      submittedChapterTitles: ["第151章 安全开端", "第152章 敏感章节", "第153章 安全结尾"],
      characterCount: windowText.length
    });
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-sensitive-window-shared"
    });
    const requestBodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      const messages = messagesOf(body);
      const userContent = String(messages.find((message) => message.role === "user")?.content ?? "");

      if (userContent.includes("SENSITIVE_TRIGGER")) {
        return createSensitiveInputResponse();
      }
      return new Response(
        JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 1
    });

    const result = await service.runJobWindows({
      artifacts,
      job: createWindowRunJob({
        templateBatchSize: 1,
        templateIds: templates.map((template) => template.id)
      })
    });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });

    expect(requestBodies).toHaveLength(10);
    expect(requestBodies.every((body) => messagesOf(body).length > 1)).toBe(true);
  }, 20000);

  it("does not wake an unrelated batch retry sleep when another batch finishes a window", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-retry-isolation-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const templates = [
      createTemplate({ id: "template-retry", name: "失败后重试", fileName: "失败后重试.md" }),
      createTemplate({ id: "template-success", name: "正常完成", fileName: "正常完成.md" })
    ];
    let retryTemplateRequests = 0;
    let successTemplateRequests = 0;
    let runtime: JobRuntime | undefined;
    const progressSnapshots: number[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const messages = messagesOf(body);
      const userPrompt = messages.find((message) => message.role === "user")?.content as string | undefined;
      const isRetryTemplate = typeof userPrompt === "string" && userPrompt.includes("失败后重试.md");

      if (isRetryTemplate) {
        retryTemplateRequests += 1;
        if (retryTemplateRequests === 1) {
          return new Response(JSON.stringify({ error: { message: "temporary provider failure" } }), {
            headers: { "Content-Type": "application/json" },
            status: 500
          });
        }
        return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
          headers: { "Content-Type": "application/json" },
          status: 200
        });
      }

      successTemplateRequests += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeCreated: ({ runtime: nextRuntime }) => {
        runtime = nextRuntime;
      },
      onRuntimeState: async (state) => {
        progressSnapshots.push(state.completedWindowCount);
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 10_000
    });

    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates }),
      job: createWindowRunJob({
        templateBatchSize: 1,
        templateIds: templates.map((template) => template.id)
      })
    });

    try {
      await vi.waitFor(() => {
        expect(retryTemplateRequests).toBe(1);
        expect(successTemplateRequests).toBe(1);
        expect(progressSnapshots).toContain(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(retryTemplateRequests).toBe(1);
    } finally {
      await runtime?.cancelJob("job-1");
      await runPromise.catch(() => undefined);
    }
  }, 20000);

  it("computes current and historical template semantic hashes once per job context", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-rules-hash-cache-"));
    scratchDirs.push(projectRoot);
    const templates = Array.from({ length: 4 }, (_, index) =>
      createTemplate({
        id: `template-${index + 1}`,
        name: `模板${index + 1}`,
        fileName: `模板${index + 1}.md`
      })
    );
    const artifacts = createWindowArtifacts({ projectRoot, templates, windowCount: 10 });
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const semanticHashForTemplate = (templateId: string) => `rules-semantic-${templateId}`;
    const createRulesSemanticHash = vi.fn((hashTemplates: readonly { id: string }[]) => {
      const [template] = hashTemplates;
      if (template === undefined) {
        throw new Error("expected one template for semantic hash");
      }
      return semanticHashForTemplate(template.id);
    });
    const fetch = vi.fn(async () => {
      throw new Error("covered windows should not call the model");
    });
    await writeCoverageIndexForArtifacts({
      artifacts,
      projectRoot,
      semanticHashForTemplate
    });

    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      createRulesSemanticHash,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any
    });

    await service.runJobWindows({
      artifacts,
      job: createWindowRunJob({
        skipAlreadyExtracted: true,
        templateIds: templates.map((template) => template.id)
      })
    });

    expect(createRulesSemanticHash).toHaveBeenCalledTimes(8);
    expect(createRulesSemanticHash.mock.calls.map(([hashTemplates]) => hashTemplates[0]?.id)).toEqual([
      "template-1",
      "template-2",
      "template-3",
      "template-4",
      "template-1",
      "template-2",
      "template-3",
      "template-4"
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("window run parallel template batches", () => {
  it("lets an unblocked batch enter window 2 while another batch is still finishing window 1", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-parallel-batches-"));
    scratchDirs.push(projectRoot);
    await fs.mkdir(path.join(projectRoot, "runs", "job-1", "windows"), { recursive: true });
    await fs.writeFile(path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt"), "第一章\n\n韩立出场。", "utf8");
    await fs.writeFile(path.join(projectRoot, "runs", "job-1", "windows", "window-0002.txt"), "第二章\n\n韩立继续前进。", "utf8");
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const templates = [
      createTemplate({ id: "template-1", name: "报告一", fileName: "报告一.md" }),
      createTemplate({ id: "template-2", name: "报告二", fileName: "报告二.md" })
    ];
    const delayedSecondBatchWindowOne = createDeferred<void>();
    const startedPromptKeys: string[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const messages = messagesOf(body);
      const userPrompt = messages.find((message) => message.role === "user")?.content as string | undefined;
      const hasToolMessage = messages.some((message) => message.role === "tool");
      if (!hasToolMessage && typeof userPrompt === "string" && userPrompt.includes('"rawNovelText"')) {
        const template = userPrompt.includes("报告二.md") ? templates[1] : templates[0];
        const windowKey = userPrompt.includes('"windowId": "window-2"') ? "window-2" : "window-1";
        const key = `${template.fileName}:${windowKey}`;
        startedPromptKeys.push(key);
        if (key === "报告二.md:window-1") {
          await delayedSecondBatchWindowOne.promise;
        }
        return new Response(
          JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }

      return new Response(JSON.stringify(createChatCompletionResponse({ content: "窗口完成。" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {}
    });

    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates, windowCount: 2 }),
      job: createWindowRunJob({ templateBatchSize: 1, templateIds: templates.map((template) => template.id) })
    });
    let assertionError: unknown;
    try {
      await vi.waitFor(() => expect(startedPromptKeys).toContain("报告一.md:window-2"));
    } catch (error) {
      assertionError = error;
    } finally {
      delayedSecondBatchWindowOne.resolve();
      await runPromise.catch(() => undefined);
    }

    if (assertionError) {
      throw assertionError;
    }
    expect(startedPromptKeys).toEqual(
      expect.arrayContaining([
        "报告一.md:window-1",
        "报告二.md:window-1",
        "报告一.md:window-2",
        "报告二.md:window-2"
      ])
    );
    expect(startedPromptKeys.indexOf("报告一.md:window-2")).toBeLessThan(
      startedPromptKeys.indexOf("报告二.md:window-2")
    );
  }, 20000);

  it("uses the service-level template batch retry interval for ordinary batch failures", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-batch-retry-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const retryIntervalMs = 50;
    let requestCount = 0;
    let loggedRetryDelayMs: unknown;
    const fetch = vi.fn(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return new Response(JSON.stringify({ error: { message: "temporary provider failure" } }), {
          headers: { "Content-Type": "application/json" },
          status: 500
        });
      }
      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const taskLogger = {
      append: vi.fn(async (sections: string[], entry?: Record<string, unknown>) => {
        if (sections.includes("批次重试")) {
          loggedRetryDelayMs = entry?.下次重试延迟毫秒;
        }
      }),
      setSecrets: vi.fn()
    };
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: taskLogger as any,
      templateBatchFailureRetryIntervalMs: retryIntervalMs
    });

    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: createWindowRunJob({ templateIds: ["template-1"] })
    });

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(loggedRetryDelayMs).toBe(retryIntervalMs));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2), { timeout: 1000 });
    await expect(runPromise).resolves.toMatchObject({ ok: true });
  }, 20000);

  it("uses the Token Plan reset delay instead of the fixed batch retry interval", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-token-plan-retry-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    let requestCount = 0;
    let loggedRetryDelayMs: unknown;
    const fetch = vi.fn(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return new Response(
          JSON.stringify({ error: { message: "已达到 Token Plan 用量上限" } }),
          { headers: { "Content-Type": "application/json" }, status: 500 }
        );
      }
      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const tokenPlanWaitGate = {
      getRemainingDelayMs: vi.fn(() => undefined),
      recordFailure: vi.fn(async () => 75)
    };
    let monotonicMs = 0;
    const runtimeStates: JobRuntimeState[] = [];
    const onTokenPlanWaitStarted = vi.fn(() => {
      monotonicMs = 75;
    });
    const onTokenPlanWaitEnded = vi.fn();
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      monotonicNow: () => monotonicMs,
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async (state) => {
        runtimeStates.push(structuredClone(state));
      },
      onTokenPlanWaitStarted,
      onTokenPlanWaitEnded,
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: {
        append: vi.fn(async (sections: string[], entry?: Record<string, unknown>) => {
          if (sections.includes("批次重试")) {
            loggedRetryDelayMs = entry?.下次重试延迟毫秒;
          }
        }),
        setSecrets: vi.fn()
      } as any,
      templateBatchFailureRetryIntervalMs: 10,
      tokenPlanWaitGate
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({
          projectRoot,
          templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
        }),
        job: createWindowRunJob({ templateIds: ["template-1"] })
      })
    ).resolves.toMatchObject({ ok: true });

    expect(tokenPlanWaitGate.recordFailure).toHaveBeenCalledTimes(1);
    expect(onTokenPlanWaitStarted).toHaveBeenCalledOnce();
    expect(onTokenPlanWaitEnded).toHaveBeenCalledOnce();
    expect(loggedRetryDelayMs).toBe(75);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(runtimeStates.at(-1)?.executedWindowElapsedMs).toBe(0);
  }, 20000);

  it("keeps the task running while retrying a MiniMax Token Plan rate limit during index bootstrap", async () => {
    vi.useFakeTimers();
    try {
      const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-token-plan-rate-limit-"));
      scratchDirs.push(projectRoot);
      await writeSingleWindowText(projectRoot);
      const reportPath = path.join(
        projectRoot,
        "assets",
        "books",
        "book-1",
        "reports",
        "人物.md"
      );
      await fs.mkdir(path.dirname(reportPath), { recursive: true });
      await fs.writeFile(reportPath, "# 人物\n\n### 韩立\n\n- 身份：修士\n", "utf8");
      const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
      const apiKeyRef = credentialStore.saveApiKey({
        providerConfigId: "provider-1",
        apiKey: "sk-window-loop"
      });
      let indexAttemptCount = 0;
      const minimaxRequestBodies: Record<string, unknown>[] = [];
      const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.model === "MiniMax-M3") {
          minimaxRequestBodies.push(body);
        }
        const messages = messagesOf(body);
        const system = String(messages.find((item) => item.role === "system")?.content ?? "");
        const user = String(messages.find((item) => item.role === "user")?.content ?? "{}");
        if (system.includes("独立中间卡片")) {
          return new Response(
            JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })),
            {
              headers: { "Content-Type": "application/json" },
              status: 200
            }
          );
        }
        if (system.includes("同一份正式报告中的旧卡片生成当前内容摘要")) {
          indexAttemptCount += 1;
          if (indexAttemptCount === 1) {
            return new Response(
              JSON.stringify({
                error: {
                  code: "rate_limit_exceeded",
                  message: "已达到 Token Plan 速率限制，请升级 Token Plan 套餐或切换为按量付费 API 使用。 (2062)"
                }
              }),
              { headers: { "Content-Type": "application/json" }, status: 429 }
            );
          }
          const payload = JSON.parse(user) as { cards?: Array<{ cardId: string }> };
          return new Response(
            JSON.stringify(
              createChatCompletionResponse({
                content: JSON.stringify({
                summaries: (payload.cards ?? []).map((card) => ({
                  cardId: card.cardId,
                  summary: "韩立是修士。"
                }))
                })
              })
            ),
            { headers: { "Content-Type": "application/json" }, status: 200 }
          );
        }
        throw new Error(`unexpected MiniMax request: ${system}`);
      });
      const defaults = getDefaultConfig().minimaxTokenPlanWaitDefaults;
      const tokenPlanWaitGate = createMiniMaxTokenPlanWaitGate({
        defaults,
        fetch,
        resolveApiKey: (ref) => credentialStore.readApiKey(ref)
      });
      const append = vi.fn(async () => {});
      const minimaxProvider: ProviderConfig = {
        ...createProviderConfig(apiKeyRef, {
          baseUrl: "https://minimax.local/v1",
          modelId: "MiniMax-M3"
        }),
        presetId: "minimax"
      };
      const service = createWindowRunService({
        clock: { now: () => "2026-07-01T00:00:00.000Z" },
        credentialStore,
        fetch,
        findExistingReport: () => undefined,
        idGenerator: { createId: (prefix: string) => `${prefix}-1` },
        onRuntimeState: async () => {},
        providerStore: createProviderStore(minimaxProvider),
        registerReport: () => {},
        taskLogger: { append, setSecrets: vi.fn() } as any,
        templateBatchFailureRetryIntervalMs: 5,
        tokenPlanWaitGate
      });

      const runPromise = service.runJobWindows({
        artifacts: createWindowArtifacts({
          projectRoot,
          templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
        }),
        job: createWindowRunJob({ modelId: "MiniMax-M3", templateIds: ["template-1"] })
      });

      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(defaults.rateLimitRetryDelayMs - 1);
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await expect(runPromise).resolves.toMatchObject({ ok: true });
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(indexAttemptCount).toBe(2);
      expect(minimaxRequestBodies.length).toBeGreaterThan(0);
      expect(minimaxRequestBodies.every((body) =>
        JSON.stringify(body.thinking) === JSON.stringify({ type: "disabled" })
      )).toBe(true);
      expect(append).toHaveBeenCalledWith(
        ["简要流程", "限流"],
        expect.objectContaining({ 下次重试延迟毫秒: defaults.rateLimitRetryDelayMs })
      );
      expect(append).not.toHaveBeenCalledWith(
        ["简要流程", "执行失败"],
        expect.anything()
      );
    } finally {
      vi.useRealTimers();
    }
  }, 20000);

  it("freezes each job independently when concurrent jobs wait for Token Plan reset", async () => {
    const projectRoots = await Promise.all([
      fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-token-plan-job-a-")),
      fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-token-plan-job-b-"))
    ]);
    scratchDirs.push(...projectRoots);
    await Promise.all(projectRoots.map(writeSingleWindowText));
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    let requestCount = 0;
    const fetch = vi.fn(async () => {
      requestCount += 1;
      if (requestCount <= 2) {
        return new Response(
          JSON.stringify({ error: { message: "已达到 Token Plan 用量上限" } }),
          { headers: { "Content-Type": "application/json" }, status: 500 }
        );
      }
      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const startedJobIds: string[] = [];
    const endedJobIds: string[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      onTokenPlanWaitStarted: ({ jobId }) => {
        startedJobIds.push(jobId);
      },
      onTokenPlanWaitEnded: ({ jobId }) => {
        endedJobIds.push(jobId);
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      tokenPlanWaitGate: {
        getRemainingDelayMs: vi.fn(() => undefined),
        recordFailure: vi.fn(async () => 200)
      }
    });

    await Promise.all(
      projectRoots.map((projectRoot, index) =>
        service.runJobWindows({
          artifacts: createWindowArtifacts({
            projectRoot,
            templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
          }),
          job: {
            ...createWindowRunJob({ templateIds: ["template-1"] }),
            id: `job-${index + 1}`
          }
        })
      )
    );

    expect(startedJobIds.sort()).toEqual(["job-1", "job-2"]);
    expect(endedJobIds.sort()).toEqual(["job-1", "job-2"]);
  }, 20000);

  it("writes separate batch coverage indexes and batch log files while preserving the global coverage index", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-batch-artifacts-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const templates = [
      createTemplate({ id: "template-1", name: "报告一", fileName: "报告一.md" }),
      createTemplate({ id: "template-2", name: "报告二", fileName: "报告二.md" })
    ];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const messages = messagesOf(body);
      const userPrompt = messages.find((message) => message.role === "user")?.content as string | undefined;
      const hasToolMessage = messages.some((message) => message.role === "tool");
      if (!hasToolMessage && typeof userPrompt === "string" && userPrompt.includes('"rawNovelText"')) {
        return new Response(
          JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }

      return new Response(JSON.stringify(createChatCompletionResponse({ content: "窗口完成。" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {}
    });

    await service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates }),
      job: createWindowRunJob({ templateBatchSize: 1, templateIds: templates.map((template) => template.id) })
    });

    const globalCoverageIndex = JSON.parse(
      await fs.readFile(path.join(projectRoot, "metadata", "coverage", "coverage-index.json"), "utf8")
    ) as { records?: Array<{ outputFileName?: unknown; templateId?: unknown }> };
    expect(globalCoverageIndex.records?.map((record) => record.templateId)).toEqual(
      expect.arrayContaining(["template-1", "template-2"])
    );
    expect(globalCoverageIndex.records?.map((record) => record.outputFileName)).toEqual(
      expect.arrayContaining(["报告一.md", "报告二.md"])
    );
    await expect(
      fs.readFile(path.join(projectRoot, "metadata", "coverage", "jobs", "job-1", "batch-0001", "coverage-index.json"), "utf8")
    ).resolves.toContain("template-1");
    await expect(
      fs.readFile(path.join(projectRoot, "metadata", "coverage", "jobs", "job-1", "batch-0002", "coverage-index.json"), "utf8")
    ).resolves.toContain("template-2");

    const firstBatchLogDir = path.join(projectRoot, "runs", "job-1", "logs", "batches", "batch-0001");
    const secondBatchLogDir = path.join(projectRoot, "runs", "job-1", "logs", "batches", "batch-0002");
    await expect(fs.readdir(firstBatchLogDir)).resolves.toEqual(
      expect.arrayContaining([expect.stringContaining("batch-0001")])
    );
    await expect(fs.readdir(secondBatchLogDir)).resolves.toEqual(
      expect.arrayContaining([expect.stringContaining("batch-0002")])
    );
  }, 20000);

  it("uses validated persisted coverage as the resume baseline and adds only this run's new targets", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-resume-baseline-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-resume-baseline"
    });
    const firstTemplate = createTemplate({ id: "template-1", name: "报告一", fileName: "报告一.md" });
    const secondTemplate = createTemplate({ id: "template-2", name: "报告二", fileName: "报告二.md" });
    const resumedRuntimeStates: JobRuntimeState[] = [];
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      })
    );
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async (state) => {
        if (state.jobId === "job-2") {
          resumedRuntimeStates.push(state);
        }
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {}
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({ projectRoot, templates: [firstTemplate] }),
        job: createWindowRunJob({ templateBatchSize: 1, templateIds: [firstTemplate.id] })
      })
    ).resolves.toMatchObject({ ok: true });

    const resumedResult = await service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates: [firstTemplate, secondTemplate] }),
      job: {
        ...createWindowRunJob({
          skipAlreadyExtracted: true,
          templateBatchSize: 1,
          templateIds: [firstTemplate.id, secondTemplate.id]
        }),
        id: "job-2"
      }
    });

    expect(resumedResult).toMatchObject({
      ok: true,
      state: {
        completedWindowCount: 2,
        totalWindowCount: 2,
        skippedWindowCount: 1,
        executedWindowCount: 1
      }
    });
    expect(resumedRuntimeStates[0]).toMatchObject({
      status: "running",
      completedWindowCount: 1,
      skippedWindowCount: 1,
      executedWindowCount: 0
    });
    expect(resumedRuntimeStates.every((state) => state.completedWindowCount >= 1)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  }, 20000);

  it("mirrors concise parallel batch events into the job simple log with concrete chapter ranges", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-batch-brief-log-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const clock = { now: () => "2026-07-01T00:00:00.000Z" };
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const templates = [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })];
    const artifacts = createWindowArtifacts({ projectRoot, templates });
    artifacts.runtimeWindowManifest.windows[0] = {
      ...artifacts.runtimeWindowManifest.windows[0],
      contextChapterRange: "1-10",
      submittedChapterRange: "1-10",
      contextChapterTitles: ["第一章", "第十章"],
      submittedChapterTitles: ["第一章", "第十章"]
    };
    const taskLogger = await createTaskTextLogger({
      clock,
      jobId: "job-1",
      projectRoot,
      taskInfo: "任务 job-1，书籍 测试小说，模型 mock-model，模板 1 个"
    });
    let requestCount = 0;
    const fetch = vi.fn(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
          headers: { "Content-Type": "application/json" },
          status: 429
        });
      }

      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const service = createWindowRunService({
      clock,
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger,
      templateBatchFailureRetryIntervalMs: 10
    });

    await expect(
      service.runJobWindows({
        artifacts,
        job: createWindowRunJob({ templateBatchSize: 1, templateIds: templates.map((template) => template.id) })
      })
    ).resolves.toMatchObject({ ok: true });

    const jobSimpleLog = await fs.readFile(taskLogger.simpleAbsolutePath, "utf8");
    expect(jobSimpleLog).toContain("覆盖索引预检：1 个窗口，0 个已覆盖，1 个待处理（[第1章-第10章]）");
    expect(jobSimpleLog).toContain("[执行中]：人物模板的[第1章-第10章]开始分析");
    expect(jobSimpleLog).toContain("[限流]：人物模板的[第1章-第10章]执行限流，1秒后再次尝试");
    expect(jobSimpleLog).toContain("[执行成功]：人物模板的[第1章-第10章]执行成功");
    expect(jobSimpleLog).not.toContain("请求模型：窗口");
    expect(jobSimpleLog).not.toContain("模型返回");

    const jobDetailedLog = await fs.readFile(taskLogger.absolutePath, "utf8");
    expect(jobDetailedLog).toContain("[上下文][自适应并发]");
    expect(jobDetailedLog).toContain("状态: 启动");
    expect(jobDetailedLog).toContain("调度策略: least_served_round_robin");
    expect(jobDetailedLog).toContain("最大领先窗口数: 3");
    expect(jobDetailedLog).toContain("初始并发: 10");
    expect(jobDetailedLog).toContain("状态: 限流后冻结");
    expect(jobDetailedLog).toContain("当前并发: 10");

    const batchLogDir = path.join(projectRoot, "runs", "job-1", "logs", "batches", "batch-0001");
    const batchSimpleLogFile = (await fs.readdir(batchLogDir)).find((fileName) => fileName.endsWith(".simple.txt"));
    expect(batchSimpleLogFile).toBeDefined();
    const batchSimpleLog = await fs.readFile(path.join(batchLogDir, batchSimpleLogFile!), "utf8");
    expect(batchSimpleLog).toContain("上下文清单：阶段=extract");
    expect(batchSimpleLog).toContain("Prompt合同版本=staged-prompt-v1");
    expect(batchSimpleLog).toContain("Prompt流程=extract");
    expect(batchSimpleLog).toContain("System Hash=");
    expect(batchSimpleLog).not.toContain(templates[0].body);
  }, 20000);

  it("accepts toolChoice none and forwards required staged tool calls to the provider", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-tool-choice-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const requestBodies: Record<string, unknown>[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-08-11T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        requestBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify(createChatCompletionResponse({ content: "{}" })), {
          headers: { "Content-Type": "application/json" },
          status: 200
        });
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        await input.model.complete({
          stage: "extract",
          context: {
            messages: [{ role: "user", content: "tool-free extract" }],
            manifest: { stage: "extract", inputChars: 17, estimatedOutputChars: 10 }
          } as any,
          toolNames: [],
          toolChoice: "none"
        });
        await input.model.complete({
          stage: "match",
          context: {
            messages: [{ role: "user", content: "required match" }],
            manifest: { stage: "match", inputChars: 14, estimatedOutputChars: 10 }
          } as any,
          toolNames: ["submit_match_result"],
          toolChoice: "required"
        });
        await input.model.complete({
          stage: "match",
          context: {
            messages: [{ role: "user", content: "required batch match" }],
            manifest: {
              stage: "match",
              batchId: "candidate-screening-0001",
              inputChars: 20,
              estimatedOutputChars: 20
            }
          } as any,
          toolNames: ["submit_batch_match_results"],
          toolChoice: "required"
        });
        await input.model.complete({
          stage: "merge",
          context: {
            messages: [{ role: "user", content: "required batch merge" }],
            manifest: {
              stage: "merge",
              mergeMode: "whole_card",
              batchId: "whole-merge-0001",
              inputChars: 20,
              estimatedOutputChars: 20
            }
          } as any,
          toolNames: ["submit_whole_card_merge_batch"],
          toolChoice: "required"
        });
        return {
          status: "completed",
          coverageOutcome: "no_update",
          reportIndexConsistent: true
        };
      }
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({
          projectRoot,
          templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
        }),
        job: createWindowRunJob({ templateIds: ["template-1"] })
      })
    ).resolves.toMatchObject({ ok: true });

    expect(requestBodies).toHaveLength(4);
    // OpenAI-compatible 协议在没有 tools 时省略 tool_choice；runtime 已接受并校验 none。
    expect(requestBodies[0]).not.toHaveProperty("tools");
    expect(requestBodies[0]).not.toHaveProperty("tool_choice");
    expect(requestBodies[1]).toMatchObject({
      tool_choice: "required",
      tools: [expect.objectContaining({ function: expect.objectContaining({ name: "submit_match_result" }) })]
    });
    expect(requestBodies[2]).toMatchObject({
      tool_choice: "required",
      tools: [expect.objectContaining({
        function: expect.objectContaining({ name: "submit_batch_match_results" })
      })]
    });
    expect(requestBodies[3]).toMatchObject({
      tool_choice: "required",
      tools: [expect.objectContaining({
        function: expect.objectContaining({ name: "submit_whole_card_merge_batch" })
      })]
    });
  });

  it("runs the real staged batch match and whole-card merge protocols through OpenAI tool calls", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-batch-e2e-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const reportsRoot = path.join(projectRoot, "assets", "books", "book-1", "reports");
    await fs.mkdir(reportsRoot, { recursive: true });
    const reportPath = path.join(reportsRoot, "人物.md");
    await fs.writeFile(
      reportPath,
      "# 人物\n\n### 韩立\n\n- 身份：旧身份\n\n### 南宫婉\n\n- 身份：旧身份\n",
      "utf8"
    );

    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-batch-e2e"
    });
    const requestBodies: Record<string, unknown>[] = [];
    let batchMatchRequestCount = 0;
    let batchMergeRequestCount = 0;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      const messages = messagesOf(body);
      const system = String(messages.find((message) => message.role === "system")?.content ?? "");
      const user = String(messages.find((message) => message.role === "user")?.content ?? "{}");
      const tools = Array.isArray(body.tools) ? body.tools as Array<Record<string, unknown>> : [];
      const toolFunction = tools
        .map((tool) => tool.function)
        .find((value): value is Record<string, unknown> => value !== null && typeof value === "object");
      const toolName = typeof toolFunction?.name === "string" ? toolFunction.name : undefined;
      if (system.includes("独立中间卡片")) {
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                cards: [
                  {
                    cardName: "青元子",
                    summary: "韩立的身份发生变化。",
                    cardMarkdown: "### 青元子\n\n- 身份：韩立的化名\n",
                    evidence: [{ chapterTitle: "第一章", excerpt: "主角整理旧资料。" }]
                  },
                  {
                    cardName: "掩月宗女修",
                    summary: "南宫婉的身份发生变化。",
                    cardMarkdown: "### 掩月宗女修\n\n- 身份：南宫婉\n",
                    evidence: [{ chapterTitle: "第一章", excerpt: "主角整理旧资料。" }]
                  }
                ]
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }

      if (system.includes("同一份正式报告中的旧卡片生成当前内容摘要")) {
        const payload = JSON.parse(user) as { cards?: Array<{ cardId: string; cardName?: string }> };
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                summaries: (payload.cards ?? []).map((card) => ({
                  cardId: card.cardId,
                  summary: `${card.cardName ?? "人物"}的旧身份摘要。`
                }))
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }

      if (toolName === "submit_batch_match_results") {
        batchMatchRequestCount += 1;
        expect(body.tool_choice).toBe("required");
        expect(toolFunction).toMatchObject({
          name: "submit_batch_match_results",
          parameters: {
            type: "object",
            required: ["results"],
            properties: {
              results: {
                type: "array",
                items: {
                  type: "object",
                  required: expect.arrayContaining([
                    "candidateId",
                    "result",
                    "matchedCardIds",
                    "createCandidateCard",
                    "reason"
                  ])
                }
              }
            }
          }
        });
        const payload = JSON.parse(user) as {
          items: Array<{
            candidate: { candidateId: string; cardName: string };
            indexCards: Array<{ cardId: string; cardName: string }>;
          }>;
        };
        expect(payload.items).toHaveLength(2);
        const results = payload.items.map((item) => {
          const expectedCardName = item.candidate.cardName === "青元子" ? "韩立" : "南宫婉";
          const matchedCard = item.indexCards.find((card) => card.cardName === expectedCardName);
          expect(matchedCard).toBeDefined();
          return {
            candidateId: item.candidate.candidateId,
            result: "matched",
            matchedCardIds: [matchedCard!.cardId],
            createCandidateCard: false,
            reason: "名称和核心身份一致"
          };
        });
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              toolCalls: [
                createRawToolCall(
                  "batch-match-1",
                  "submit_batch_match_results",
                  JSON.stringify({ results })
                )
              ]
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }

      if (toolName === "submit_whole_card_merge_batch") {
        batchMergeRequestCount += 1;
        expect(body.tool_choice).toBe("required");
        expect(toolFunction).toMatchObject({
          name: "submit_whole_card_merge_batch",
          parameters: {
            type: "object",
            required: ["decisions"],
            properties: {
              decisions: {
                type: "array",
                items: {
                  type: "object",
                  required: expect.arrayContaining([
                    "batchItemId",
                    "outcome",
                    "changes",
                    "rejectedCardIds",
                    "reason"
                  ])
                }
              }
            }
          }
        });
        const payload = JSON.parse(user) as {
          items: Array<{
            batchItemId: string;
            matchedCards: Array<{ cardId: string; cardName: string }>;
          }>;
        };
        expect(payload.items).toHaveLength(2);
        const decisions = payload.items.map((item) => {
          const matchedCard = item.matchedCards[0]!;
          return {
            batchItemId: item.batchItemId,
            outcome: "apply",
            changes: [{
              targetCardId: matchedCard.cardId,
              content: `### ${matchedCard.cardName}\n\n- 身份：新身份\n`,
              summary: `${matchedCard.cardName}的身份已更新。`
            }],
            rejectedCardIds: [],
            reason: "候选提供了新的身份事实"
          };
        });
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              toolCalls: [
                createRawToolCall(
                  "batch-merge-1",
                  "submit_whole_card_merge_batch",
                  JSON.stringify({ decisions })
                )
              ]
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }

      if (toolName === "apply_whole_card_changes") {
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              toolCalls: [
                createRawToolCall(
                  `unexpected-single-merge-${requestBodies.length}`,
                  "skip_report_card_changes",
                  JSON.stringify({ reason: "测试夹具只允许批量整卡合并" })
                )
              ]
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }

      throw new Error(`unexpected staged batch request: ${system}`);
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-11T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      stagedBatching: {
        candidateScreeningBatchSize: 4,
        mergeBatchSize: 3
      },
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 1
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: {
        ...createWindowRunJob({ templateIds: ["template-1"] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result.ok).toBe(true);
    expect(batchMatchRequestCount).toBe(1);
    expect(batchMergeRequestCount).toBe(1);
    expect(requestBodies).toHaveLength(4);
    expect(await fs.readFile(reportPath, "utf8")).toBe(
      "# 人物\n\n### 韩立\n\n- 身份：新身份\n\n### 南宫婉\n\n- 身份：新身份\n"
    );
  }, 20000);

  it("routes staged-card-v1 to the staged pipeline and records coverage only after its final consistency gate", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-runtime-route-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const stagedCalls: unknown[] = [];
    const fetch = vi.fn(async () => {
      throw new Error("legacy chat client must not be called for staged-card-v1");
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      createRulesSemanticHash: () => "legacy-base-hash",
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        stagedCalls.push(input);
        return {
          status: "completed",
          coverageOutcome: "no_update",
          reportIndexConsistent: true
        };
      }
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: {
        ...createWindowRunJob({ templateIds: ["template-1"] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result.ok).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(stagedCalls).toHaveLength(1);
    expect(stagedCalls[0]).toMatchObject({
      jobId: "job-1",
      bookId: "book-1",
      window: expect.objectContaining({ windowId: "window-1" }),
      template: expect.objectContaining({ templateId: "template-1", outputFileName: "人物.md" })
    });

    const coveragePath = path.join(projectRoot, "metadata", "coverage", "coverage-index.json");
    const coverage = JSON.parse(await fs.readFile(coveragePath, "utf8")) as {
      records: Array<{ rulesSemanticHash: string; status: string }>;
    };
    expect(coverage.records).toEqual([
      expect.objectContaining({
        status: "no_update",
        rulesSemanticHash: expect.not.stringMatching(/^legacy-base-hash$/u)
      })
    ]);
  });

  it("preserves a typed staged pipeline failure code in the runtime result and state", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-failure-code-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const runtimeStates: JobRuntimeState[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async () => {
        throw new Error("legacy chat client must not be called for staged-card-v1");
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async (state) => {
        runtimeStates.push(state);
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async () => {
        throw new StagedCardPipelineError(
          "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED",
          "candidate candidate-0004 exceeded the rejection limit"
        );
      }
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: {
        ...createWindowRunJob({ templateIds: ["template-1"] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "job_failed",
        failureCode: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"
      }
    });
    expect(runtimeStates.at(-1)).toMatchObject({
      status: "failed",
      failureCode: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"
    });
  });

  it("injects configured staged batching sizes into the pipeline boundary", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-batching-settings-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const observedBatching: unknown[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async () => {
        throw new Error("the batching injection test does not call the provider");
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      stagedBatching: {
        candidateScreeningBatchSize: 8,
        mergeBatchSize: 6
      },
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        observedBatching.push(input.batching);
        return {
          status: "completed",
          coverageOutcome: "no_update",
          reportIndexConsistent: true
        };
      }
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: {
        ...createWindowRunJob({ templateIds: ["template-1"] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result.ok).toBe(true);
    expect(observedBatching).toEqual([{
      candidateScreeningBatchSize: 8,
      mergeBatchSize: 6
    }]);
  });

  it("exposes the shared model fallback bridge to exhausted staged retry policies", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-retry-fallback-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    await fs.writeFile(
      path.join(projectRoot, "runs", "job-1", "windows", "window-0002.txt"),
      "第二章\n\n主角继续整理旧资料。",
      "utf8"
    );
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const primaryKeyRef = credentialStore.saveApiKey({
      providerConfigId: "primary-provider",
      apiKey: "sk-primary"
    });
    const fallbackKeyRef = credentialStore.saveApiKey({
      providerConfigId: "fallback-provider",
      apiKey: "sk-fallback"
    });
    const requestUrls: string[] = [];
    const append = vi.fn(async () => {});
    const onModelCandidateChanged = vi.fn();
    let stagedRunCount = 0;
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async (url: string | URL | Request) => {
        requestUrls.push(String(url));
        return new Response(JSON.stringify(createChatCompletionResponse({ content: "{}" })), {
          headers: { "Content-Type": "application/json" },
          status: 200
        });
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onModelCandidateChanged,
      onRuntimeState: async () => {},
      providerStore: createProviderStore([
        createProviderConfig(primaryKeyRef, {
          id: "primary-provider",
          baseUrl: "https://primary.local/v1",
          modelId: "primary-model",
          displayName: "Primary"
        }),
        createProviderConfig(fallbackKeyRef, {
          id: "fallback-provider",
          baseUrl: "https://fallback.local/v1",
          modelId: "fallback-model",
          displayName: "Fallback"
        })
      ]),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        stagedRunCount += 1;
        if (stagedRunCount === 1) {
          const fallbackSession = input.retryModelFallback?.createSession();
          expect(fallbackSession?.maxSwitchesPerRetrySequence).toBeGreaterThan(0);
          await expect(
            fallbackSession?.switchModel({
              retryPolicy: "merge_tool_correction",
              stage: "merge",
              attempts: 3,
              candidateId: "candidate-1",
              mergeMode: "whole_card",
              errorCode: "INVALID_CARD_CONTENT",
              errorMessage: "INVALID_CARD_TITLE"
            })
          ).resolves.toBe(true);
        }
        await input.model.complete({
          stage: "extract",
          context: {
            messages: [{ role: "user", content: `model probe ${stagedRunCount}` }],
            manifest: {
              stage: "extract",
              inputChars: 14,
              estimatedOutputChars: 10
            }
          } as any,
          toolNames: [],
          toolChoice: "none"
        });
        return {
          status: "completed",
          coverageOutcome: "no_update",
          reportIndexConsistent: true
        };
      }
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })],
        windowCount: 2
      }),
      job: {
        ...createWindowRunJob({
          modelId: "primary-model",
          modelSelectionMode: "explicit",
          providerConfigId: "primary-provider",
          templateIds: ["template-1"]
        }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result.ok).toBe(true);
    expect(requestUrls).toEqual([
      "https://fallback.local/v1/chat/completions",
      "https://primary.local/v1/chat/completions"
    ]);
    expect(append).toHaveBeenCalledWith(
      ["上下文", "模型切换"],
      expect.objectContaining({
        原因: "merge_tool_correction_exhausted",
        从: expect.stringContaining("Primary"),
        到: expect.stringContaining("Fallback")
      })
    );
    expect(onModelCandidateChanged).toHaveBeenCalledWith({
      jobId: "job-1",
      candidate: expect.objectContaining({
        providerConfigId: "fallback-provider",
        modelId: "fallback-model"
      })
    });
    expect(
      onModelCandidateChanged.mock.calls.map(([event]) => event.candidate.modelId)
    ).toEqual(["fallback-model", "primary-model"]);
    expect(append).toHaveBeenCalledWith(
      ["上下文", "模型切换"],
      expect.objectContaining({
        原因: "window_scope_ended",
        从: expect.stringContaining("Fallback"),
        到: expect.stringContaining("Primary")
      })
    );
  });

  it("skips unavailable candidates and keeps searching when a selected fallback reports exhausted quota", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-available-fallback-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    let keyIndex = 0;
    const credentialStore = createMemoryCredentialStore({ idFactory: () => `api-key-${++keyIndex}` });
    const primaryKeyRef = credentialStore.saveApiKey({
      providerConfigId: "primary-provider",
      apiKey: "sk-primary"
    });
    const blockedKeyRef = credentialStore.saveApiKey({
      providerConfigId: "blocked-provider",
      apiKey: "sk-blocked"
    });
    const exhaustedKeyRef = credentialStore.saveApiKey({
      providerConfigId: "exhausted-provider",
      apiKey: "sk-exhausted"
    });
    const fallbackKeyRef = credentialStore.saveApiKey({
      providerConfigId: "fallback-provider",
      apiKey: "sk-fallback"
    });
    const missingKeyRef: ApiKeyRef = {
      id: "missing-api-key",
      providerConfigId: "missing-provider"
    };
    const requestUrls: string[] = [];
    const append = vi.fn(async () => {});
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async (url: string | URL | Request) => {
        requestUrls.push(String(url));
        if (String(url).startsWith("https://exhausted.local/")) {
          return new Response(JSON.stringify({ error: { message: "insufficient_quota" } }), {
            headers: { "Content-Type": "application/json" },
            status: 429
          });
        }
        return new Response(JSON.stringify(createChatCompletionResponse({ content: "{}" })), {
          headers: { "Content-Type": "application/json" },
          status: 200
        });
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore([
        createProviderConfig(primaryKeyRef, {
          id: "primary-provider",
          baseUrl: "https://primary.local/v1",
          modelId: "primary-model"
        }),
        createProviderConfig(missingKeyRef, {
          id: "missing-provider",
          baseUrl: "https://missing.local/v1",
          modelId: "missing-model"
        }),
        createProviderConfig(blockedKeyRef, {
          id: "blocked-provider",
          baseUrl: "https://blocked.local/v1",
          modelId: "blocked-model"
        }),
        createProviderConfig(exhaustedKeyRef, {
          id: "exhausted-provider",
          baseUrl: "https://exhausted.local/v1",
          modelId: "exhausted-model"
        }),
        createProviderConfig(fallbackKeyRef, {
          id: "fallback-provider",
          baseUrl: "https://fallback.local/v1",
          modelId: "fallback-model"
        })
      ]),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      tokenPlanWaitGate: {
        getRemainingDelayMs: (context) =>
          context.providerConfigId === "blocked-provider" ? 60_000 : undefined,
        recordFailure: async () => undefined
      },
      runStagedCardPipeline: async (input) => {
        const session = input.retryModelFallback!.createSession();
        await expect(
          session.switchModel({
            retryPolicy: "structured_response_correction",
            stage: "extract",
            attempts: 3,
            errorCode: "STAGED_RESPONSE_REPAIR_EXHAUSTED",
            errorMessage: "invalid JSON"
          })
        ).resolves.toBe(true);
        await input.model.complete({
          stage: "extract",
          context: {
            messages: [{ role: "user", content: "fallback probe" }],
            manifest: { stage: "extract", inputChars: 14, estimatedOutputChars: 10 }
          } as any,
          toolNames: [],
          toolChoice: "none"
        });
        return { status: "completed", coverageOutcome: "no_update", reportIndexConsistent: true };
      }
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: createWindowRunJob({
        modelId: "primary-model",
        modelSelectionMode: "explicit",
        providerConfigId: "primary-provider",
        templateIds: ["template-1"]
      })
    });

    expect(result.ok).toBe(true);
    expect(requestUrls).toEqual([
      "https://exhausted.local/v1/chat/completions",
      "https://fallback.local/v1/chat/completions"
    ]);
    expect(append).toHaveBeenCalledWith(
      ["上下文", "候选模型跳过"],
      expect.objectContaining({ 跳过原因: "credential_unavailable" })
    );
    expect(append).toHaveBeenCalledWith(
      ["上下文", "候选模型跳过"],
      expect.objectContaining({ 跳过原因: "known_quota_blocked" })
    );
  });

  it("recovers a sensitive staged extract by bisecting and skipping only the sensitive single chapter", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-sensitive-extract-"));
    scratchDirs.push(projectRoot);
    const windowText = [
      "# 第151章 安全章节",
      "",
      "SAFE_STAGED_CHAPTER",
      "",
      "# 第152章 敏感章节",
      "",
      "SENSITIVE_STAGED_CHAPTER"
    ].join("\n");
    const windowTextPath = path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt");
    await fs.mkdir(path.dirname(windowTextPath), { recursive: true });
    await fs.writeFile(windowTextPath, windowText, "utf8");

    const artifacts = createWindowArtifacts({
      projectRoot,
      templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
    });
    Object.assign(artifacts.runtimeWindowManifest.windows[0], {
      windowHash: sha256(windowText),
      contextChapterRange: "151-152",
      submittedChapterRange: "151-152",
      contextChapterTitles: ["第151章 安全章节", "第152章 敏感章节"],
      submittedChapterTitles: ["第151章 安全章节", "第152章 敏感章节"],
      characterCount: windowText.length
    });
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-staged-sensitive-extract"
    });
    const append = vi.fn(async (_tags: readonly string[], _value: unknown) => {});
    const requestBodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      const messages = messagesOf(body);
      const system = String(messages.find((message) => message.role === "system")?.content ?? "");
      const user = String(messages.find((message) => message.role === "user")?.content ?? "");
      if (system.includes("独立中间卡片")) {
        if (user.includes("SENSITIVE_STAGED_CHAPTER")) {
          return createSensitiveInputResponse();
        }
        return new Response(
          JSON.stringify(createChatCompletionResponse({ content: JSON.stringify({ cards: [] }) })),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      throw new Error(`unexpected staged request: ${system}`);
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-09T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      // Keep a broken implementation bounded: an outer retry would receive a
      // successful second full-window response, but the assertions below still fail.
      templateBatchFailureRetryIntervalMs: 1
    });

    await expect(
      service.runJobWindows({
        artifacts,
        job: {
          ...createWindowRunJob({ templateIds: ["template-1"] }),
          flowVersion: "staged-card-v1"
        }
      })
    ).resolves.toMatchObject({ ok: true });

    const extractBodies = requestBodies.filter((body) =>
      String(messagesOf(body).find((message) => message.role === "system")?.content ?? "").includes(
        "独立中间卡片"
      )
    );
    expect(requestBodies).toHaveLength(3);
    expect(requestBodies.every((body) => messagesOf(body).length > 1)).toBe(true);
    expect(extractBodies).toHaveLength(3);
    const safeChildExtractPrompt = String(
      messagesOf(extractBodies[1]!).find((message) => message.role === "user")?.content ?? ""
    );
    expect(safeChildExtractPrompt).toContain("SAFE_STAGED_CHAPTER");
    expect(safeChildExtractPrompt).not.toContain("SENSITIVE_STAGED_CHAPTER");
    expect(append).toHaveBeenCalledWith(
      ["简要流程", "输入敏感章节跳过"],
      expect.objectContaining({ 跳过章节编号: ["152"] })
    );
    expect(
      append.mock.calls.filter(([tags]) => JSON.stringify(tags) === JSON.stringify(["错误", "批次重试"]))
    ).toHaveLength(0);
  }, 20000);

  it.each(["match", "merge"] as const)(
    "marks a sensitive staged %s candidate as skipped_sensitive without chapter probing or batch retry",
    async (sensitiveStage) => {
      const projectRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), `novel-extractor-staged-sensitive-${sensitiveStage}-`)
      );
      scratchDirs.push(projectRoot);
      await writeSingleWindowText(projectRoot);
      const template = createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" });
      const reportPath = path.join(projectRoot, "assets", "books", "book-1", "reports", template.fileName);
      await fs.mkdir(path.dirname(reportPath), { recursive: true });
      await fs.writeFile(reportPath, "# 人物\n\n### 韩立\n\n- 身份：旧身份\n", "utf8");

      const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
      const apiKeyRef = credentialStore.saveApiKey({
        providerConfigId: "provider-1",
        apiKey: `sk-staged-sensitive-${sensitiveStage}`
      });
      const append = vi.fn(async (_tags: readonly string[], _value: unknown) => {});
      const requestBodies: Record<string, unknown>[] = [];
      let sensitiveStageAttemptCount = 0;
      const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        requestBodies.push(body);
        const messages = messagesOf(body);
        const system = String(messages.find((message) => message.role === "system")?.content ?? "");
        const user = String(messages.find((message) => message.role === "user")?.content ?? "{}");
        if (system.includes("独立中间卡片")) {
          return new Response(
            JSON.stringify(
              createChatCompletionResponse({
                content: JSON.stringify({
                  cards: [
                    {
                      cardName: "韩立",
                      summary: "韩立获得新身份。",
                      cardMarkdown: "### 韩立\n\n- 身份：新身份\n",
                      evidence: [{ chapterTitle: "第一章", excerpt: "主角整理旧资料。" }]
                    }
                  ]
                })
              })
            ),
            { headers: { "Content-Type": "application/json" }, status: 200 }
          );
        }
        if (system.includes("同一份正式报告中的旧卡片生成当前内容摘要")) {
          const payload = JSON.parse(user) as { cards?: Array<{ cardHash: string; cardId: string }> };
          return new Response(
            JSON.stringify(
              createChatCompletionResponse({
                content: JSON.stringify({
                  summaries: (payload.cards ?? []).map((card) => ({
                    cardHash: card.cardHash,
                    cardId: card.cardId,
                    summary: "韩立是身份明确的修士。"
                  }))
                })
              })
            ),
            { headers: { "Content-Type": "application/json" }, status: 200 }
          );
        }
        if (system.includes("判断当前一张中间候选卡片")) {
          if (sensitiveStage === "match") {
            sensitiveStageAttemptCount += 1;
            if (sensitiveStageAttemptCount === 1) {
              return createSensitiveInputResponse();
            }
            return new Response(
              JSON.stringify(
                createChatCompletionResponse({
                  toolCalls: [
                    createToolCall("match-after-broken-retry", "submit_match_result", {
                      result: "new",
                      matchedCardIds: [],
                      createCandidateCard: true,
                      reason: "仅用于限制回归测试失败时的重试次数。"
                    })
                  ]
                })
              ),
              { headers: { "Content-Type": "application/json" }, status: 200 }
            );
          }
          const payload = JSON.parse(user) as { indexCards: Array<{ cardId: string }> };
          return new Response(
            JSON.stringify(
              createChatCompletionResponse({
                toolCalls: [
                  createToolCall("match-1", "submit_match_result", {
                    result: "matched",
                    matchedCardIds: [payload.indexCards[0]!.cardId],
                    createCandidateCard: false,
                    reason: "同一人物"
                  })
                ]
              })
            ),
            { headers: { "Content-Type": "application/json" }, status: 200 }
          );
        }
        if (system.includes("当前模式：")) {
          if (sensitiveStage === "merge") {
            sensitiveStageAttemptCount += 1;
            if (sensitiveStageAttemptCount === 1) {
              return createSensitiveInputResponse();
            }
            const payload = JSON.parse(user) as {
              candidate: { cardMarkdown: string; cardName: string };
              matchedCards: Array<{ cardId: string }>;
            };
            return new Response(
              JSON.stringify(
                createChatCompletionResponse({
                  toolCalls: [
                    createToolCall("merge-after-broken-retry", "apply_whole_card_changes", {
                      changes: [
                        {
                          targetCardId: payload.matchedCards[0]!.cardId,
                          content: payload.candidate.cardMarkdown,
                          summary: `${payload.candidate.cardName} 的合并后摘要。`
                        }
                      ]
                    })
                  ]
                })
              ),
              { headers: { "Content-Type": "application/json" }, status: 200 }
            );
          }
          throw new Error(`unexpected staged merge request for ${sensitiveStage}`);
        }
        throw new Error(`unexpected staged request: ${system}`);
      });
      const service = createWindowRunService({
        clock: { now: () => "2026-08-09T00:00:00.000Z" },
        credentialStore,
        fetch,
        findExistingReport: () => undefined,
        idGenerator: { createId: (prefix: string) => `${prefix}-1` },
        onRuntimeState: async () => {},
        providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
        registerReport: () => {},
        taskLogger: { append, setSecrets: vi.fn() } as any,
        templateBatchFailureRetryIntervalMs: 1
      });

      await expect(
        service.runJobWindows({
          artifacts: createWindowArtifacts({ projectRoot, templates: [template] }),
          job: {
            ...createWindowRunJob({ templateIds: [template.id] }),
            flowVersion: "staged-card-v1"
          }
        })
      ).resolves.toMatchObject({ ok: true });

      expect(requestBodies.filter((body) => messagesOf(body).length === 1)).toHaveLength(0);
      expect(sensitiveStageAttemptCount).toBe(1);
      expect(
        append.mock.calls.filter(([tags]) => JSON.stringify(tags) === JSON.stringify(["错误", "批次重试"]))
      ).toHaveLength(0);
      expect(append).toHaveBeenCalledWith(
        ["上下文", "输入敏感候选跳过"],
        expect.objectContaining({
          阶段: sensitiveStage,
          候选卡片ID: "candidate-0001",
          处置: "skip_candidate"
        })
      );
      const state = JSON.parse(
        await fs.readFile(
          path.join(projectRoot, "runs", "job-1", "intermediate", "window-1", "template-1.state.json"),
          "utf8"
        )
      ) as { candidates: Array<{ failure?: { code?: string }; status: string }> };
      expect(state.candidates).toEqual([
        expect.objectContaining({
          status: "skipped_sensitive",
          failure: expect.objectContaining({ code: "STAGED_SENSITIVE_CANDIDATE_SKIPPED" })
        })
      ]);
      const coverage = JSON.parse(
        await fs.readFile(path.join(projectRoot, "metadata", "coverage", "coverage-index.json"), "utf8")
      ) as { records: Array<{ status: string }> };
      expect(coverage.records).toEqual([expect.objectContaining({ status: "no_update" })]);
    },
    20000
  );

  it("fails a sensitive staged index once with an auditable blocked terminal state and no chapter probe", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-sensitive-index-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const template = createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" });
    const reportPath = path.join(projectRoot, "assets", "books", "book-1", "reports", template.fileName);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "# 人物\n\n### 韩立\n\n- 身份：旧身份\n", "utf8");
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-staged-sensitive-index"
    });
    const append = vi.fn(async (_tags: readonly string[], _value: unknown) => {});
    const requestBodies: Record<string, unknown>[] = [];
    let indexAttemptCount = 0;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      const messages = messagesOf(body);
      const system = String(messages.find((message) => message.role === "system")?.content ?? "");
      const user = String(messages.find((message) => message.role === "user")?.content ?? "{}");
      if (system.includes("独立中间卡片")) {
        return new Response(
          JSON.stringify(createChatCompletionResponse({ content: JSON.stringify({ cards: [] }) })),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      if (system.includes("同一份正式报告中的旧卡片生成当前内容摘要")) {
        indexAttemptCount += 1;
        if (indexAttemptCount === 1) {
          return createSensitiveInputResponse();
        }
        const payload = JSON.parse(user) as { cards?: Array<{ cardHash: string; cardId: string }> };
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                summaries: (payload.cards ?? []).map((card) => ({
                  cardHash: card.cardHash,
                  cardId: card.cardId,
                  summary: "韩立是修士。"
                }))
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      throw new Error(`unexpected staged request: ${system}`);
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-09T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 1
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates: [template] }),
      job: {
        ...createWindowRunJob({ templateIds: [template.id] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result).toMatchObject({ ok: false, error: { code: "job_failed" } });
    expect(indexAttemptCount).toBe(1);
    expect(requestBodies).toHaveLength(2);
    expect(requestBodies.filter((body) => messagesOf(body).length === 1)).toHaveLength(0);
    expect(append).toHaveBeenCalledWith(
      ["错误", "输入敏感阶段阻塞"],
      expect.objectContaining({
        阶段: "index",
        处置: "block_stage",
        错误代码: "STAGED_SENSITIVE_INPUT_BLOCKED"
      })
    );
    expect(
      append.mock.calls.filter(([tags]) => JSON.stringify(tags) === JSON.stringify(["错误", "批次重试"]))
    ).toHaveLength(0);
  }, 20000);

  it("records the first staged MiniMax Token Plan failure and waits for its reset delay instead of the fixed retry", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-token-plan-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-staged-token-plan"
    });
    let requestCount = 0;
    const fetch = vi.fn(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return new Response(JSON.stringify({ error: { message: "已达到 Token Plan 用量上限" } }), {
          headers: { "Content-Type": "application/json" },
          status: 500
        });
      }
      return new Response(
        JSON.stringify(createChatCompletionResponse({ content: JSON.stringify({ cards: [] }) })),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const tokenPlanWaitGate = {
      getRemainingDelayMs: vi.fn(() => undefined),
      recordFailure: vi.fn(async () => 75)
    };
    const append = vi.fn(async (_tags: readonly string[], _value: unknown) => {});
    const onTokenPlanWaitStarted = vi.fn();
    const onTokenPlanWaitEnded = vi.fn();
    const service = createWindowRunService({
      clock: { now: () => "2026-08-09T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      onTokenPlanWaitStarted,
      onTokenPlanWaitEnded,
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 10,
      tokenPlanWaitGate
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({
          projectRoot,
          templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
        }),
        job: {
          ...createWindowRunJob({ templateIds: ["template-1"] }),
          flowVersion: "staged-card-v1"
        }
      })
    ).resolves.toMatchObject({ ok: true });

    expect(tokenPlanWaitGate.recordFailure).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onTokenPlanWaitStarted).toHaveBeenCalledOnce();
    expect(onTokenPlanWaitEnded).toHaveBeenCalledOnce();
    const retryDelays = append.mock.calls
      .filter(([tags]) => JSON.stringify(tags) === JSON.stringify(["错误", "批次重试"]))
      .map(([, value]) => (value as Record<string, unknown>).下次重试延迟毫秒);
    expect(retryDelays).toEqual([75]);
    expect(append).toHaveBeenCalledWith(
      ["简要流程", "限流"],
      expect.objectContaining({
        模板: "人物模板",
        章节范围: "1",
        错误: "MiniMax Token Plan 额度已用尽，等待额度窗口重置",
        下次重试延迟毫秒: 75
      })
    );
  }, 20000);

  it("treats a staged provider context limit as fatal without entering the fixed batch retry loop", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-context-limit-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-staged-context-limit"
    });
    const append = vi.fn(async (_tags: readonly string[], _value: unknown) => {});
    let requestCount = 0;
    const fetch = vi.fn(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return createContextLimitResponse();
      }
      return new Response(
        JSON.stringify(createChatCompletionResponse({ content: JSON.stringify({ cards: [] }) })),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-09T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 1
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: {
        ...createWindowRunJob({ templateIds: ["template-1"] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result).toMatchObject({ ok: false, error: { code: "job_failed" } });
    const failureMessage = result.ok === false && result.error.code === "job_failed" ? result.error.message : "";
    expect(failureMessage).toContain("上下文超限");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(
      ["错误", "大模型请求失败"],
      expect.objectContaining({ 阶段: "extract", HTTP状态: 400, 输入敏感判定: false })
    );
    expect(
      append.mock.calls.filter(([tags]) => JSON.stringify(tags) === JSON.stringify(["错误", "批次重试"]))
    ).toHaveLength(0);
  }, 20000);

  it("settles successful staged usage before a later model failure terminates the window", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-failed-usage-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-staged-failed-usage"
    });
    let matchAttemptCount = 0;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const system = String(messagesOf(body).find((message) => message.role === "system")?.content ?? "");
      if (system.includes("独立中间卡片")) {
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                cards: [
                  {
                    cardName: "韩立",
                    summary: "韩立整理旧资料。",
                    cardMarkdown: "### 韩立\n\n- 行事：谨慎。",
                    evidence: [{ chapterTitle: "第一章", excerpt: "主角整理旧资料。" }]
                  }
                ]
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      if (system.includes("判断当前一张中间候选卡片")) {
        matchAttemptCount += 1;
        if (matchAttemptCount === 1) {
          return createContextLimitResponse();
        }
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              toolCalls: [
                createToolCall("match-1", "submit_match_result", {
                  result: "new",
                  matchedCardIds: [],
                  createCandidateCard: true,
                  reason: "独立候选卡。"
                })
              ]
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      throw new Error(`unexpected staged request: ${system}`);
    });
    const runtimeStates: JobRuntimeState[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-08-09T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async (state) => {
        runtimeStates.push(structuredClone(state));
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 1
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: {
        ...createWindowRunJob({ templateIds: ["template-1"] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result).toMatchObject({ ok: false, error: { code: "job_failed" } });
    expect(matchAttemptCount).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(runtimeStates.at(-1)).toMatchObject({
      status: "failed",
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        totalTokens: 18
      }
    });
  }, 20000);

  it("forwards the staged merge write-ahead callback to the builtin report-card tool", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-runtime-wal-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const template = createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" });
    const reportPath = path.join(projectRoot, "assets", "books", "book-1", "reports", template.fileName);
    const reportRelativePath = "assets/books/book-1/reports/人物.md";
    const original = "# 人物\n\n### 韩立\n\n- 身份：旧身份\n";
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, original, "utf8");
    const target = parseReportCards({ content: original, reportRelativePath }).cards[0]!;
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const preparedResults: Array<{ newReportHash: string; changed: boolean }> = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async () => {
        throw new Error("this interface regression invokes only the builtin merge tool");
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        if (!input.executeMergeTool) {
          throw new Error("runtime did not provide the staged merge executor");
        }
        const raw = await input.executeMergeTool({
          toolCall: {
            id: "runtime-wal-merge",
            name: "apply_whole_card_changes",
            arguments: {
              changes: [{
                targetCardId: target.cardId,
                content: "### 韩立\n\n- 身份：新身份\n",
                summary: "韩立的运行时写前回执摘要。"
              }]
            }
          },
          scope: {
            outputFileName: template.fileName,
            candidateId: "candidate-0001",
            mergeMode: "whole_card",
            expectedReportHash: hashReportContent(original),
            matchedCardIds: [target.cardId],
            summaryMaxChars: 80
          },
          prepareReceipt: async (prepared) => {
            // The executor must not defer this callback until after the tool
            // returns: it is the persistence boundary before report mutation.
            expect(await fs.readFile(reportPath, "utf8")).toBe(original);
            preparedResults.push({
              newReportHash: prepared.newReportHash,
              changed: prepared.changed
            });
          }
        });
        expect(JSON.parse(String(raw))).toMatchObject({
          changed: true,
          newReportHash: preparedResults[0]?.newReportHash
        });
        return {
          status: "completed",
          coverageOutcome: "written",
          reportIndexConsistent: true
        };
      }
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({ projectRoot, templates: [template] }),
        job: {
          ...createWindowRunJob({ templateIds: [template.id] }),
          flowVersion: "staged-card-v1"
        }
      })
    ).resolves.toMatchObject({ ok: true });

    expect(preparedResults).toHaveLength(1);
    expect(preparedResults[0]).toMatchObject({ changed: true, newReportHash: expect.any(String) });
    await expect(fs.readFile(reportPath, "utf8")).resolves.toContain("- 身份：新身份");
  });

  it("processes an uncovered template when another template with the same output is already covered", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-coverage-template-id-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const templates = [
      createTemplate({ id: "template-a", name: "人物", fileName: "同一报告.md" }),
      createTemplate({ id: "template-b", name: "关系", fileName: "同一报告.md" })
    ];
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const stagedTemplateIds: string[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async () => {
        throw new Error("injected staged pipeline must not call the provider");
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        stagedTemplateIds.push(input.template.templateId);
        return {
          status: "completed",
          coverageOutcome: "no_update",
          reportIndexConsistent: true
        };
      }
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({ projectRoot, templates: [templates[0]!] }),
        job: {
          ...createWindowRunJob({ templateIds: ["template-a"] }),
          flowVersion: "staged-card-v1"
        }
      })
    ).resolves.toMatchObject({ ok: true });
    stagedTemplateIds.length = 0;

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({ projectRoot, templates }),
        job: {
          ...createWindowRunJob({
            skipAlreadyExtracted: true,
            templateBatchSize: 2,
            templateIds: templates.map((template) => template.id)
          }),
          flowVersion: "staged-card-v1"
        }
      })
    ).resolves.toMatchObject({ ok: true });

    expect(stagedTemplateIds).toEqual(["template-b"]);
    const coverage = JSON.parse(
      await fs.readFile(path.join(projectRoot, "metadata", "coverage", "coverage-index.json"), "utf8")
    ) as { records: Array<{ templateId: string }> };
    expect(coverage.records.map((record) => record.templateId)).toEqual(
      expect.arrayContaining(["template-a", "template-b"])
    );
  });

  it("runs same-report extraction in parallel but serializes the following report/index transaction", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-shared-report-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const templates = [
      createTemplate({ id: "template-z", name: "人物", fileName: "同一报告.md" }),
      createTemplate({ id: "template-a", name: "关系", fileName: "同一报告.md" })
    ];
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const bothExtractionsEntered = createDeferred();
    const releaseExtractions = createDeferred();
    const firstMatchEntered = createDeferred();
    const releaseFirstMatch = createDeferred();
    let extractionRequestCount = 0;
    let matchRequestCount = 0;
    const immediateUsageStates: JobRuntimeState[] = [];
    const completedWindowUsages: Array<JobRuntimeState["usage"]> = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const system = String(messagesOf(body).find((message) => message.role === "system")?.content ?? "");
      if (system.includes("独立中间卡片")) {
        extractionRequestCount += 1;
        if (extractionRequestCount === 2) {
          bothExtractionsEntered.resolve();
        }
        await releaseExtractions.promise;
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                cards: [
                  {
                    cardName: "韩立",
                    summary: "韩立整理旧资料。",
                    cardMarkdown: "### 韩立\n\n- 行事：谨慎。",
                    evidence: [{ chapterTitle: "第1章", excerpt: "主角整理旧资料。" }]
                  }
                ]
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      if (system.includes("判断当前一张中间候选卡片")) {
        matchRequestCount += 1;
        if (matchRequestCount === 1) {
          firstMatchEntered.resolve();
          await releaseFirstMatch.promise;
        }
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              toolCalls: [createToolCall("match-1", "submit_match_result", {
                result: "new",
                matchedCardIds: [],
                createCandidateCard: true,
                reason: "独立候选卡。"
              })]
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      if (system.includes("你负责为同一份正式报告中的旧卡片生成当前内容摘要")) {
        const userContent = String(messagesOf(body).find((message) => message.role === "user")?.content ?? "{}");
        const payload = JSON.parse(userContent) as { cards?: Array<{ cardHash: string; cardId: string }> };
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                summaries: (payload.cards ?? []).map((card) => ({
                  cardHash: card.cardHash,
                  cardId: card.cardId,
                  summary: "韩立是谨慎整理旧资料的修士。"
                }))
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      throw new Error(`unexpected staged request: ${system}`);
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeCreated: ({ runtime }) => {
        runtime.events.subscribe((event) => {
          if (event.type === "job.window.completed") {
            completedWindowUsages.push(event.payload.usage as JobRuntimeState["usage"]);
          }
        });
      },
      onRuntimeState: async (state) => {
        immediateUsageStates.push(structuredClone(state));
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any
    });

    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates }),
      job: {
        ...createWindowRunJob({
          templateBatchSize: 1,
          templateIds: templates.map((template) => template.id)
        }),
        flowVersion: "staged-card-v1"
      }
    });

    await bothExtractionsEntered.promise;
    expect(extractionRequestCount).toBe(2);
    expect(matchRequestCount).toBe(0);
    releaseExtractions.resolve();
    await firstMatchEntered.promise;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(immediateUsageStates.at(-1)?.usage).toMatchObject({
      inputTokens: 22,
      outputTokens: 14,
      totalTokens: 36
    });
    const matchRequestsBeforeFirstTransactionCompletes = matchRequestCount;
    releaseFirstMatch.resolve();
    await expect(runPromise).resolves.toMatchObject({
      ok: true,
      state: {
        usage: {
          inputTokens: 44,
          outputTokens: 28,
          totalTokens: 72
        }
      }
    });

    expect(extractionRequestCount).toBe(2);
    expect(matchRequestsBeforeFirstTransactionCompletes).toBe(1);
    expect(completedWindowUsages).toHaveLength(2);
    expect(completedWindowUsages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ totalTokens: 36 }),
        expect.objectContaining({ totalTokens: 36 })
      ])
    );
    const indexRoot = path.join(projectRoot, "metadata", "card-index", "book-1");
    const reportIdentity = toReportCardIndexIdentity(
      "assets/books/book-1/reports/同一报告.md",
      "同一报告.md"
    );
    const index = JSON.parse(
      await fs.readFile(path.join(indexRoot, `${reportIdentity}.index.json`), "utf8")
    ) as { reportIdentity?: string };
    expect(index.reportIdentity).toBe(reportIdentity);
    await expect(fs.readdir(indexRoot)).resolves.toEqual([`${reportIdentity}.index.json`]);
  }, 20000);

  it("derives the same report-card index path when separate tasks select different templates for one report", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-report-identity-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const templateA = createTemplate({ id: "template-a", name: "人物", fileName: "同一报告.md" });
    const templateB = createTemplate({ id: "template-b", name: "关系", fileName: "同一报告.md" });
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const system = String(messagesOf(body).find((message) => message.role === "system")?.content ?? "");
      if (!system.includes("独立中间卡片")) {
        throw new Error(`unexpected staged request: ${system}`);
      }
      return new Response(
        JSON.stringify(createChatCompletionResponse({ content: JSON.stringify({ cards: [] }) })),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any
    });

    for (const template of [templateA, templateB]) {
      await expect(
        service.runJobWindows({
          artifacts: createWindowArtifacts({ projectRoot, templates: [template] }),
          job: {
            ...createWindowRunJob({ templateIds: [template.id] }),
            flowVersion: "staged-card-v1"
          }
        })
      ).resolves.toMatchObject({ ok: true });
    }

    const reportIdentity = toReportCardIndexIdentity(
      "assets/books/book-1/reports/同一报告.md",
      "同一报告.md"
    );
    const indexRoot = path.join(projectRoot, "metadata", "card-index", "book-1");
    await expect(fs.readdir(indexRoot)).resolves.toEqual([`${reportIdentity}.index.json`]);
    const index = JSON.parse(
      await fs.readFile(path.join(indexRoot, `${reportIdentity}.index.json`), "utf8")
    ) as { reportIdentity?: string };
    expect(index.reportIdentity).toBe(reportIdentity);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("uses the real staged runtime adapter for provider calls, report registration, and final coverage", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-runtime-adapter-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const template = createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" });
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const requestBodies: Record<string, unknown>[] = [];
    const unexpectedSystems: string[] = [];
    const registerReport = vi.fn(async () => {});
    const append = vi.fn(async (_tags: readonly string[], _value: unknown) => {});
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      const system = String(messagesOf(body).find((message) => message.role === "system")?.content ?? "");
      if (system.includes("独立中间卡片")) {
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                cards: [
                  {
                    cardName: "韩立",
                    summary: "韩立谨慎整理旧资料。",
                    cardMarkdown: "### 韩立\n\n- 行事：谨慎。",
                    evidence: [{ chapterTitle: "第1章", excerpt: "主角整理旧资料。" }]
                  }
                ]
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      if (system.includes("判断当前一张中间候选卡片")) {
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              toolCalls: [createToolCall("match-1", "submit_match_result", {
                result: "new",
                matchedCardIds: [],
                createCandidateCard: true,
                reason: "报告中尚无此卡。"
              })]
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      unexpectedSystems.push(system);
      return new Response(
        JSON.stringify(createChatCompletionResponse({ content: JSON.stringify({ summaries: [] }) })),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport,
      taskLogger: { append, setSecrets: vi.fn() } as any
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates: [template] }),
      job: {
        ...createWindowRunJob({ templateIds: [template.id] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result.ok).toBe(true);
    expect(unexpectedSystems).toEqual([]);
    expect(requestBodies).toHaveLength(2);
    expect(JSON.stringify(messagesOf(requestBodies[0]!))).toContain("主角整理旧资料");
    expect(JSON.stringify(messagesOf(requestBodies[1]!))).not.toContain("主角整理旧资料");
    expect(requestBodies[0]?.tools === undefined || JSON.stringify(requestBodies[0]?.tools) === "[]").toBe(true);
    expect(JSON.stringify(requestBodies[1]?.tools)).toContain("submit_match_result");
    await expect(
      fs.readFile(path.join(projectRoot, "assets", "books", "book-1", "reports", template.fileName), "utf8")
    ).resolves.toContain("### 韩立");
    expect(registerReport).toHaveBeenCalledTimes(1);
    const coverage = JSON.parse(
      await fs.readFile(path.join(projectRoot, "metadata", "coverage", "coverage-index.json"), "utf8")
    ) as { records: Array<{ status: string }> };
    expect(coverage.records).toEqual([expect.objectContaining({ status: "written" })]);
    const stagedManifests = append.mock.calls
      .map(([, value]) => value as { contextManifest?: { containsRawNovelText?: boolean; stage?: string } })
      .filter((value) => value.contextManifest !== undefined);
    expect(stagedManifests.some((value) => value.contextManifest?.stage === "extract" && value.contextManifest.containsRawNovelText)).toBe(true);
    expect(stagedManifests.some((value) => value.contextManifest?.stage === "match" && value.contextManifest.containsRawNovelText)).toBe(false);
  });

  it("skips MiniMax-M2.7 when its context is too small and continues to DeepSeek Flash", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-fallback-budget-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const reportsRoot = path.join(projectRoot, "assets", "books", "book-1", "reports");
    await fs.mkdir(reportsRoot, { recursive: true });
    await fs.writeFile(path.join(reportsRoot, "人物.md"), "# 人物\n\n### 韩立\n\n- 身份：旧身份\n", "utf8");

    const credentialStore = createMemoryCredentialStore({ idFactory: () => `api-key-${Math.random()}` });
    const largeKeyRef = credentialStore.saveApiKey({ providerConfigId: "minimax-m3", apiKey: "sk-large" });
    const smallKeyRef = credentialStore.saveApiKey({ providerConfigId: "minimax-m27", apiKey: "sk-small" });
    const deepseekKeyRef = credentialStore.saveApiKey({ providerConfigId: "deepseek", apiKey: "sk-deepseek" });
    const providers = [
      createProviderConfig(largeKeyRef, {
        id: "minimax-m3",
        baseUrl: "https://m3.local/v1",
        modelId: "MiniMax-M3",
        displayName: "MiniMax M3",
        contextWindow: 1_000_000
      }),
      createProviderConfig(smallKeyRef, {
        id: "minimax-m27",
        baseUrl: "https://m27.local/v1",
        modelId: "MiniMax-M2.7",
        displayName: "MiniMax M2.7",
        contextWindow: 1
      }),
      createProviderConfig(deepseekKeyRef, {
        id: "deepseek",
        baseUrl: "https://deepseek.local/v1",
        modelId: "deepseek-v4-flash",
        displayName: "DeepSeek Flash",
        contextWindow: 1_000_000
      })
    ];
    const requestUrls: string[] = [];
    const append = vi.fn(async () => {});
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requestUrls.push(String(url));
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const system = String(messagesOf(body).find((message) => message.role === "system")?.content ?? "");
      const user = String(messagesOf(body).find((message) => message.role === "user")?.content ?? "{}");
      if (system.includes("独立中间卡片")) {
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                cards: [
                  {
                    cardName: "韩立",
                    summary: "韩立获得了新身份。",
                    cardMarkdown: "### 韩立\n\n- 身份：新身份\n",
                    evidence: [{ chapterTitle: "第一章", excerpt: "主角整理旧资料。" }]
                  }
                ]
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      if (system.includes("同一份正式报告中的旧卡片生成当前内容摘要")) {
        const payload = JSON.parse(user) as { cards?: Array<{ cardId: string }> };
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                summaries: (payload.cards ?? []).map((card) => ({ cardId: card.cardId, summary: "韩立的旧摘要。" }))
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      if (system.includes("判断当前一张中间候选卡片")) {
        const payload = JSON.parse(user) as { indexCards: Array<{ cardId: string }> };
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              toolCalls: [createToolCall("match-1", "submit_match_result", {
                result: "matched",
                matchedCardIds: [payload.indexCards[0]!.cardId],
                createCandidateCard: false,
                reason: "同一人物"
              })]
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      if (system.includes("当前模式：")) {
        if (String(url).startsWith("https://deepseek.local/")) {
          const payload = JSON.parse(user) as { matchedCards: Array<{ cardId: string }> };
          return new Response(
            JSON.stringify(createChatCompletionResponse({
              toolCalls: [createToolCall("deepseek-merge", "apply_whole_card_changes", {
                changes: [{
                  targetCardId: payload.matchedCards[0]!.cardId,
                  content: "### 韩立\n\n- 身份：新身份\n",
                  summary: "韩立身份已更新。"
                }]
              })]
            })),
            { headers: { "Content-Type": "application/json" }, status: 200 }
          );
        }
        return new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
          headers: { "Content-Type": "application/json" },
          status: 429
        });
      }
      throw new Error(`unexpected staged request: ${system}`);
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-09T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(providers),
      retryModels: [
        { providerConfigId: "minimax-m27", modelId: "MiniMax-M2.7" },
        { providerConfigId: "deepseek", modelId: "deepseek-v4-flash" }
      ],
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 1
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: {
        ...createWindowRunJob({
          modelId: "MiniMax-M3",
          modelSelectionMode: "auto",
          providerConfigId: "minimax-m3",
          templateIds: ["template-1"]
        }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result.ok).toBe(true);
    expect(requestUrls.filter((url) => url.includes("m3.local"))).toHaveLength(4);
    expect(requestUrls.some((url) => url.includes("m27.local"))).toBe(false);
    expect(requestUrls.some((url) => url.includes("deepseek.local"))).toBe(true);
    expect(append).toHaveBeenCalledWith(
      ["上下文", "候选模型跳过"],
      expect.objectContaining({
        候选模型: expect.stringContaining("MiniMax-M2.7"),
        跳过原因: "context_budget_exceeded"
      })
    );
  }, 20000);

  it("fails with an explicit context-capacity error when all ordered retry models are too small", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-no-compatible-fallback-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    let keyIndex = 0;
    const credentialStore = createMemoryCredentialStore({ idFactory: () => `api-key-${++keyIndex}` });
    const m3KeyRef = credentialStore.saveApiKey({ providerConfigId: "minimax-m3", apiKey: "sk-m3" });
    const m27KeyRef = credentialStore.saveApiKey({ providerConfigId: "minimax-m27", apiKey: "sk-m27" });
    const deepseekKeyRef = credentialStore.saveApiKey({ providerConfigId: "deepseek", apiKey: "sk-deepseek" });
    const fetch = vi.fn(async () => {
      throw new Error("no undersized retry model may issue a provider request");
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-09T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore([
        createProviderConfig(m3KeyRef, {
          id: "minimax-m3",
          modelId: "MiniMax-M3",
          contextWindow: 1_000_000
        }),
        createProviderConfig(m27KeyRef, {
          id: "minimax-m27",
          modelId: "MiniMax-M2.7",
          contextWindow: 1
        }),
        createProviderConfig(deepseekKeyRef, {
          id: "deepseek",
          modelId: "deepseek-v4-flash",
          contextWindow: 1
        })
      ]),
      retryModels: [
        { providerConfigId: "minimax-m27", modelId: "MiniMax-M2.7" },
        { providerConfigId: "deepseek", modelId: "deepseek-v4-flash" }
      ],
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        const session = input.retryModelFallback!.createSession();
        await session.switchModel({
          retryPolicy: "merge_tool_correction",
          stage: "merge",
          attempts: 3,
          errorCode: "TOOL_ARGUMENTS_INVALID",
          errorMessage: "invalid merge arguments"
        });
        await input.model.complete({
          stage: "merge",
          context: {
            messages: [{ role: "user", content: "oversized merge" }],
            manifest: {
              stage: "merge",
              inputChars: 10_000,
              estimatedOutputChars: 1_000,
              candidateId: "candidate-1",
              mergeMode: "whole_card"
            }
          } as any,
          toolNames: getDefaultConfig().stagedCardFlowDefaults.stageToolNames.merge.whole_card,
          toolChoice: "required"
        });
        throw new Error("unreachable compatible retry model state");
      }
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: {
        ...createWindowRunJob({
          modelId: "MiniMax-M3",
          modelSelectionMode: "auto",
          providerConfigId: "minimax-m3",
          templateIds: ["template-1"]
        }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        failureCode: "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
        message: expect.stringContaining("no configured retry model has enough context capacity")
      }
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("routes jobs without a flowVersion through the staged coverage hash", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-legacy-runtime-hash-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      createRulesSemanticHash: () => "legacy-base-hash",
      fetch: vi.fn(async () =>
        new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
          headers: { "Content-Type": "application/json" },
          status: 200
        })
      ),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any
    });

    await expect(
      service.runJobWindows({
        artifacts: createWindowArtifacts({
          projectRoot,
          templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
        }),
        job: createWindowRunJob({ templateIds: ["template-1"] })
      })
    ).resolves.toMatchObject({ ok: true });

    const coverage = JSON.parse(
      await fs.readFile(path.join(projectRoot, "metadata", "coverage", "coverage-index.json"), "utf8")
    ) as { records: Array<{ rulesSemanticHash: string }> };
    expect(coverage.records[0]?.rulesSemanticHash).not.toBe("legacy-base-hash");
  });

  it("keeps the historical v1 semantic hash and makes v2 template and scope-review policy hashing explicit", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-prompt-hash-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const semanticHashes: string[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-08-11T00:00:00.000Z" },
      credentialStore,
      createRulesSemanticHash: () => "stable-base-hash",
      fetch: vi.fn(async () => {
        throw new Error("staged pipeline mock should receive this request");
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        if (!input.rulesSemanticHash) {
          throw new Error("staged pipeline input must include a rules semantic hash");
        }
        semanticHashes.push(input.rulesSemanticHash);
        return {
          status: "completed",
          coverageOutcome: "no_update",
          reportIndexConsistent: true
        };
      }
    });

    const hashFor = async (
      body: string,
      promptContractVersion: "staged-prompt-v1" | "staged-prompt-v2"
    ): Promise<string> => {
      semanticHashes.length = 0;
      const template = createTemplate({
        id: "template-1",
        name: "人物",
        fileName: "人物.md",
        body
      });
      await expect(
        service.runJobWindows({
          artifacts: createWindowArtifacts({ projectRoot, templates: [template] }),
          job: {
            ...createWindowRunJob({ templateIds: [template.id] }),
            flowVersion: "staged-card-v1",
            promptContractVersion
          }
        })
      ).resolves.toMatchObject({ ok: true });
      expect(semanticHashes).toHaveLength(1);
      return semanticHashes[0]!;
    };

    const v2First = await hashFor("冻结模板正文-A", "staged-prompt-v2");
    const v2Repeated = await hashFor("冻结模板正文-A", "staged-prompt-v2");
    const v2ChangedBody = await hashFor("冻结模板正文-B", "staged-prompt-v2");
    const v1 = await hashFor("冻结模板正文-A", "staged-prompt-v1");

    expect(v2Repeated).toBe(v2First);
    expect(v2ChangedBody).not.toBe(v2First);
    expect(v1).toBe("9fa2cb21dec346bbc8ee4e15e131e47c95945d0730affdebc4f75ead4983b1c8");
    expect(v1).not.toBe(v2First);
  });

  it("builds compressed template fields only for v1 staged jobs", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-template-profile-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const pipelineInputs: Array<{
      promptContractVersion: "staged-prompt-v1" | "staged-prompt-v2";
      template: { promptProfile: string; mergeRules: string };
    }> = [];
    const promptProfileSpy = vi.spyOn(templatePromptProfile, "buildTemplatePromptProfile");
    const service = createWindowRunService({
      clock: { now: () => "2026-08-11T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async () => {
        throw new Error("injected staged pipeline must not call the provider");
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        pipelineInputs.push({
          promptContractVersion: input.promptContractVersion,
          template: {
            promptProfile: input.template.promptProfile,
            mergeRules: input.template.mergeRules
          }
        });
        return {
          status: "completed",
          coverageOutcome: "no_update",
          reportIndexConsistent: true
        };
      }
    });
    const artifacts = createWindowArtifacts({
      projectRoot,
      templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
    });

    try {
      await expect(
        service.runJobWindows({
          artifacts,
          job: {
            ...createWindowRunJob({ templateIds: ["template-1"] }),
            promptContractVersion: "staged-prompt-v2"
          }
        })
      ).resolves.toMatchObject({ ok: true });
      expect(pipelineInputs[0]).toEqual({
        promptContractVersion: "staged-prompt-v2",
        template: { promptProfile: "", mergeRules: "" }
      });
      expect(promptProfileSpy).not.toHaveBeenCalled();

      await expect(
        service.runJobWindows({
          artifacts,
          job: {
            ...createWindowRunJob({ templateIds: ["template-1"] }),
            promptContractVersion: "staged-prompt-v1"
          }
        })
      ).resolves.toMatchObject({ ok: true });
      expect(pipelineInputs[1]).toMatchObject({
        promptContractVersion: "staged-prompt-v1",
        template: {
          promptProfile: expect.stringContaining("templateId:"),
          mergeRules: expect.stringContaining("模板")
        }
      });
      expect(promptProfileSpy).toHaveBeenCalledTimes(1);
    } finally {
      promptProfileSpy.mockRestore();
    }
  });

  it("does not build compressed template fields while v2 bootstraps a covered report index", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-v2-index-template-profile-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const template = createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" });
    const artifacts = createWindowArtifacts({ projectRoot, templates: [template] });
    const reportPath = path.join(projectRoot, "assets", "books", "book-1", "reports", template.fileName);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "### 韩立\n\n- 身份：修士\n", "utf8");
    await writeCoverageIndexForArtifacts({
      artifacts,
      projectRoot,
      semanticHashForTemplate: () => "legacy-base-hash"
    });
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const promptProfileSpy = vi.spyOn(templatePromptProfile, "buildTemplatePromptProfile");
    const requestBodies: Record<string, unknown>[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-08-11T00:00:00.000Z" },
      credentialStore,
      createRulesSemanticHash: () => "legacy-base-hash",
      fetch: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        requestBodies.push(body);
        const payload = JSON.parse(
          String(messagesOf(body).find((message) => message.role === "user")?.content ?? "{}")
        ) as {
          protocolVersion?: string;
          data?: { cards?: Array<{ cardId: string }> };
        };
        expect(payload.protocolVersion).toBe("staged-prompt-v2");
        return new Response(
          JSON.stringify(
            createChatCompletionResponse({
              content: JSON.stringify({
                summaries: (payload.data?.cards ?? []).map((card) => ({
                  cardId: card.cardId,
                  summary: "韩立是谨慎行事的修士。"
                }))
              })
            })
          ),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any
    });

    try {
      await expect(
        service.runJobWindows({
          artifacts,
          job: {
            ...createWindowRunJob({ skipAlreadyExtracted: true, templateIds: [template.id] }),
            flowVersion: "staged-card-v1",
            promptContractVersion: "staged-prompt-v2"
          }
        })
      ).resolves.toMatchObject({ ok: true });
      expect(requestBodies).toHaveLength(1);
      expect(promptProfileSpy).not.toHaveBeenCalled();
    } finally {
      promptProfileSpy.mockRestore();
    }
  });

  it("retries a MiniMax HTTP 529 while bootstrapping a covered report index", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-529-index-bootstrap-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const template = createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" });
    const artifacts = createWindowArtifacts({ projectRoot, templates: [template] });
    const reportPath = path.join(projectRoot, "assets", "books", "book-1", "reports", template.fileName);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, "### 韩立\n\n- 身份：修士\n", "utf8");
    await writeCoverageIndexForArtifacts({
      artifacts,
      projectRoot,
      semanticHashForTemplate: () => "legacy-base-hash"
    });
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    let indexAttemptCount = 0;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      indexAttemptCount += 1;
      if (indexAttemptCount === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: "server_error",
              message: "当前服务集群负载较高，请稍后重试，感谢您的耐心等待。 (2064)"
            }
          }),
          { headers: { "Content-Type": "application/json" }, status: 529 }
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const user = String(
        messagesOf(body).find((item) => item.role === "user")?.content ?? "{}"
      );
      const payload = JSON.parse(user) as { cards?: Array<{ cardId: string }> };
      return new Response(
        JSON.stringify(
          createChatCompletionResponse({
            content: JSON.stringify({
              summaries: (payload.cards ?? []).map((card) => ({
                cardId: card.cardId,
                summary: "韩立是谨慎行事的修士。"
              }))
            })
          })
        ),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const append = vi.fn(async () => {});
    const minimaxProvider: ProviderConfig = {
      ...createProviderConfig(apiKeyRef, {
        baseUrl: "https://minimax.local/v1",
        modelId: "MiniMax-M3"
      }),
      presetId: "minimax"
    };
    const service = createWindowRunService({
      clock: { now: () => "2026-08-15T16:14:38.000Z" },
      credentialStore,
      createRulesSemanticHash: () => "legacy-base-hash",
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(minimaxProvider),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 1
    });

    await expect(
      service.runJobWindows({
        artifacts,
        job: createWindowRunJob({
          modelId: "MiniMax-M3",
          skipAlreadyExtracted: true,
          templateIds: [template.id]
        })
      })
    ).resolves.toMatchObject({ ok: true });

    expect(indexAttemptCount).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenCalledWith(
      ["简要流程", "执行失败"],
      expect.objectContaining({
        下次重试延迟毫秒: 1,
        窗口: "旧报告索引补建"
      })
    );
  });

  it("bootstraps a legacy report card index without sending window raw text or changing covered work", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-legacy-index-bootstrap-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const template = createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" });
    const artifacts = createWindowArtifacts({ projectRoot, templates: [template] });
    const reportContent = "### 韩立\n\n- 身份：修士\n";
    const reportPath = path.join(projectRoot, "assets", "books", "book-1", "reports", template.fileName);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, reportContent, "utf8");
    await writeCoverageIndexForArtifacts({
      artifacts,
      projectRoot,
      semanticHashForTemplate: () => "legacy-base-hash"
    });
    const coveragePath = path.join(projectRoot, "metadata", "coverage", "coverage-index.json");
    const coverageBefore = await fs.readFile(coveragePath, "utf8");
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const requestBodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      expect(body.tools ?? []).toEqual([]);
      const userContent = String(messagesOf(body).find((message) => message.role === "user")?.content ?? "");
      expect(userContent).not.toContain("主角整理旧资料");
      const payload = JSON.parse(userContent) as {
        cards: Array<{ cardId: string; cardHash: string }>;
      };
      return new Response(
        JSON.stringify(
          createChatCompletionResponse({
            content: JSON.stringify({
              summaries: payload.cards.map((card) => ({
                cardId: card.cardId,
                cardHash: card.cardHash,
                summary: "韩立是谨慎行事的修士。"
              }))
            })
          })
        ),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      createRulesSemanticHash: () => "legacy-base-hash",
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any
    });
    const legacyJob = createWindowRunJob({
      skipAlreadyExtracted: true,
      templateIds: [template.id]
    });

    await expect(service.runJobWindows({ artifacts, job: legacyJob })).resolves.toMatchObject({ ok: true });

    expect(requestBodies).toHaveLength(1);
    expect((legacyJob as { flowVersion?: unknown }).flowVersion).toBeUndefined();
    await expect(fs.readFile(reportPath, "utf8")).resolves.toBe(reportContent);
    await expect(fs.readFile(coveragePath, "utf8")).resolves.toBe(coverageBefore);
    const index = JSON.parse(
      await fs.readFile(toReportCardIndexPath(projectRoot, template.fileName), "utf8")
    ) as { cards: Array<{ cardName: string; summary: string }> };
    expect(index.cards).toEqual([
      expect.objectContaining({ cardName: "韩立", summary: "韩立是谨慎行事的修士。" })
    ]);
  });

  it("reuses legacy coverage after an explicit staged migration, bootstraps the index, and runs only pending windows", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-migration-coverage-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    await fs.writeFile(
      path.join(projectRoot, "runs", "job-1", "windows", "window-0002.txt"),
      "第11章\n\n主角整理迁移后的新资料。",
      "utf8"
    );
    const template = createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" });
    const artifacts = createWindowArtifacts({ projectRoot, templates: [template], windowCount: 2 });
    const reportContent = "### 韩立\n\n- 身份：修士\n";
    const reportPath = path.join(projectRoot, "assets", "books", "book-1", "reports", template.fileName);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, reportContent, "utf8");
    await writeCoverageIndexForArtifacts({
      artifacts,
      coveredWindowIds: ["window-1"],
      projectRoot,
      semanticHashForTemplate: () => "legacy-base-hash"
    });
    const coveragePath = path.join(projectRoot, "metadata", "coverage", "coverage-index.json");
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const requestStages: string[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(body.tools ?? []).toEqual([]);
      const userContent = String(messagesOf(body).find((message) => message.role === "user")?.content ?? "");
      expect(userContent).not.toContain("主角整理旧资料");
      const payload = JSON.parse(userContent) as {
        cards: Array<{ cardId: string; cardHash: string }>;
      };
      requestStages.push("index");
      return new Response(
        JSON.stringify(
          createChatCompletionResponse({
            content: JSON.stringify({
              summaries: payload.cards.map((card) => ({
                cardId: card.cardId,
                cardHash: card.cardHash,
                summary: "韩立是谨慎行事的修士。"
              }))
            })
          })
        ),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const stagedCalls: unknown[] = [];
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      createRulesSemanticHash: () => "legacy-base-hash",
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        stagedCalls.push(input);
        return { status: "completed", coverageOutcome: "no_update", reportIndexConsistent: true };
      }
    });

    const result = await service.runJobWindows({
      artifacts,
      job: {
        ...createWindowRunJob({ skipAlreadyExtracted: true, templateIds: [template.id] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result).toMatchObject({ ok: true });
    expect(requestStages).toEqual(["index"]);
    expect(stagedCalls).toHaveLength(1);
    expect(stagedCalls[0]).toMatchObject({
      window: expect.objectContaining({ windowId: "window-2" })
    });
    await expect(fs.readFile(reportPath, "utf8")).resolves.toBe(reportContent);
    const coverage = JSON.parse(await fs.readFile(coveragePath, "utf8")) as {
      records: Array<{ rulesSemanticHash: string; submittedChapterRange: string }>;
    };
    expect(coverage.records).toHaveLength(2);
    expect(coverage.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rulesSemanticHash: "legacy-base-hash", submittedChapterRange: "1" }),
        expect.objectContaining({
          rulesSemanticHash: expect.not.stringMatching(/^legacy-base-hash$/u),
          submittedChapterRange: "2"
        })
      ])
    );
    const index = JSON.parse(
      await fs.readFile(toReportCardIndexPath(projectRoot, template.fileName), "utf8")
    ) as { cards: Array<{ cardName: string; summary: string }> };
    expect(index.cards).toEqual([
      expect.objectContaining({ cardName: "韩立", summary: "韩立是谨慎行事的修士。" })
    ]);
  });

  it("stops a legacy job after index bootstrap failure without starting a window pipeline or changing report coverage", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-legacy-index-bootstrap-failure-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const template = createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" });
    const artifacts = createWindowArtifacts({ projectRoot, templates: [template] });
    const reportContent = "### 韩立\n\n- 身份：修士\n";
    const reportPath = path.join(projectRoot, "assets", "books", "book-1", "reports", template.fileName);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, reportContent, "utf8");
    await writeCoverageIndexForArtifacts({
      artifacts,
      projectRoot,
      semanticHashForTemplate: () => "legacy-base-hash"
    });
    const coveragePath = path.join(projectRoot, "metadata", "coverage", "coverage-index.json");
    const coverageBefore = await fs.readFile(coveragePath, "utf8");
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const requestBodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requestBodies.push(body);
      expect(body.tools ?? []).toEqual([]);
      const serializedMessages = JSON.stringify(messagesOf(body));
      expect(serializedMessages).not.toContain("主角整理旧资料");
      return new Response(
        JSON.stringify(createChatCompletionResponse({ content: "not-valid-json" })),
        { headers: { "Content-Type": "application/json" }, status: 200 }
      );
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      createRulesSemanticHash: () => "legacy-base-hash",
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any
    });

    const result = await service.runJobWindows({
      artifacts,
      job: createWindowRunJob({ skipAlreadyExtracted: true, templateIds: [template.id] })
    });

    expect(result.ok).toBe(false);
    expect(requestBodies.length).toBeGreaterThan(0);
    expect(requestBodies.every((body) => JSON.stringify(messagesOf(body)).includes("当前窗口小说证据"))).toBe(false);
    await expect(fs.readFile(reportPath, "utf8")).resolves.toBe(reportContent);
    await expect(fs.readFile(coveragePath, "utf8")).resolves.toBe(coverageBefore);
    const index = JSON.parse(
      await fs.readFile(toReportCardIndexPath(projectRoot, template.fileName), "utf8")
    ) as { bootstrapFailure?: { code?: string } };
    expect(index.bootstrapFailure?.code).toBe("INDEX_BOOTSTRAP_FAILED");
  });

  it("does not advance staged coverage when the pipeline has not completed with a consistent report index", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-runtime-gate-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async () => {
        throw new Error("legacy chat client must not be called for staged-card-v1");
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async () => ({
        status: "completed",
        coverageOutcome: "no_update",
        reportIndexConsistent: false
      })
    });

    const result = await service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: {
        ...createWindowRunJob({ templateIds: ["template-1"] }),
        flowVersion: "staged-card-v1"
      }
    });

    expect(result.ok).toBe(false);
    await expect(
      fs.readFile(path.join(projectRoot, "metadata", "coverage", "coverage-index.json"), "utf8")
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps staged writes for the same book and report file serial while template batches run in parallel", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-runtime-lock-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-test"
    });
    const firstLockEntered = createDeferred();
    const releaseWrites = createDeferred();
    let runnerStarted = 0;
    let activeWriteCount = 0;
    let maxActiveWriteCount = 0;
    const service = createWindowRunService({
      clock: { now: () => "2026-08-08T00:00:00.000Z" },
      credentialStore,
      fetch: vi.fn(async () => {
        throw new Error("legacy chat client must not be called for staged-card-v1");
      }),
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append: vi.fn(async () => {}), setSecrets: vi.fn() } as any,
      runStagedCardPipeline: async (input) => {
        runnerStarted += 1;
        await input.withReportLock!(async () => {
          activeWriteCount += 1;
          maxActiveWriteCount = Math.max(maxActiveWriteCount, activeWriteCount);
          firstLockEntered.resolve();
          await releaseWrites.promise;
          activeWriteCount -= 1;
        });
        return {
          status: "completed",
          coverageOutcome: "no_update",
          reportIndexConsistent: true
        };
      }
    });

    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [
          createTemplate({ id: "template-1", name: "人物", fileName: "同一报告.md" }),
          createTemplate({ id: "template-2", name: "关系", fileName: "同一报告.md" })
        ]
      }),
      job: {
        ...createWindowRunJob({
          templateBatchSize: 1,
          templateIds: ["template-1", "template-2"]
        }),
        flowVersion: "staged-card-v1"
      }
    });

    await firstLockEntered.promise;
    await vi.waitFor(() => expect(runnerStarted).toBe(2));
    expect(maxActiveWriteCount).toBe(1);
    releaseWrites.resolve();
    await expect(runPromise).resolves.toMatchObject({ ok: true });
    expect(maxActiveWriteCount).toBe(1);
  });
});

describe("window run Runtime facade controls", () => {
  it("pauses at a completed batch window boundary and resumes without starting a new window while paused", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-pause-boundary-"));
    scratchDirs.push(projectRoot);
    await fs.mkdir(path.join(projectRoot, "runs", "job-1", "windows"), { recursive: true });
    await fs.writeFile(path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt"), "第一章\n\n韩立出场。", "utf8");
    await fs.writeFile(path.join(projectRoot, "runs", "job-1", "windows", "window-0002.txt"), "第二章\n\n韩立继续前进。", "utf8");
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const firstWindowCanFinish = createDeferred<void>();
    const startedPrompts: string[] = [];
    let matchRequestCount = 0;
    const runtimeStates: JobRuntimeState[] = [];
    let monotonicMs = 0;
    let runtime!: JobRuntime;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const messages = messagesOf(body);
      const system = String(messages.find((message) => message.role === "system")?.content ?? "");
      const userPrompt = messages.find((message) => message.role === "user")?.content as string | undefined;
      const hasToolMessage = messages.some((message) => message.role === "tool");
      if (!hasToolMessage && typeof userPrompt === "string" && userPrompt.includes('"rawNovelText"')) {
        const windowLabel = userPrompt.includes('"windowId": "window-2"') ? "window-2" : "window-1";
        startedPrompts.push(windowLabel);
        if (windowLabel === "window-1") {
          await firstWindowCanFinish.promise;
        } else {
          monotonicMs += 120000;
        }
        const content = windowLabel === "window-1"
          ? JSON.stringify({
              cards: [{
                cardName: "韩立",
                summary: "韩立继续前进。",
                cardMarkdown: "### 韩立\n\n- 行动：继续前进。",
                evidence: [{ chapterTitle: "第一章", excerpt: "韩立出场。" }]
              }]
            })
          : "NO_UPDATE";
        return new Response(JSON.stringify(createChatCompletionResponse({ content })), {
          headers: { "Content-Type": "application/json" },
          status: 200
        });
      }
      if (system.includes("判断当前一张中间候选卡片")) {
        matchRequestCount += 1;
        return new Response(
          JSON.stringify(createChatCompletionResponse({
            toolCalls: [createToolCall("pause-match-1", "submit_match_result", {
              result: "new",
              matchedCardIds: [],
              createCandidateCard: true,
              reason: "新角色"
            })]
          })),
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }
      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      monotonicNow: () => monotonicMs,
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeCreated: ({ runtime: createdRuntime }) => {
        runtime = createdRuntime;
      },
      onRuntimeState: async (state) => {
        runtimeStates.push(state);
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {}
    });
    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })],
        windowCount: 2
      }),
      job: createWindowRunJob({ templateIds: ["template-1"] })
    });

    await vi.waitFor(() => expect(startedPrompts).toEqual(["window-1"]));
    await expect(runtime.pauseJob("job-1")).resolves.toEqual({ ok: true });
    monotonicMs = 90000;
    firstWindowCanFinish.resolve();
    await vi.waitFor(() => expect(runtime.getJobState("job-1")?.status).toBe("paused"));
    expect(startedPrompts).toEqual(["window-1"]);
    expect(matchRequestCount).toBe(1);

    monotonicMs = 1000000;
    await expect(runtime.resumeJob("job-1")).resolves.toEqual({ ok: true });
    await expect(runPromise).resolves.toMatchObject({ ok: true });
    expect(startedPrompts).toEqual(["window-1", "window-2"]);
    expect(runtimeStates.at(-1)).toMatchObject({
      executedWindowCount: 2,
      executedWindowElapsedMs: 210000
    });
  }, 20000);

  it("defers delete terminal state until all parallel batch windows drain", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-delete-drain-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const templates = [
      createTemplate({ id: "template-1", name: "报告一", fileName: "报告一.md" }),
      createTemplate({ id: "template-2", name: "报告二", fileName: "报告二.md" })
    ];
    const firstBatchStarted = createDeferred<void>();
    const firstBatchCanFinish = createDeferred<void>();
    const deleteRequestFinished = createDeferred<void>();
    const runtimeStatuses: string[] = [];
    const settledStatuses: string[] = [];
    let runtime!: JobRuntime;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const messages = messagesOf(body);
      const userPrompt = messages.find((message) => message.role === "user")?.content as string | undefined;
      const hasToolMessage = messages.some((message) => message.role === "tool");
      if (!hasToolMessage && typeof userPrompt === "string" && userPrompt.includes('"rawNovelText"')) {
        if (userPrompt.includes("报告一.md")) {
          firstBatchStarted.resolve();
          await firstBatchCanFinish.promise;
        } else if (userPrompt.includes("报告二.md")) {
          await firstBatchStarted.promise;
          await expect(runtime.deleteJob("job-1")).resolves.toEqual({ ok: true });
          deleteRequestFinished.resolve();
        }
      }

      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeCreated: ({ runtime: createdRuntime }) => {
        runtime = createdRuntime;
      },
      onRuntimeSettled: ({ jobId, runtime: settledRuntime }) => {
        settledStatuses.push(settledRuntime.getJobState(jobId)?.status ?? "missing");
      },
      onRuntimeState: async (state) => {
        runtimeStatuses.push(state.status);
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {}
    });
    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates }),
      job: createWindowRunJob({ templateBatchSize: 1, templateIds: templates.map((template) => template.id) })
    });

    let assertionError: unknown;
    await deleteRequestFinished.promise;
    try {
      expect(runtimeStatuses).not.toContain("deleted");
      expect(settledStatuses).toEqual([]);
    } catch (error) {
      assertionError = error;
    }
    firstBatchCanFinish.resolve();
    const result = await runPromise;
    if (assertionError) {
      throw assertionError;
    }

    expect(result).toMatchObject({ ok: true, state: { status: "deleted" } });
    expect(runtimeStatuses.filter((status) => status === "deleted")).toHaveLength(1);
    expect(settledStatuses).toEqual(["deleted"]);
  }, 20000);

  it.each([
    {
      action: "cancelJob" as const,
      requestedEvent: "job.cancel.requested",
      terminalEvent: "job.cancelled",
      terminalStatus: "cancelled"
    },
    {
      action: "deleteJob" as const,
      requestedEvent: undefined,
      terminalEvent: "job.deleted",
      terminalStatus: "deleted"
    }
  ])("does not let $action during batch retry sleep be swallowed by retry", async (caseInput) => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), `novel-extractor-window-${caseInput.action}-retry-`));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    let runtime!: JobRuntime;
    const eventTypes: string[] = [];
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "temporary provider failure" } }), {
        headers: { "Content-Type": "application/json" },
        status: 500
      })
    );
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeCreated: ({ runtime: createdRuntime }) => {
        runtime = createdRuntime;
        runtime.events.subscribe((event) => {
          eventTypes.push(event.type);
        });
      },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      templateBatchFailureRetryIntervalMs: 60_000
    });

    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: createWindowRunJob({ templateIds: ["template-1"] })
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    await expect(runtime[caseInput.action]("job-1")).resolves.toEqual({ ok: true });
    const result = await runPromise;

    expect(result).toMatchObject({
      ok: true,
      state: { status: caseInput.terminalStatus }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(eventTypes).toContain("job.started");
    if (caseInput.requestedEvent) {
      expect(eventTypes).toContain(caseInput.requestedEvent);
    }
    expect(eventTypes).toContain(caseInput.terminalEvent);
  }, 20000);

  it("lets delete override an earlier cancel signal before terminal settlement", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-cancel-delete-priority-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    let runtime!: JobRuntime;
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "temporary provider failure" } }), {
        headers: { "Content-Type": "application/json" },
        status: 500
      })
    );
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeCreated: ({ runtime: createdRuntime }) => {
        runtime = createdRuntime;
      },
      onRuntimeState: async () => {},
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      templateBatchFailureRetryIntervalMs: 60_000
    });
    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: createWindowRunJob({ templateIds: ["template-1"] })
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    const cancelPromise = runtime.cancelJob("job-1");
    const deletePromise = runtime.deleteJob("job-1");
    await expect(cancelPromise).resolves.toEqual({ ok: true });
    await expect(deletePromise).resolves.toEqual({ ok: true });

    await expect(runPromise).resolves.toMatchObject({
      ok: true,
      state: { status: "deleted" }
    });
  }, 20000);

  it("waits for delete during batch retry sleep to settle before resolving deleteJob", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-delete-retry-settle-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    let runtime!: JobRuntime;
    let deleteResolved = false;
    const runtimeStatuses: string[] = [];
    const allowDeletedStateSave = createDeferred<void>();
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "temporary provider failure" } }), {
        headers: { "Content-Type": "application/json" },
        status: 500
      })
    );
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeCreated: ({ runtime: createdRuntime }) => {
        runtime = createdRuntime;
      },
      onRuntimeState: async (state) => {
        runtimeStatuses.push(state.status);
        if (state.status === "deleted") {
          await allowDeletedStateSave.promise;
        }
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      templateBatchFailureRetryIntervalMs: 60_000
    });

    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({
        projectRoot,
        templates: [createTemplate({ id: "template-1", name: "人物", fileName: "人物.md" })]
      }),
      job: createWindowRunJob({ templateIds: ["template-1"] })
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    const deletePromise = runtime.deleteJob("job-1").then((result) => {
      deleteResolved = true;
      return result;
    });
    await vi.waitFor(() => expect(runtimeStatuses).toContain("deleted"));
    expect(deleteResolved).toBe(false);

    allowDeletedStateSave.resolve();
    await expect(deletePromise).resolves.toEqual({ ok: true });
    await expect(runPromise).resolves.toMatchObject({
      ok: true,
      state: { status: "deleted" }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  }, 20000);

  it("wakes batch retry sleep when another batch fails with fatal_config", async () => {
    vi.useFakeTimers();
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-fatal-config-wake-"));
    scratchDirs.push(projectRoot);
    await writeSingleWindowText(projectRoot);
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const templates = [
      createTemplate({ id: "template-1", name: "报告一", fileName: "报告一.md" }),
      createTemplate({ id: "template-2", name: "报告二", fileName: "报告二.md" })
    ];
    const releaseFatalBatch = createDeferred<void>();
    const retryLogAppendEntered = createDeferred<void>();
    const retryLogAppendCanFinish = createDeferred<void>();
    const runtimeStatuses: string[] = [];
    const settledStatuses: string[] = [];
    const runResults: unknown[] = [];
    let firstBatchRetryLogCalls = 0;
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "temporary provider failure" } }), {
        headers: { "Content-Type": "application/json" },
        status: 500
      })
    );
    const append = vi.fn(async (tags: readonly string[], value: unknown) => {
      const record = value as { [key: string]: unknown };
      if (
        tags[0] === "大模型请求" &&
        tags[1] === "上下文清单" &&
        record.模板ID === "template-2"
      ) {
        await releaseFatalBatch.promise;
        throw new Error("task log failed");
      }
      if (tags[0] === "错误" && tags[1] === "批次重试" && record.批次ID === "batch-0001") {
        firstBatchRetryLogCalls += 1;
        if (firstBatchRetryLogCalls === 1) {
          retryLogAppendEntered.resolve();
          await retryLogAppendCanFinish.promise;
        }
      }
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeSettled: ({ jobId, runtime: settledRuntime }) => {
        settledStatuses.push(settledRuntime.getJobState(jobId)?.status ?? "missing");
      },
      onRuntimeState: async (state) => {
        runtimeStatuses.push(state.status);
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      taskLogger: { append, setSecrets: vi.fn() } as any,
      templateBatchFailureRetryIntervalMs: 60_000
    });

    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates }),
      job: createWindowRunJob({ templateBatchSize: 1, templateIds: templates.map((template) => template.id) })
    });
    runPromise.then((result) => {
      runResults.push(result);
    });

    let assertionError: unknown;
    try {
      await retryLogAppendEntered.promise;
      retryLogAppendCanFinish.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(settledStatuses).toEqual([]);

      releaseFatalBatch.resolve();
      await vi.waitFor(() => expect(runResults).toHaveLength(1), { timeout: 1000 });

      expect(runResults[0]).toMatchObject({
        ok: false,
        error: {
          code: "job_failed",
          message: expect.stringContaining("task log failed")
        }
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(runtimeStatuses).toContain("failed");
      expect(settledStatuses).toEqual(["failed"]);
    } catch (error) {
      assertionError = error;
    } finally {
      releaseFatalBatch.resolve();
      retryLogAppendCanFinish.resolve();
      await vi.advanceTimersByTimeAsync(60_000);
      await runPromise.catch(() => undefined);
      vi.useRealTimers();
    }

    if (assertionError) {
      throw assertionError;
    }
  }, 20000);

  it("wakes a paused batch gate when runtime progress persistence fails in another batch", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-progress-pause-wake-"));
    scratchDirs.push(projectRoot);
    await fs.mkdir(path.join(projectRoot, "runs", "job-1", "windows"), { recursive: true });
    await fs.writeFile(path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt"), "第一章\n\n主角整理旧资料。", "utf8");
    await fs.writeFile(path.join(projectRoot, "runs", "job-1", "windows", "window-0002.txt"), "第二章\n\n主角继续整理资料。", "utf8");
    const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
    const apiKeyRef = credentialStore.saveApiKey({
      providerConfigId: "provider-1",
      apiKey: "sk-window-loop"
    });
    const templates = [
      createTemplate({ id: "template-1", name: "报告一", fileName: "报告一.md" }),
      createTemplate({ id: "template-2", name: "报告二", fileName: "报告二.md" })
    ];
    const firstBatchWindowOneStarted = createDeferred<void>();
    const secondBatchWindowOneStarted = createDeferred<void>();
    const releaseFirstBatchWindowOne = createDeferred<void>();
    const releaseSecondBatchWindowOne = createDeferred<void>();
    const firstBatchProgressSaved = createDeferred<void>();
    const pausedStateSaved = createDeferred<void>();
    const progressStateSaveFailed = createDeferred<void>();
    const runResults: unknown[] = [];
    const runtimeStatuses: string[] = [];
    let runtime: JobRuntime | undefined;
    let progressStateFailureThrown = false;
    const requestKeys: string[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const userPrompt = messagesOf(body).find((message) => message.role === "user")?.content as string | undefined;
      const batchKey = typeof userPrompt === "string" && userPrompt.includes("报告二.md") ? "batch-0002" : "batch-0001";
      const windowKey = typeof userPrompt === "string" && userPrompt.includes('"windowId": "window-2"') ? "window-2" : "window-1";
      requestKeys.push(`${batchKey}:${windowKey}`);
      if (batchKey === "batch-0001" && windowKey === "window-1") {
        firstBatchWindowOneStarted.resolve();
        await releaseFirstBatchWindowOne.promise;
      } else if (batchKey === "batch-0002" && windowKey === "window-1") {
        secondBatchWindowOneStarted.resolve();
        await releaseSecondBatchWindowOne.promise;
      }
      return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    });
    const service = createWindowRunService({
      clock: { now: () => "2026-07-01T00:00:00.000Z" },
      credentialStore,
      fetch,
      findExistingReport: () => undefined,
      idGenerator: { createId: (prefix: string) => `${prefix}-1` },
      onRuntimeCreated: ({ runtime: createdRuntime }) => {
        runtime = createdRuntime;
      },
      onRuntimeState: async (state) => {
        runtimeStatuses.push(state.status);
        if (state.status === "pause_requested" && state.completedWindowCount === 1) {
          firstBatchProgressSaved.resolve();
        }
        if (state.status === "paused") {
          pausedStateSaved.resolve();
        }
        if (!progressStateFailureThrown && state.completedWindowCount > 1) {
          await pausedStateSaved.promise;
          progressStateFailureThrown = true;
          progressStateSaveFailed.resolve();
          throw new Error("progress save failed");
        }
      },
      providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
      registerReport: () => {},
      templateBatchFailureRetryIntervalMs: 60_000
    });

    const runPromise = service.runJobWindows({
      artifacts: createWindowArtifacts({ projectRoot, templates, windowCount: 2 }),
      job: createWindowRunJob({ templateBatchSize: 1, templateIds: templates.map((template) => template.id) })
    });
    runPromise.then((result) => {
      runResults.push(result);
    });

    let assertionError: unknown;
    try {
      await firstBatchWindowOneStarted.promise;
      await secondBatchWindowOneStarted.promise;
      await expect(runtime?.pauseJob("job-1")).resolves.toEqual({ ok: true });
      releaseFirstBatchWindowOne.resolve();
      await firstBatchProgressSaved.promise;
      releaseSecondBatchWindowOne.resolve();
      await progressStateSaveFailed.promise;
      await vi.waitFor(() => expect(runResults).toHaveLength(1), { timeout: 100 });

      expect(runResults[0]).toMatchObject({
        ok: false,
        error: {
          code: "job_failed",
          message: expect.stringContaining("progress save failed")
        }
      });
      expect(requestKeys).toHaveLength(2);
      expect(requestKeys).toEqual(expect.arrayContaining(["batch-0001:window-1", "batch-0002:window-1"]));
      expect(requestKeys).not.toContain("batch-0001:window-2");
      expect(requestKeys).not.toContain("batch-0002:window-2");
      expect(runtimeStatuses).toContain("failed");
    } catch (error) {
      assertionError = error;
    } finally {
      releaseFirstBatchWindowOne.resolve();
      releaseSecondBatchWindowOne.resolve();
      if (runResults.length === 0) {
        await runtime?.cancelJob("job-1");
      }
      await runPromise.catch(() => undefined);
    }

    if (assertionError) {
      throw assertionError;
    }
  }, 20000);
});

function messagesOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return body.messages as Array<Record<string, unknown>>;
}

function requireToolResult(body: Record<string, unknown>, name: string, toolCallId: string): string {
  const message = messagesOf(body).find(
    (item) => item.role === "tool" && item.name === name && item.tool_call_id === toolCallId
  );
  if (message === undefined || typeof message.content !== "string") {
    throw new Error(`missing ${name} tool result for ${toolCallId}`);
  }
  return message.content;
}

function extractBackgroundJobId(content: string): string {
  const match = /Started background job "([^"]+)"/u.exec(content);
  if (match === null) {
    throw new Error(`missing background job id in bash result: ${content}`);
  }
  return match[1];
}

function createProviderConfig(
  apiKeyRef: ApiKeyRef,
  input: {
    baseUrl?: string;
    contextWindow?: number;
    displayName?: string;
    id?: string;
    modelId?: string;
  } = {}
): ProviderConfig {
  const id = input.id ?? "provider-1";
  const modelId = input.modelId ?? "mock-model";
  return {
    id,
    presetId: "custom-openai-compatible" as const,
    displayName: input.displayName ?? "Mock Provider",
    kind: "openai-compatible" as const,
    baseUrl: input.baseUrl ?? "https://mock.local/v1",
    apiKeyRef,
    models: [
      {
        id: modelId,
        displayName: modelId,
        enabled: true,
        isDefault: true,
        ...(input.contextWindow === undefined ? {} : { contextWindow: input.contextWindow })
      }
    ],
    enabled: true
  };
}

function createProviderStore(providerConfig: ProviderConfig | ProviderConfig[]) {
  const providerConfigs = Array.isArray(providerConfig) ? providerConfig : [providerConfig];
  return {
    async listProviderConfigs() {
      return providerConfigs;
    },
    async saveProviderConfig(config: ProviderConfig) {
      return config;
    }
  };
}

function createTemplate(input: { body?: string; fileName: string; id: string; name: string }) {
  return {
    id: input.id,
    scope: "project" as const,
    projectId: "project-1",
    name: input.name,
    fileName: input.fileName,
    body: input.body ?? `记录${input.name}变化。`,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z"
  };
}

function createWindowArtifacts(input: {
  projectRoot: string;
  templates: Array<ReturnType<typeof createTemplate>>;
  windowCount?: number;
}) {
  const windowCount = input.windowCount ?? 1;
  const windows = Array.from({ length: windowCount }, (_, index) => {
    const chapterTitle = index === 0 ? "第一章" : `第${index + 1}章`;
    const chapterText = index === 0 ? "第一章\n\n主角整理旧资料。" : `${chapterTitle}\n\n主角整理旧资料 ${index + 1}。`;
    return {
      windowId: `window-${index + 1}`,
      index,
      fileName: `window-${String(index + 1).padStart(4, "0")}.txt`,
      textPath: `runs/job-1/windows/window-${String(index + 1).padStart(4, "0")}.txt`,
      windowHash: sha256(chapterText),
      contextChapterRange: `${index + 1}`,
      submittedChapterRange: `${index + 1}`,
      contextChapterTitles: [chapterTitle],
      submittedChapterTitles: [chapterTitle],
      characterCount: chapterText.length
    };
  });

  return {
    book: {
      id: "book-1",
      projectId: "project-1",
      displayName: "测试小说",
      sourceAssetId: "source-1",
      sourceTextPath: "assets/books/book-1/source/original.txt",
      chapterCount: 1,
      createdAt: "2026-07-01T00:00:00.000Z"
    },
    project: {
      id: "project-1",
      displayName: "测试项目",
      slug: "test-project",
      rootPath: input.projectRoot,
      createdAt: "2026-07-01T00:00:00.000Z"
    },
    runtimeWindowManifest: {
      jobId: "job-1",
      bookId: "book-1",
      sourceTextPath: "assets/books/book-1/source/original.txt",
      sourceTextHash: sha256("source"),
      splitConfigHash: sha256("split"),
      splitterVersion: "test",
      generatedAt: "2026-07-01T00:00:00.000Z",
      totalDetectedChapterCount: windowCount,
      windows
    },
    rulesSnapshotPath: "runs/job-1/rules.json",
    templates: input.templates
  };
}

function createWindowRunJob(input: {
  modelId?: string;
  modelSelectionMode?: "explicit" | "auto";
  providerConfigId?: string;
  skipAlreadyExtracted?: boolean;
  templateBatchSize?: number;
  templateIds: string[];
}) {
  return {
    id: "job-1",
    bookId: "book-1",
    input: {
      modelId: input.modelId ?? "mock-model",
      providerConfigId: input.providerConfigId ?? "provider-1",
      ...(input.modelSelectionMode ? { modelSelectionMode: input.modelSelectionMode } : {}),
      skipAlreadyExtracted: input.skipAlreadyExtracted ?? false,
      templateBatchSize: input.templateBatchSize ?? 1,
      templateIds: input.templateIds
    }
  };
}

async function writeSingleWindowText(projectRoot: string): Promise<void> {
  const windowTextPath = path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt");
  await fs.mkdir(path.dirname(windowTextPath), { recursive: true });
  await fs.writeFile(windowTextPath, "第一章\n\n主角整理旧资料。", "utf8");
}

async function runWindowWithMockToolCall(input: {
  existingReports?: Record<string, string>;
  inspectedReportFileNames?: readonly string[];
  templateBatchSize?: number;
  templates?: Array<ReturnType<typeof createTemplate>>;
  expectToolResult?: {
    toolName: string;
    toolCallId: string;
    assertContent(content: string): void;
  };
  toolCall?: Record<string, unknown>;
  toolCalls?: Array<Record<string, unknown>>;
}): Promise<{
  jobSucceeded: boolean;
  logText: string;
  reportContents: Record<string, string>;
  requestBodies: Record<string, unknown>[];
}> {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-window-schema-validation-"));
  scratchDirs.push(projectRoot);
  const reportsRoot = path.join(projectRoot, "assets", "books", "book-1", "reports");
  const windowTextPath = path.join(projectRoot, "runs", "job-1", "windows", "window-0001.txt");
  const append = vi.fn(async () => {});
  const requestBodies: Record<string, unknown>[] = [];
  const credentialStore = createMemoryCredentialStore({ idFactory: () => "api-key-1" });
  const apiKeyRef = credentialStore.saveApiKey({
    providerConfigId: "provider-1",
    apiKey: "sk-window-loop"
  });
  const templates =
    input.templates ?? [createTemplate({ id: "npc", name: "NPC", fileName: "[报告]NPC性格与代表事件.md" })];
  const artifacts = createWindowArtifacts({ projectRoot, templates, windowCount: 1 });

  await fs.mkdir(path.dirname(windowTextPath), { recursive: true });
  await fs.mkdir(reportsRoot, { recursive: true });
  await fs.writeFile(windowTextPath, "第一章 韩立谨慎行事。", "utf8");
  await Promise.all(
    Object.entries(input.existingReports ?? {}).map(async ([fileName, content]) => {
      await fs.writeFile(path.join(reportsRoot, fileName), content, "utf8");
    })
  );

  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requestBodies.push(body);

    if (requestBodies.length === 1) {
      const toolCalls = input.toolCalls ?? (input.toolCall !== undefined ? [input.toolCall] : []);
      return new Response(JSON.stringify(createChatCompletionResponse({ toolCalls })), {
        headers: { "Content-Type": "application/json" },
        status: 200
      });
    }

    const expectedToolResult = input.expectToolResult ?? {
      toolName: "upsert_report_section",
      toolCallId: "call-bad-updates",
      assertContent: (toolResult: string) => {
        expect(toolResult).toContain("tool_schema_invalid_arguments");
        expect(toolResult).toContain("$.updates 必须是数组");
        expect(toolResult).not.toContain("updates must be a non-empty array");
      }
    };
    expectedToolResult.assertContent(
      requireToolResult(body, expectedToolResult.toolName, expectedToolResult.toolCallId)
    );
    return new Response(JSON.stringify(createChatCompletionResponse({ content: "NO_UPDATE" })), {
      headers: { "Content-Type": "application/json" },
      status: 200
    });
  });

  const service = createWindowRunService({
    clock: { now: () => "2026-07-01T00:00:00.000Z" },
    credentialStore,
    fetch,
    findExistingReport: () => undefined,
    idGenerator: { createId: (prefix: string) => `${prefix}-1` },
    onRuntimeState: async () => {},
    providerStore: createProviderStore(createProviderConfig(apiKeyRef)),
    registerReport: async () => {},
    taskLogger: { append, setSecrets: vi.fn(), absolutePath: "", relativePath: "", simpleAbsolutePath: "", simpleRelativePath: "" } as any
  });

  const jobResult = await service.runJobWindows({
    artifacts,
    job: createWindowRunJob({
      templateBatchSize: input.templateBatchSize,
      templateIds: templates.map((template) => template.id)
    })
  });

  const reportContents = Object.fromEntries(
    await Promise.all(
      Array.from(
        new Set([
          "[报告]NPC性格与代表事件.md",
          ...templates.map((template) => template.fileName),
          ...Object.keys(input.existingReports ?? {}),
          ...(input.inspectedReportFileNames ?? [])
        ])
      ).map(
        async (fileName) => [
          fileName,
          await fs.readFile(path.join(reportsRoot, fileName), "utf8").catch(() => undefined)
        ]
      )
    )
  );

  return {
    jobSucceeded: jobResult.ok,
    logText: JSON.stringify(append.mock.calls),
    reportContents,
    requestBodies
  };
}

async function writeCoverageIndexForArtifacts(input: {
  artifacts: ReturnType<typeof createWindowArtifacts>;
  coveredWindowIds?: readonly string[];
  projectRoot: string;
  semanticHashForTemplate(templateId: string): string;
}): Promise<void> {
  const coveredWindowIds = new Set(
    input.coveredWindowIds ?? input.artifacts.runtimeWindowManifest.windows.map((window) => window.windowId)
  );
  const records = input.artifacts.runtimeWindowManifest.windows
    .filter((window) => coveredWindowIds.has(window.windowId))
    .flatMap((window) =>
      input.artifacts.templates.map((template) => ({
        bookId: input.artifacts.book.id,
        templateId: template.id,
        outputFileName: template.fileName,
        templateHash: createTemplatePromptHashForTest(template),
        windowHash: window.windowHash,
        rulesSemanticHash: input.semanticHashForTemplate(template.id),
        submittedChapterRange: window.submittedChapterRange,
        status: "written" as const,
        updatedAt: "2026-07-01T00:00:00.000Z"
      }))
    );
  const indexPath = path.join(input.projectRoot, "metadata", "coverage", "coverage-index.json");
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  await fs.writeFile(indexPath, `${JSON.stringify({ version: 1, records }, null, 2)}\n`, "utf8");
}

function createTemplatePromptHashForTest(template: ReturnType<typeof createTemplate>): string {
  return sha256(
    JSON.stringify({
      outputFileName: template.fileName,
      templateBody: template.body,
      templateId: template.id,
      templateName: template.name
    })
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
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

function createRawToolCall(id: string, name: string, rawArguments: string): Record<string, unknown> {
  return {
    id,
    type: "function",
    function: {
      name,
      arguments: rawArguments
    }
  };
}

function createChatCompletionResponse(input: {
  content?: string;
  toolCalls?: Array<Record<string, unknown>>;
} = {}): Record<string, unknown> {
  const message: Record<string, unknown> = {
    content: input.content === "NO_UPDATE" ? JSON.stringify({ cards: [] }) : input.content ?? ""
  };

  if (input.toolCalls?.length) {
    message.tool_calls = input.toolCalls;
  }

  return {
    choices: [{ message }],
    usage: {
      prompt_tokens: 11,
      completion_tokens: 7,
      total_tokens: 18
    }
  };
}

function createSensitiveInputResponse(status: 400 | 422 = 400): Response {
  return new Response(
    JSON.stringify(
      status === 422
        ? {
            type: "error",
            error: {
              type: "unprocessable_entity_error",
              message: "input new_sensitive (1026)",
              http_code: "422"
            }
          }
        : {
            error: {
              code: "image_content_policy_violation",
              message: "input new_sensitive (1026)"
            }
          }
    ),
    { headers: { "Content-Type": "application/json" }, status }
  );
}

function createContextLimitResponse(): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: "context_length_exceeded",
        message: "This model's maximum context length is 128000 tokens"
      }
    }),
    { headers: { "Content-Type": "application/json" }, status: 400 }
  );
}
