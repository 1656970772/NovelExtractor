import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChatCompletionMessage } from "@novel-extractor/llm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearDetailedTaskLogs,
  createTaskTextLogger,
  replaceWindowTextReferencesForTaskLog,
  serializeStagedModelRequestForTaskLog,
  serializeModelRequestForTaskLog,
  serializeErrorForTaskLog
} from "./taskTextLogger";

function createSequenceClock(values: string[]) {
  let index = 0;
  return {
    now() {
      const value = values[Math.min(index, values.length - 1)];
      index += 1;
      return value;
    }
  };
}

describe("task text logger", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "novel-extractor-task-log-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { force: true, recursive: true });
  });

  it("logs staged requests as a compact context manifest unless detailed logging is enabled", () => {
    const manifest = {
      stage: "merge" as const,
      promptContractVersion: "staged-prompt-v2" as const,
      promptKind: "merge_field_batch" as const,
      systemPromptHash: "system-prompt-hash",
      payloadProtocolVersion: "staged-prompt-v2" as const,
      templateContentHash: "template-content-hash",
      templateChars: 28,
      templatePlacement: "system_full_text" as const,
      candidateId: "candidate-0001",
      mergeMode: "field_batch" as const,
      batchId: "batch-0002",
      includedArtifacts: [
        { name: "candidate", hash: "candidate-hash", charCount: 1200 },
        { name: "fieldBatch:batch-0002", hash: "field-hash", charCount: 16000 }
      ],
      containsRawNovelText: false,
      enabledTools: ["apply_whole_card_changes", "skip_report_card_changes"],
      inputChars: 18000,
      estimatedOutputChars: 16000,
      interactionChars: 36000,
      budgetChars: 20000,
    };
    const messages: ChatCompletionMessage[] = [{ role: "user", content: "VERY-LARGE-FIELD-BODY" }];
    const providerBody = { messages: [{ content: "VERY-LARGE-FIELD-BODY" }] };

    const compact = serializeStagedModelRequestForTaskLog({ manifest, messages, providerBody });
    expect(compact).toEqual({ contextManifest: manifest });
    expect(JSON.stringify(compact)).not.toContain("VERY-LARGE-FIELD-BODY");

    const detailed = serializeStagedModelRequestForTaskLog({
      manifest,
      messages,
      providerBody,
      includeDetailedBody: true
    });
    expect(JSON.stringify(detailed)).toContain("VERY-LARGE-FIELD-BODY");
    expect(detailed.contextManifest).toEqual(manifest);
  });

  it("keeps staged audit fields in compact logs without copying the complete System or template", async () => {
    const templateText = "TEMPLATE-FULL-TEXT-不得出现在简化日志";
    const manifest = {
      stage: "extract" as const,
      promptContractVersion: "staged-prompt-v2" as const,
      promptKind: "extract" as const,
      systemPromptHash: "system-hash",
      payloadProtocolVersion: "staged-prompt-v2" as const,
      templateContentHash: "template-hash",
      templateChars: Array.from(templateText).length,
      templatePlacement: "system_full_text" as const,
      includedArtifacts: [],
      containsRawNovelText: true,
      enabledTools: [],
      inputChars: 200,
      estimatedOutputChars: 80,
      interactionChars: 280
    };
    const messages: ChatCompletionMessage[] = [
      { role: "system", content: `独立 System\n${templateText}` },
      { role: "user", content: "用户数据" }
    ];
    const providerBody = {
      messages,
      tools: [{ description: `工具 Schema 不应出现在简化日志 ${templateText}` }]
    };

    const compact = serializeStagedModelRequestForTaskLog({
      manifest,
      messages,
      providerBody
    });

    expect(compact.contextManifest).toEqual(manifest);
    expect(JSON.stringify(compact)).toContain("system-hash");
    expect(JSON.stringify(compact)).toContain("template-hash");
    expect(JSON.stringify(compact)).toContain("system_full_text");
    expect(JSON.stringify(compact)).not.toContain(templateText);
    expect(compact).not.toHaveProperty("messages");
    expect(compact).not.toHaveProperty("providerBody");

    const detailed = serializeStagedModelRequestForTaskLog({
      manifest,
      messages,
      providerBody,
      includeDetailedBody: true
    });

    expect(detailed.messages).toEqual(messages);
    expect(detailed.providerBody).toEqual(providerBody);
    expect(JSON.stringify(detailed)).toContain(templateText);
  });

  it("writes staged audit fields to the simple log without exposing template text", async () => {
    const templateText = "TEMPLATE-FULL-TEXT-SIMPLE-LOG";
    const logger = await createTaskTextLogger({
      clock: createSequenceClock(["2026-06-30T15:30:12.000Z"]),
      jobId: "job-audit",
      projectRoot: tempRoot,
      taskInfo: "任务 job-audit"
    });
    const manifest = {
      stage: "merge" as const,
      promptContractVersion: "staged-prompt-v2" as const,
      promptKind: "merge_whole_card" as const,
      systemPromptHash: "simple-system-hash",
      payloadProtocolVersion: "staged-prompt-v2" as const,
      templateContentHash: "simple-template-hash",
      templateChars: Array.from(templateText).length,
      templatePlacement: "system_full_text" as const,
      includedArtifacts: [],
      containsRawNovelText: false,
      enabledTools: ["apply_whole_card_changes"],
      inputChars: 40,
      estimatedOutputChars: 30,
      interactionChars: 70
    };

    await logger.append(
      ["大模型请求", "上下文清单"],
      serializeStagedModelRequestForTaskLog({
        manifest,
        messages: [{ role: "system", content: templateText }],
        providerBody: { messages: [{ role: "system", content: templateText }] }
      })
    );

    const fullLog = await fs.readFile(path.join(tempRoot, logger.relativePath), "utf8");
    const simpleLog = await fs.readFile(path.join(tempRoot, logger.simpleRelativePath), "utf8");

    expect(fullLog).toContain("promptContractVersion: staged-prompt-v2");
    expect(fullLog).toContain("templateContentHash: simple-template-hash");
    expect(fullLog).not.toContain(templateText);
    expect(simpleLog).toContain("Prompt合同版本=staged-prompt-v2");
    expect(simpleLog).toContain("Prompt流程=merge_whole_card");
    expect(simpleLog).toContain("System Hash=simple-system-hash");
    expect(simpleLog).toContain("模板正文 Hash=simple-template-hash");
    expect(simpleLog).toContain(`模板字符数=${Array.from(templateText).length}`);
    expect(simpleLog).toContain("模板放置=system_full_text");
    expect(simpleLog).not.toContain(templateText);
  });

  it("writes timestamped plain-text entries with readable tags and redacted secrets", async () => {
    const logger = await createTaskTextLogger({
      clock: createSequenceClock([
        "2026-06-30T15:30:12.000Z",
        "2026-06-30T15:30:13.000Z",
        "2026-06-30T15:30:14.000Z"
      ]),
      jobId: "job-1",
      projectRoot: tempRoot,
      secrets: ["sk-task-log-secret"],
      appVersion: "1.2.3-test",
      taskInfo: "任务 job-1，书籍 book-1，模型 mock-model，模板 1 个，窗口 1 个"
    });

    await logger.append(["工具调用", "grep"], {
      apiKey: "raw-field-secret",
      输入参数: {
        path: "丹药分析.md",
        pattern: "筑基丹"
      }
    });
    await logger.append(["大模型返回"], "模型返回 sk-task-log-secret 和完整正文");

    const content = await fs.readFile(path.join(tempRoot, logger.relativePath), "utf8");
    const simpleContent = await fs.readFile(path.join(tempRoot, logger.simpleRelativePath), "utf8");

    expect(logger.relativePath).toBe("runs/job-1/logs/20260630-153012.txt");
    expect(logger.simpleRelativePath).toBe("runs/job-1/logs/20260630-153012.simple.txt");
    expect(content).toContain("App Version: 1.2.3-test");
    expect(content).toContain("Build Commit:");
    expect(content).toContain("Build Time:");
    expect(content.split("\n").find((line) => line.includes("[任务信息]"))).toBe(
      "[2026-06-30 15:30:12][任务信息] 任务 job-1，书籍 book-1，模型 mock-model，模板 1 个，窗口 1 个"
    );
    expect(content).toContain("[2026-06-30 15:30:13][工具调用][grep]");
    expect(content).toContain("输入参数:");
    expect(content).toContain("path: 丹药分析.md");
    expect(content).toContain("pattern: 筑基丹");
    expect(content).toContain("apiKey: ***");
    expect(content).toContain("[2026-06-30 15:30:14][大模型返回] 模型返回 *** 和完整正文");
    expect(content).not.toContain("sk-task-log-secret");
    expect(content).not.toContain("raw-field-secret");
    expect(content.trim()).not.toMatch(/^\{.*\}$/su);
    expect(simpleContent).toContain("构建信息：已记录");
    expect(simpleContent).toContain("00:00:00 开始任务：book-1，1 个模板，模型 mock-model");
    expect(simpleContent).toContain("00:00:01 搜索文件：丹药分析.md");
    expect(simpleContent).toContain("00:00:02 模型返回");
    expect(simpleContent).not.toContain("输入参数");
    expect(simpleContent).not.toContain("筑基丹");
    expect(simpleContent).not.toContain("sk-task-log-secret");
    expect(simpleContent).not.toContain("raw-field-secret");
  });

  it("keeps GUI progress and bounded error diagnostics when detailed runtime logging is disabled", async () => {
    const logger = await createTaskTextLogger({
      clock: createSequenceClock([
        "2026-06-30T15:30:12.000Z",
        "2026-06-30T15:30:13.000Z",
        "2026-06-30T15:30:14.000Z"
      ]),
      detailedRuntimeLogsEnabled: false,
      jobId: "job-compact",
      projectRoot: tempRoot,
      secrets: ["sk-error-secret"],
      taskInfo: "任务 job-compact，书籍 book-compact，模型 mock-model，模板 1 个"
    });
    const cause = Object.assign(new Error("底层连接失败 sk-error-secret"), { code: "ECONNRESET" });
    cause.stack = "Error: 底层连接失败 sk-error-secret\n    at provider.ts:10:2";
    const error = Object.assign(new Error("请求失败", { cause }), { code: "MODEL_REQUEST_FAILED" });
    error.stack = "Error: 请求失败\n    at pipeline.ts:20:4";

    await logger.append(["大模型返回"], "这是不应写入详细日志的大段模型正文");
    await logger.append(["错误", "任务"], serializeErrorForTaskLog(error));

    const fullLog = await fs.readFile(logger.absolutePath, "utf8");
    const simpleLog = await fs.readFile(logger.simpleAbsolutePath, "utf8");
    expect(fullLog).not.toContain("大段模型正文");
    expect(fullLog).toContain("[诊断信息][构建]");
    expect(fullLog).toContain("[诊断信息][任务]");
    expect(fullLog).toContain("错误码: MODEL_REQUEST_FAILED");
    expect(fullLog).toContain("错误堆栈:");
    expect(fullLog).toContain("pipeline.ts:20:4");
    expect(fullLog).toContain("错误码: ECONNRESET");
    expect(fullLog).not.toContain("sk-error-secret");
    expect(simpleLog).toContain("模型返回");
    expect(simpleLog).toContain("任务失败：原因 请求失败");
    expect(simpleLog).not.toContain("pipeline.ts:20:4");
  });

  it("clears completed-task detail files recursively while preserving GUI logs", async () => {
    const completedLogRoot = path.join(tempRoot, "runs", "job-completed", "logs");
    const runningLogRoot = path.join(tempRoot, "runs", "job-running", "logs");
    await fs.mkdir(path.join(completedLogRoot, "batches", "batch-0001"), { recursive: true });
    await fs.mkdir(runningLogRoot, { recursive: true });
    const detailedPath = path.join(completedLogRoot, "run.txt");
    const simplePath = path.join(completedLogRoot, "run.simple.txt");
    const batchDetailedPath = path.join(completedLogRoot, "batches", "batch-0001", "batch.txt");
    const runningDetailedPath = path.join(runningLogRoot, "run.txt");
    await fs.writeFile(detailedPath, "detail", "utf8");
    await fs.writeFile(simplePath, "GUI progress", "utf8");
    await fs.writeFile(batchDetailedPath, "batch detail", "utf8");
    await fs.writeFile(runningDetailedPath, "running detail", "utf8");

    await expect(
      clearDetailedTaskLogs({ projectRoot: tempRoot, jobIds: ["job-completed"] })
    ).resolves.toEqual({
      clearedFileCount: 2,
      freedBytes: Buffer.byteLength("detail") + Buffer.byteLength("batch detail")
    });
    await expect(fs.readFile(detailedPath, "utf8")).resolves.toBe("");
    await expect(fs.readFile(batchDetailedPath, "utf8")).resolves.toBe("");
    await expect(fs.readFile(simplePath, "utf8")).resolves.toBe("GUI progress");
    await expect(fs.readFile(runningDetailedPath, "utf8")).resolves.toBe("running detail");
    await expect(
      clearDetailedTaskLogs({ projectRoot: tempRoot, jobIds: [".."] })
    ).rejects.toThrow("Invalid task log path");
    await expect(
      clearDetailedTaskLogs({ projectRoot: tempRoot, jobIds: ["nested/job"] })
    ).rejects.toThrow("Invalid task log path");
  });

  it("allocates a unique timestamp file when the same task starts twice in one second", async () => {
    const first = await createTaskTextLogger({
      clock: createSequenceClock(["2026-06-30T15:30:12.000Z"]),
      jobId: "job-1",
      projectRoot: tempRoot,
      taskInfo: "任务 job-1 第一次启动"
    });
    const second = await createTaskTextLogger({
      clock: createSequenceClock(["2026-06-30T15:30:12.000Z"]),
      jobId: "job-1",
      projectRoot: tempRoot,
      taskInfo: "任务 job-1 第二次启动"
    });

    expect(first.relativePath).toBe("runs/job-1/logs/20260630-153012.txt");
    expect(second.relativePath).toBe("runs/job-1/logs/20260630-153012-001.txt");
    expect(first.simpleRelativePath).toBe("runs/job-1/logs/20260630-153012.simple.txt");
    expect(second.simpleRelativePath).toBe("runs/job-1/logs/20260630-153012-001.simple.txt");
  });

  it("can allocate logs under custom batch directories", async () => {
    const logger = await createTaskTextLogger({
      clock: createSequenceClock(["2026-06-30T15:30:12.000Z"]),
      jobId: "job-1",
      projectRoot: tempRoot,
      taskInfo: "批次日志",
      logDirectorySegments: ["runs", "job-1", "logs", "batches", "batch-0001"],
      baseFileNamePrefix: "batch-0001"
    });

    expect(logger.relativePath).toBe(
      "runs/job-1/logs/batches/batch-0001/batch-0001-20260630-153012.txt"
    );
    expect(logger.simpleRelativePath).toBe(
      "runs/job-1/logs/batches/batch-0001/batch-0001-20260630-153012.simple.txt"
    );
  });

  it("logs model requests with provider-native tool schemas instead of flattened tool tables", async () => {
    const windowText = "这里是很长很长的窗口原文。\n第二行仍然属于窗口原文。";
    const messages: ChatCompletionMessage[] = [
      {
        role: "system",
        content: "系统指令保留"
      },
      {
        role: "user",
        content: `模板说明保留。\n\n${windowText}\n\n结尾指令保留。`
      },
      {
        role: "assistant",
        content: "准备读取窗口",
        toolCalls: [
          {
            id: "call-read-window",
            name: "read_file",
            arguments: {
              path: "runs/job-1/windows/window-0005.txt"
            }
          }
        ]
      },
      {
        role: "tool",
        toolCallId: "call-read-window",
        name: "read_file",
        content: "1→这里是很长很长的窗口原文。\n2→第二行仍然属于窗口原文。\n"
      }
    ];
    const providerRequestBody = {
      model: "gpt-test",
      messages: [{ role: "user", content: `## 当前窗口文本\n${windowText}` }],
      tools: [
        {
          type: "function",
          function: {
            name: "read_report_excerpt",
            description: "读取本批允许报告中的卡片字段块。",
            parameters: {
              type: "object",
              properties: {
                queries: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      fields: { type: "array", items: { type: "string" } }
                    }
                  }
                }
              }
            }
          }
        }
      ]
    };
    const originalMessages = JSON.parse(JSON.stringify(messages));
    const logger = await createTaskTextLogger({
      clock: createSequenceClock([
        "2026-06-30T15:30:12.000Z",
        "2026-06-30T15:30:13.000Z"
      ]),
      jobId: "job-1",
      projectRoot: tempRoot,
      taskInfo: "任务 job-1"
    });

    const loggedRequest = serializeModelRequestForTaskLog({
      value: {
        轮次: 1,
        messages,
        协议: "openai_chat",
        providerBody: providerRequestBody
      },
      windowFileName: "window-0005.txt",
      windowText
    });
    await logger.append(["大模型请求", "ProviderBody"], loggedRequest);

    const content = await fs.readFile(path.join(tempRoot, logger.relativePath), "utf8");
    expect(messages).toEqual(originalMessages);
    expect(loggedRequest.messages).not.toBe(messages);
    expect(content).toContain("[大模型请求][ProviderBody]");
    expect(content).toContain("messages:");
    expect(content).toContain("role: system");
    expect(content).toContain("role: user");
    expect(content).toContain("role: tool");
    expect(content).toContain("[窗口原文见 window-0005.txt]");
    expect(content).toContain("模板说明保留");
    expect(content).toContain("结尾指令保留");
    expect(content).not.toContain("1→这里是很长很长的窗口原文");
    expect(content).not.toContain("这里是很长很长的窗口原文");
    expect(content).toContain("providerBody:");
    expect(content).toContain("type: function");
    expect(content).toContain("function:");
    expect(content).toContain("name: read_report_excerpt");
    expect(content).toContain("description: 读取本批允许报告中的卡片字段块。");
    expect(content).toContain("queries:");
    expect(content).toContain("type: array");
    expect(content).toContain("parameters:");
    expect(content).not.toContain("name: read_report_excerpt\n    parameters:");
  });

  it("logs the current-window prompt section as a window file reference even when text matching would be brittle", async () => {
    const windowText = "第一章 山边小村\r\n这里是当前窗口原文，不能出现在日志里。";
    const messages: ChatCompletionMessage[] = [
      {
        role: "user",
        content: [
          "模板说明保留。",
          "",
          "## 当前窗口文本",
          windowText,
          "",
          "这行模拟后续对话内容。"
        ].join("\n")
      }
    ];
    const originalMessages = JSON.parse(JSON.stringify(messages));

    const loggedRequest = serializeModelRequestForTaskLog({
      value: {
        messages
      },
      windowFileName: "window-0001.txt",
      windowText
    });

    expect(messages).toEqual(originalMessages);
    expect(loggedRequest.messages).toEqual([
      {
        role: "user",
        content: [
          "模板说明保留。",
          "",
          "## 当前窗口文本",
          "[窗口原文见 window-0001.txt]",
          "",
          "这行模拟后续对话内容。"
        ].join("\n")
      }
    ]);
    expect(JSON.stringify(loggedRequest)).not.toContain("这里是当前窗口原文");
  });

  it("replaces paginated current-window read_file results with the window file reference", () => {
    const windowText = [
      "第一章",
      "",
      "这里是很长很长的窗口原文第一段。",
      "这里是很长很长的窗口原文第二段。",
      "这里是很长很长的窗口原文第三段。"
    ].join("\n");

    const output = replaceWindowTextReferencesForTaskLog({
      value: {
        返回内容:
          "1→第一章\n2→\n3→这里是很长很长的窗口原文第一段。\n\n[more lines below; pass offset=3 to continue]\n"
      },
      windowFileName: "window-0001.txt",
      windowText
    });

    expect(output).toEqual({ 返回内容: "[窗口原文见 window-0001.txt]" });
  });
});
