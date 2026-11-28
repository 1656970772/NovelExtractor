import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig } from "@novel-extractor/config";
import type { StagedCardFlowDefaults } from "@novel-extractor/config";
import { executeBuiltinFileTool } from "@novel-extractor/tools";
import {
  ensureStagedCardReportIndex,
  extractStagedCardArtifact,
  reviewStagedCardCandidateScopes,
  runStagedCardPipeline,
  StagedCardPipelineError,
  type StagedCardPipelineInput,
  type StagedCardPipelineModelRequest,
  type StagedCardPipelineModelResponse,
  type StagedCardReportIndexChangeEvent
} from "./stagedCardPipeline";
import {
  createInitialStagedCardProcessingState,
  createStagedCardArtifactStore,
  type StagedCardArtifactStore,
  type StagedCardProcessingState
} from "./stagedCardArtifacts";
import type { CardRetrievalTrace } from "./reportCardRetrievalTrace";
import {
  toReportCardIndexIdentity,
  toStagedCardRetrievalTraceRelativePath
} from "./templateBatchArtifacts";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createProjectRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "novel-extractor-staged-pipeline-"));
  tempRoots.push(root);
  return root;
}

function stagedDefaults(overrides: Partial<StagedCardFlowDefaults> = {}): StagedCardFlowDefaults {
  return {
    ...structuredClone(getDefaultConfig().stagedCardFlowDefaults),
    ...overrides,
    defaultCardBoundaryProfile: {
      ...getDefaultConfig().stagedCardFlowDefaults.defaultCardBoundaryProfile,
      ...(overrides.defaultCardBoundaryProfile ?? {})
    },
    cardBoundaryProfileOverrides: {
      ...getDefaultConfig().stagedCardFlowDefaults.cardBoundaryProfileOverrides,
      ...(overrides.cardBoundaryProfileOverrides ?? {})
    },
    stageToolNames: {
      ...getDefaultConfig().stagedCardFlowDefaults.stageToolNames,
      ...(overrides.stageToolNames ?? {})
    }
  };
}

interface RecordedRequest {
  stage: StagedCardPipelineModelRequest["stage"];
  body: string;
  toolNames: readonly string[];
  request: StagedCardPipelineModelRequest;
}

function createModel(
  handler: (request: StagedCardPipelineModelRequest, recorded: readonly RecordedRequest[]) => StagedCardPipelineModelResponse
): {
  model: StagedCardPipelineInput["model"];
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  return {
    requests,
    model: {
      async complete(request) {
        const recorded: RecordedRequest = {
          stage: request.stage,
          body: request.context.messages.map((message) => message.content).join("\n"),
          toolNames: request.toolNames,
          request
        };
        requests.push(recorded);
        return handler(request, requests);
      }
    }
  };
}

function candidate(cardName: string, fieldName = "身份", fieldValue = "修炼者") {
  return {
    cardName,
    summary: `${cardName} 的一句话摘要。`,
    cardMarkdown: `### ${cardName}\n\n- ${fieldName}：${fieldValue}\n`,
    evidence: [{ chapterTitle: "第591章", excerpt: `${cardName} 的当前窗口证据。` }]
  };
}

function matchToolResponse(arguments_: {
  result: "new" | "matched" | "uncertain";
  matchedCardIds: Array<string | undefined>;
  reason: string;
  createCandidateCard?: boolean;
}): StagedCardPipelineModelResponse {
  return {
    content: "",
    toolCalls: [{
      id: "match-1",
      name: "submit_match_result",
      arguments: {
        ...arguments_,
        createCandidateCard: arguments_.createCandidateCard ?? arguments_.result === "new"
      }
    }]
  };
}

function stagedRetrievalDefaults(
  mode: "full_index" | "shadow" | "hybrid",
  overrides: {
    minCandidates?: number;
    maxCandidates?: number;
    onLowEvidence?: "full_index" | "use_pool";
  } = {}
): StagedCardFlowDefaults {
  const defaults = stagedDefaults();
  defaults.cardRetrieval = {
    ...defaults.cardRetrieval,
    mode,
    fallback: {
      ...defaults.cardRetrieval.fallback,
      onLowEvidence: overrides.onLowEvidence ?? "use_pool"
    },
    pool: {
      ...defaults.cardRetrieval.pool,
      minCandidates: overrides.minCandidates ?? 1,
      maxCandidates: overrides.maxCandidates ?? 2
    },
    channels: {
      ...defaults.cardRetrieval.channels,
      exactName: { ...defaults.cardRetrieval.channels.exactName },
      alias: { ...defaults.cardRetrieval.channels.alias },
      mention: { ...defaults.cardRetrieval.channels.mention },
      lexical: { ...defaults.cardRetrieval.channels.lexical },
      semantic: { ...defaults.cardRetrieval.channels.semantic },
      // General hybrid tests exercise deterministic/semantic pool behavior.
      // Relationship recall remains Shadow-only until non-regression gates pass.
      relationship: { ...defaults.cardRetrieval.channels.relationship, enabled: false }
    }
  };
  return defaults;
}

function baseInput(input: {
  projectRoot: string;
  model: StagedCardPipelineInput["model"];
  defaults?: StagedCardFlowDefaults;
  rawNovelText?: string;
  contextWindowTokens?: number;
  estimatedCharsPerToken?: number;
  batching?: StagedCardPipelineInput["batching"];
}): StagedCardPipelineInput {
  return {
    promptContractVersion: "staged-prompt-v1",
    projectRoot: input.projectRoot,
    jobId: "job-1",
    bookId: "book-1",
    window: {
      windowId: "591-600",
      windowHash: "window-hash-1",
      chapterRange: "第591-600章",
      chapterTitles: ["第591章", "第600章"],
      rawNovelText: input.rawNovelText ?? "十章原文专用标记-RAW-NOVEL"
    },
    template: {
      templateId: "character-card",
      templateHash: "template-hash-1",
      outputFileName: "[报告]角色卡.md",
      templateFullText: "# 角色卡模板\n\n- 身份\n- 关系\n",
      promptProfile: "角色卡模板字段：身份、关系。",
      mergeRules: "保留旧事实，仅按当前候选补充或修正。"
    },
    reportRelativePath: "reports/[报告]角色卡.md",
    defaults: input.defaults ?? stagedDefaults(),
    batching: input.batching ?? {
      candidateScreeningBatchSize: 1,
      mergeBatchSize: 1
    },
    model: input.model,
    contextWindowTokens: input.contextWindowTokens ?? 1_000_000,
    estimatedCharsPerToken: input.estimatedCharsPerToken ?? 4,
    now: () => "2026-08-08T00:00:00.000Z"
  };
}

function failOneStateCheckpoint(
  store: StagedCardArtifactStore,
  shouldFail: (state: StagedCardProcessingState) => boolean,
  message: string
): StagedCardArtifactStore {
  let failed = false;
  return {
    ...store,
    async saveState(state) {
      if (!failed && shouldFail(state)) {
        failed = true;
        throw new Error(message);
      }
      await store.saveState(state);
    }
  };
}

function failOneMergeReceiptDelete(
  store: StagedCardArtifactStore,
  message: string
): StagedCardArtifactStore {
  let failed = false;
  return {
    ...store,
    async deleteMergeReceipt(key) {
      if (!failed) {
        failed = true;
        throw new Error(message);
      }
      await store.deleteMergeReceipt(key);
    }
  };
}

function pipelineArtifactKey() {
  return {
    jobId: "job-1",
    windowId: "591-600",
    templateId: "character-card",
    outputFileName: "[报告]角色卡.md"
  };
}

function responseWithSummaries(request: StagedCardPipelineModelRequest): StagedCardPipelineModelResponse {
  const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
    cards?: Array<{ cardId: string; cardName: string }>;
    cardId?: string;
  };
  const cards = payload.cards ?? (payload.cardId ? [{ cardId: payload.cardId, cardName: "卡片" }] : []);
  return {
    content: JSON.stringify({
      summaries: cards.map((card) => ({ cardId: card.cardId, summary: `${card.cardName} 的最新摘要。` }))
    })
  };
}

async function writeReport(root: string, content: string): Promise<void> {
  const reportPath = path.join(root, "reports", "[报告]角色卡.md");
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, content, "utf8");
}

describe("stagedCardPipeline", () => {
  it("routes v2 extraction through the full-template System envelope", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel(() => ({
      content: JSON.stringify({ result: "candidates_found", cards: [candidate("韩立")] })
    }));
    const input = baseInput({ projectRoot, model });
    input.promptContractVersion = "staged-prompt-v2";

    await extractStagedCardArtifact(input);

    const request = requests[0]!.request;
    const systemPrompt = request.context.messages[0]?.content ?? "";
    const payload = JSON.parse(request.context.messages[1]?.content ?? "{}") as {
      protocolVersion?: string;
      instruction?: {
        stage?: string;
        outputContract?: {
          kind?: string;
          validOutputExample?: {
            result?: string;
            cards?: Array<{ cardMarkdown?: string }>;
          };
        };
      };
      data?: { rawNovelText?: string };
    };
    expect(systemPrompt).toContain(input.template.templateFullText);
    expect(JSON.stringify(payload)).not.toContain(input.template.templateFullText);
    expect(payload).toMatchObject({
      protocolVersion: "staged-prompt-v2",
      instruction: { stage: "extract", outputContract: { kind: "json" } },
      data: { rawNovelText: input.window.rawNovelText }
    });
    expect(payload.instruction?.outputContract?.validOutputExample).toMatchObject({
      result: "candidates_found",
      cards: [{ cardMarkdown: expect.stringContaining("- **字段名**：") }]
    });
    expect(request.toolChoice).toBe("none");
    expect(request.context.manifest).toMatchObject({
      promptContractVersion: "staged-prompt-v2",
      promptKind: "extract",
      templatePlacement: "system_full_text"
    });
  });

  it("extracts all candidates in one tool-free request and persists one validated intermediate file", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel((request) => {
      expect(request.stage).toBe("extract");
      return { content: JSON.stringify({ cards: [candidate("韩立"), candidate("银月"), candidate("南宫婉")] }) };
    });

    const result = await extractStagedCardArtifact(baseInput({ projectRoot, model }));

    expect(result.reused).toBe(false);
    expect(result.artifact.cards.map((card) => card.candidateId)).toEqual([
      "candidate-0001",
      "candidate-0002",
      "candidate-0003"
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toContain("十章原文专用标记-RAW-NOVEL");
    expect(requests[0]?.toolNames).toEqual([]);
    const persisted = JSON.parse(await readFile(result.paths.cardsPath, "utf8")) as { cards: unknown[] };
    expect(persisted.cards).toHaveLength(3);
    expect(result.paths.cardsPath).toBe(result.paths.cardsPath.replace(/\.cards\.json$/u, ".cards.json"));
  });

  it("accepts summaries above the writing target while they remain within the configured hard limit", async () => {
    const projectRoot = await createProjectRoot();
    const acceptedSummary = "摘".repeat(250);
    const { model, requests } = createModel((request) => {
      expect(request.stage).toBe("extract");
      return {
        content: JSON.stringify({ cards: [{ ...candidate("韩立"), summary: acceptedSummary }] })
      };
    });

    const result = await extractStagedCardArtifact(baseInput({ projectRoot, model }));

    expect(result.artifact.cards[0]?.summary).toBe(acceptedSummary);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toContain("summary 应控制在 200 个 Unicode 字符以内");
  });

  it("repairs summaries above the hard limit back to the configured writing target", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({ cards: [{ ...candidate("韩立"), summary: "超".repeat(301) }] })
        };
      }

      expect(request.stage).toBe("repair");
      expect(request.context.messages[0]?.content).toContain(
        "压缩所有被点名的摘要到 200 个 Unicode 字符以内"
      );
      const repairPayload = request.context.messages.at(-1)?.content ?? "";
      expect(repairPayload).toContain('"maxLength": 300');
      expect(request.context.messages[0]?.content).not.toContain("到 300 个 Unicode 字符以内");
      return {
        content: JSON.stringify({ cards: [{ ...candidate("韩立"), summary: "改".repeat(200) }] })
      };
    });

    const result = await extractStagedCardArtifact(baseInput({ projectRoot, model }));

    expect(Array.from(result.artifact.cards[0]?.summary ?? "")).toHaveLength(200);
    expect(requests.map((request) => request.stage)).toEqual(["extract", "repair"]);
  });

  it("rejects an interaction above the unified character limit before invoking the model", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel(() => {
      throw new Error("the oversized request must be rejected before model invocation");
    });

    await expect(
      extractStagedCardArtifact(
        baseInput({
          projectRoot,
          model,
          rawNovelText: "原".repeat(250_000)
        })
      )
    ).rejects.toMatchObject({
      code: "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED"
    } satisfies Partial<StagedCardPipelineError>);
    expect(requests).toHaveLength(0);
  });

  it("repairs malformed extraction JSON without resending the raw novel text", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: "{not valid json" };
      }
      expect(request.stage).toBe("repair");
      return { content: JSON.stringify({ cards: [candidate("韩立")] }) };
    });

    const result = await extractStagedCardArtifact(baseInput({ projectRoot, model }));

    expect(result.artifact.cards).toHaveLength(1);
    expect(requests.map((request) => request.stage)).toEqual(["extract", "repair"]);
    expect(requests[1]?.body).not.toContain("十章原文专用标记-RAW-NOVEL");
    expect(requests[1]?.toolNames).toEqual([]);
  });

  it("inspects extracted Markdown structure and asks the model to regenerate invalid card structure", async () => {
    const projectRoot = await createProjectRoot();
    const invalidCandidate = {
      ...candidate("韩立"),
      cardMarkdown: "### 韩立\n\n```json\n{\"身份\":\"修炼者\"}\n"
    };
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [invalidCandidate] }) };
      }

      expect(request.stage).toBe("repair");
      expect(request.context.manifest.validationErrors).toEqual([
        expect.stringContaining("UNCLOSED_CODE_FENCE")
      ]);
      const repairPayload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        invalidOutput?: string;
      };
      expect(repairPayload.invalidOutput).toContain("```json");
      return { content: JSON.stringify({ cards: [candidate("韩立")] }) };
    });

    const result = await extractStagedCardArtifact(baseInput({ projectRoot, model }));
    const persisted = await readFile(result.paths.cardsPath, "utf8");

    expect(requests.map((request) => request.stage)).toEqual(["extract", "repair"]);
    expect(result.artifact.cards[0]?.cardMarkdown).toBe(candidate("韩立").cardMarkdown.trim());
    expect(persisted).not.toContain("```json");
  });

  it("repairs a default markdown-fields card that uses a level-four field heading", async () => {
    const projectRoot = await createProjectRoot();
    const invalidCandidate = {
      ...candidate("韩立"),
      cardMarkdown: "### 韩立\n\n#### 身份\n\n修炼者"
    };
    const repairedCandidate = {
      ...candidate("韩立"),
      cardMarkdown: "### 韩立\n\n- **身份**：修炼者\n"
    };
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [invalidCandidate] }) };
      }

      expect(request.stage).toBe("repair");
      expect(request.context.manifest.validationErrors).toEqual([
        expect.stringContaining("markdown-fields")
      ]);
      return { content: JSON.stringify({ cards: [repairedCandidate] }) };
    });

    const result = await extractStagedCardArtifact(baseInput({ projectRoot, model }));
    const persisted = await readFile(result.paths.cardsPath, "utf8");

    expect(requests.map((request) => request.stage)).toEqual(["extract", "repair"]);
    expect(result.artifact.cards[0]?.cardMarkdown).toBe(repairedCandidate.cardMarkdown.trim());
    expect(persisted).toContain("- **身份**：修炼者");
  });

  it("accepts level-four fields when the configured output-file override selects that strategy", async () => {
    const projectRoot = await createProjectRoot();
    const levelFourCandidate = {
      ...candidate("修炼历程"),
      cardMarkdown: "### 修炼历程\n\n#### 身份\n\n修炼者"
    };
    const { model, requests } = createModel((request) => {
      expect(request.stage).toBe("extract");
      return { content: JSON.stringify({ cards: [levelFourCandidate] }) };
    });
    const input = baseInput({ projectRoot, model });
    input.template.outputFileName = "[报告]角色修炼历程.md";
    input.reportRelativePath = "reports/[报告]角色修炼历程.md";

    const result = await extractStagedCardArtifact(input);

    expect(requests.map((request) => request.stage)).toEqual(["extract"]);
    expect(result.artifact.cards[0]?.cardMarkdown).toBe(levelFourCandidate.cardMarkdown.trim());
  });

  it("repairs missing and aliased evidence with the complete canonical response contract", async () => {
    const projectRoot = await createProjectRoot();
    let repairRound = 0;
    const { evidence: _evidence, ...candidateWithoutEvidence } = candidate("韩立");
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            cards: [candidateWithoutEvidence]
          })
        };
      }
      expect(request.stage).toBe("repair");
      repairRound += 1;
      const repairPayload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as Record<
        string,
        unknown
      >;
      expect(repairPayload).toMatchObject({
        schema: {
          properties: {
            cards: {
              items: {
                required: ["cardName", "summary", "cardMarkdown", "evidence"],
                properties: {
                  summary: { maxLength: 37 },
                  evidence: {
                    minItems: 1,
                    items: { required: ["chapterTitle", "excerpt"] }
                  }
                }
              }
            }
          }
        }
      });
      expect(request.context.manifest.includedArtifacts.map((artifact) => artifact.name)).toEqual([
        "invalidOutput",
        "schema",
        "validationErrors",
        "validOutputExample"
      ]);

      if (repairRound === 1) {
        expect(request.context.manifest.validationErrors).toEqual([
          "Staged card evidence must contain at least one item."
        ]);
        return {
          content: JSON.stringify({
            cards: [
              {
                ...candidateWithoutEvidence,
                evidence: [{ type: "text", content: "韩立 的当前窗口证据。", location: "第591章" }]
              }
            ]
          })
        };
      }

      expect(request.context.manifest.validationErrors).toEqual([
        "Staged card evidence chapter title must be a non-empty string."
      ]);
      return { content: JSON.stringify({ cards: [candidate("韩立")] }) };
    });

    const result = await extractStagedCardArtifact(
      baseInput({
        projectRoot,
        model,
        defaults: stagedDefaults({ summaryTargetChars: 20, summaryMaxChars: 37 })
      })
    );

    expect(result.artifact.cards[0]?.evidence).toEqual([
      { chapterTitle: "第591章", excerpt: "韩立 的当前窗口证据。" }
    ]);
    expect(requests.map((request) => request.stage)).toEqual(["extract", "repair", "repair"]);
    expect(requests.slice(1).every((request) => !request.body.includes("十章原文专用标记-RAW-NOVEL"))).toBe(true);
  });

  it("saves a legal empty artifact without creating or changing the formal report", async () => {
    const projectRoot = await createProjectRoot();
    const { model } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [] }) };
      }
      throw new Error(`unexpected ${request.stage} request`);
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model }));

    expect(result.status).toBe("completed");
    expect(result.artifact.cards).toEqual([]);
    await expect(readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reuses a matching intermediate artifact and never performs a second extraction request", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel(() => ({ content: JSON.stringify({ cards: [candidate("韩立")] }) }));
    const input = baseInput({ projectRoot, model });

    await extractStagedCardArtifact(input);
    const reused = await extractStagedCardArtifact(input);

    expect(reused.reused).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("creates an empty index for a missing report without an index model request", async () => {
    const projectRoot = await createProjectRoot();
    const indexChanges: StagedCardReportIndexChangeEvent[] = [];
    const { model, requests } = createModel(() => {
      throw new Error("model must not be called for an empty report index");
    });

    const index = await ensureStagedCardReportIndex({
      ...baseInput({ projectRoot, model }),
      onReportCardIndexChanged: (event) => {
        indexChanges.push(event);
      }
    });

    expect(index.status).toBe("created_empty");
    expect(index.index.cards).toEqual([]);
    expect(indexChanges).toEqual([
      expect.objectContaining({
        changeKind: "created",
        outputFileName: "[报告]角色卡.md",
        cardCount: 0,
        summaryReevaluatedCardIds: []
      })
    ]);
    expect(requests).toHaveLength(0);
  });

  it("accepts a fenced index response after a model reasoning block without requesting repair", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：修炼者\n\n### 银月\n\n- 身份：器灵\n");
    const { model, requests } = createModel((request) => {
      expect(request.stage).toBe("index");
      const response = responseWithSummaries(request);
      return {
        content: `<think>Generate every requested summary before returning valid JSON.</think>\n\n\`\`\`json\n${response.content}\n\`\`\``
      };
    });

    const result = await ensureStagedCardReportIndex(baseInput({ projectRoot, model }));

    expect(result.status).toBe("rebuilt");
    expect(result.index.cards.map((card) => card.cardName)).toEqual(["韩立", "银月"]);
    expect(requests.map((request) => request.stage)).toEqual(["index"]);
  });

  it("accepts repaired raw index JSON when reasoning mentions a literal closing tag", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 破邪神矛\n\n- 类型：攻击类秘宝\n");
    let cardId = "";
    const { model, requests } = createModel((request) => {
      if (request.stage === "index") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          cards?: Array<{ cardId: string }>;
        };
        cardId = payload.cards?.[0]?.cardId ?? "";
        return {
          content: `<think>Prepare the final JSON.</think>\n\`\`\`json\n{"summaries":[{"cardId":"${cardId}","summary":"与舍魂刺形成"先伤神魂、再灭肉身"的协同战术。"}]}\n\`\`\``
        };
      }

      expect(request.stage).toBe("repair");
      expect(request.context.manifest.validationErrors).toEqual([
        expect.stringContaining("STAGED_RESPONSE_INVALID_JSON")
      ]);
      return {
        content: `<think>The fix removes the literal \`<think>...</think>\` block.</think>\n${JSON.stringify({
          summaries: [{ cardId, summary: '与舍魂刺形成"先伤神魂、再灭肉身"的协同战术。' }]
        })}`
      };
    });

    const result = await ensureStagedCardReportIndex(baseInput({ projectRoot, model }));

    expect(result.status).toBe("rebuilt");
    expect(result.index.cards[0]?.summary).toBe('与舍魂刺形成"先伤神魂、再灭肉身"的协同战术。');
    expect(requests.map((request) => request.stage)).toEqual(["index", "repair"]);
  });

  it("builds and refreshes old-report summaries without raw text or tools, passing the old summary for re-evaluation", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：修炼者\n\n### 银月\n\n- 身份：器灵\n");
    let indexRound = 0;
    const { model, requests } = createModel((request) => {
      expect(request.stage).toBe("index");
      indexRound += 1;
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        cards?: Array<{ cardId: string; cardName: string }>;
      };
      return {
        content: JSON.stringify({
          summaries: (payload.cards ?? []).map((card) => ({
            cardId: card.cardId,
            summary: indexRound === 1 ? `${card.cardName} 的初版摘要。` : `${card.cardName} 的更新摘要。`
          }))
        })
      };
    });
    const indexChanges: StagedCardReportIndexChangeEvent[] = [];
    const input: StagedCardPipelineInput = {
      ...baseInput({ projectRoot, model }),
      onReportCardIndexChanged: (event) => {
        indexChanges.push(event);
      }
    };

    const first = await ensureStagedCardReportIndex(input);
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：元婴修士\n\n### 银月\n\n- 身份：器灵\n");
    const second = await ensureStagedCardReportIndex(input);

    expect(first.status).toBe("rebuilt");
    expect(second.status).toBe("rebuilt");
    expect(indexChanges.map((event) => event.changeKind)).toEqual(["created", "updated"]);
    expect(indexChanges.map((event) => event.cardCount)).toEqual([2, 2]);
    expect(indexChanges.map((event) => event.summaryReevaluatedCardIds.length)).toEqual([2, 1]);
    const secondIndexRequest = requests.filter((request) => request.stage === "index").at(-1);
    expect(secondIndexRequest?.body).toContain("韩立 的初版摘要。");
    expect(secondIndexRequest?.body).not.toContain("十章原文专用标记-RAW-NOVEL");
    expect(secondIndexRequest?.toolNames).toEqual([]);
    expect(second.index.cards.find((card) => card.cardName === "银月")?.summary).toBe("银月 的初版摘要。");
    expect(second.index.cards.find((card) => card.cardName === "韩立")?.summary).toBe("韩立 的更新摘要。");
  });

  it("reports every overlong index summary in one repair request and repairs the whole batch at once", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 角色卡\n\n### 韩立\n\n- 身份：修炼者\n\n### 银月\n\n- 身份：器灵\n\n### 南宫婉\n\n- 身份：修士\n"
    );
    let requestedCards: Array<{ cardId: string; cardName: string }> = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "index") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          cards?: Array<{ cardId: string; cardName: string }>;
        };
        requestedCards = payload.cards ?? [];
        return {
          content: JSON.stringify({
            summaries: requestedCards.map((card) => ({
              cardId: card.cardId,
              summary: `${card.cardName} 的摘要明显超过限制。`
            }))
          })
        };
      }

      expect(request.stage).toBe("repair");
      const repairBody = request.context.messages.at(-1)?.content ?? "";
      for (const card of requestedCards) {
        expect(repairBody).toContain(`summary for ${card.cardId} has`);
        expect(repairBody).toContain("maximum is 8");
      }
      return {
        content: JSON.stringify({
          summaries: requestedCards.map((card) => ({ cardId: card.cardId, summary: card.cardName }))
        })
      };
    });

    const result = await ensureStagedCardReportIndex(
      baseInput({
        projectRoot,
        model,
        defaults: stagedDefaults({
          summaryTargetChars: 4,
          summaryMaxChars: 8,
          maxStructuredCorrectionRounds: 1
        })
      })
    );

    expect(result.status).toBe("rebuilt");
    expect(result.index.cards.map((card) => card.summary)).toEqual(["韩立", "银月", "南宫婉"]);
    expect(requests.map((request) => request.stage)).toEqual(["index", "repair"]);
    expect(requests[1]?.body).not.toContain("十章原文专用标记-RAW-NOVEL");
    expect(requests[1]?.toolNames).toEqual([]);
  });

  it("processes candidates in ordinal order, writes new cards directly, and keeps candidates isolated per request", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n\n### 银月\n\n- 身份：旧器灵\n");
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("新人物"), candidate("韩立"), candidate("银月")] }) };
      }
      if (request.stage === "index") {
        return responseWithSummaries(request);
      }
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          candidate: { cardName: string };
          indexCards: Array<{ cardId: string; cardName: string }>;
        };
        if (payload.candidate.cardName === "新人物") {
          return matchToolResponse({ result: "new", matchedCardIds: [], reason: "new" });
        }
        const matched = payload.indexCards.find((card) => card.cardName === payload.candidate.cardName)?.cardId;
        return matchToolResponse({ result: "matched", matchedCardIds: [matched], reason: "same entity" });
      }
      if (request.stage === "merge") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          candidate: { cardName: string; cardMarkdown: string };
          matchedCards: Array<{ cardId: string; cardName: string }>;
        };
        const old = payload.matchedCards[0]!;
        return {
          content: "",
          toolCalls: [
            {
              id: "merge-1",
              name: "apply_whole_card_changes",
              arguments: {
                changes: [
                  {
                    targetCardId: old.cardId,
                    content: payload.candidate.cardMarkdown,
                    summary: `${payload.candidate.cardName} 的合并后摘要。`
                  }
                ]
              }
            }
          ]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model }));

    expect(result.status).toBe("completed");
    const matchBodies = requests.filter((request) => request.stage === "match").map((request) => request.body);
    expect(matchBodies).toHaveLength(3);
    expect(matchBodies[1]).toContain("### 韩立");
    expect(matchBodies[1]).not.toContain("### 新人物");
    expect(matchBodies[1]).not.toContain("### 银月");
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(2);
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    expect(report).toContain("### 新人物");
    expect(result.state.candidates.map((item) => item.status)).toEqual(["written_new", "merged", "merged"]);
  });

  it("normalizes omitted and blank empty batch matches before rematching deferred creations", async () => {
    const projectRoot = await createProjectRoot();
    const extracted = [candidate("甲"), candidate("乙"), candidate("丙"), candidate("丁")];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: extracted }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match" && request.toolNames[0] === "submit_batch_match_results") {
        expect(request.toolNames).toEqual(["submit_batch_match_results"]);
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          items: Array<{ candidate: { candidateId: string; cardName: string } }>;
        };
        expect(payload.items.map((item) => item.candidate.cardName)).toEqual(["甲", "乙", "丙", "丁"]);
        return {
          content: "",
          toolCalls: [{
            id: "batch-match-1",
            name: "submit_batch_match_results",
            arguments: {
              results: payload.items.map((item, ordinal) => ({
                candidateId: item.candidate.candidateId,
                result: "new",
                ...(ordinal === 0 ? { matchedCardIds: ["   "] } : {}),
                reason: "当前索引无同一实体",
                createCandidateCard: true
              }))
            }
          }]
        };
      }
      if (request.stage === "match") {
        expect(request.toolNames).toEqual(["submit_match_result"]);
        return matchToolResponse({
          result: "new",
          matchedCardIds: [],
          reason: "更新后的正式索引仍无同一实体"
        });
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({
      projectRoot,
      model,
      batching: { candidateScreeningBatchSize: 4, mergeBatchSize: 1 }
    }));

    expect(requests.filter((request) => request.stage === "match")).toHaveLength(4);
    expect(requests.filter((request) => request.stage === "match").map((request) => request.toolNames[0]))
      .toEqual([
        "submit_batch_match_results",
        "submit_match_result",
        "submit_match_result",
        "submit_match_result"
      ]);
    expect(result.state.candidates.map((item) => item.status)).toEqual([
      "written_new",
      "written_new",
      "written_new",
      "written_new"
    ]);
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    for (const item of extracted) expect(report).toContain(`### ${item.cardName}`);
  });

  it("defers every same-name creation result until the earlier peer is written and rematched", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 鬼影\n\n- 身份：相关旧卡\n");
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            cards: [candidate("阿鬼", "身份", "初见"), candidate("阿鬼", "关系", "补充关系")]
          })
        };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match" && request.toolNames[0] === "submit_batch_match_results") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          items: Array<{
            candidate: { candidateId: string };
            indexCards: Array<{ cardId: string; cardName: string }>;
          }>;
        };
        return {
          content: "",
          toolCalls: [{
            id: "same-name-batch-match",
            name: "submit_batch_match_results",
            arguments: {
              results: payload.items.map((item, ordinal) => ordinal === 0
                ? {
                    candidateId: item.candidate.candidateId,
                    result: "new",
                    matchedCardIds: [],
                    reason: "正式索引尚无阿鬼",
                    createCandidateCard: true
                  }
                : {
                    candidateId: item.candidate.candidateId,
                    result: "new",
                    matchedCardIds: [],
                    reason: "冻结索引中尚无该同名候选自身",
                    createCandidateCard: true
                  })
            }
          }]
        };
      }
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string; cardName: string }>;
        };
        const existing = payload.indexCards.find((card) => card.cardName === "阿鬼")!;
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [existing.cardId],
          reason: "写入后的正式卡与候选同一实体",
          createCandidateCard: false
        });
      }
      if (request.stage === "merge") {
        return {
          content: "",
          toolCalls: [{
            id: "same-name-skip",
            name: "skip_report_card_changes",
            arguments: { reason: "正式卡已覆盖本轮事实" }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({
      projectRoot,
      model,
      batching: { candidateScreeningBatchSize: 2, mergeBatchSize: 2 }
    }));

    expect(requests.filter((request) => request.stage === "match")).toHaveLength(2);
    expect(result.state.candidates.map((item) => item.status)).toEqual(["written_new", "merged"]);
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    expect(report.match(/^### 阿鬼$/gmu)).toHaveLength(1);
  });

  it("rematches a differently named alias after the first frozen-index creation is written", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 墨大夫\n\n- 身份：旧卡\n");
    const extracted = [
      candidate("韩立", "身份", "七玄门弟子"),
      candidate("二愣子", "本名", "韩立，又名二愣子")
    ];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: extracted }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match" && request.toolNames[0] === "submit_batch_match_results") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          items: Array<{ candidate: { candidateId: string } }>;
        };
        return {
          content: "",
          toolCalls: [{
            id: "different-name-frozen-index-match",
            name: "submit_batch_match_results",
            arguments: {
              results: payload.items.map((item) => ({
                candidateId: item.candidate.candidateId,
                result: "new",
                matchedCardIds: [],
                reason: "冻结索引尚未包含本批将创建的同一实体",
                createCandidateCard: true
              }))
            }
          }]
        };
      }
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          candidate: { cardName: string };
          indexCards: Array<{ cardId: string; cardName: string }>;
        };
        expect(payload.candidate.cardName).toBe("二愣子");
        const existing = payload.indexCards.find((card) => card.cardName === "韩立")!;
        expect(existing).toBeDefined();
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [existing.cardId],
          reason: "二愣子是韩立的别名，属于同一核心实体",
          createCandidateCard: false
        });
      }
      if (request.stage === "merge") {
        return {
          content: "",
          toolCalls: [{
            id: "different-name-alias-skip",
            name: "skip_report_card_changes",
            arguments: { reason: "韩立正式卡已经覆盖该别名事实" }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({
      projectRoot,
      model,
      batching: { candidateScreeningBatchSize: 2, mergeBatchSize: 2 }
    }));

    expect(requests.filter((request) => request.stage === "match")).toHaveLength(2);
    expect(result.state.candidates.map((item) => item.status)).toEqual(["written_new", "merged"]);
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    expect(report.match(/^### 韩立$/gmu)).toHaveLength(1);
    expect(report).not.toContain("### 二愣子");
  });

  it("merges conflict-free alias targets from one batch decision request", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n\n### 银月\n\n- 身份：旧器灵\n\n### 南宫婉\n\n- 身份：旧修士\n"
    );
    const extracted = [
      candidate("青元子", "身份", "新身份一"),
      candidate("月灵", "身份", "新器灵身份"),
      candidate("紫灵", "身份", "新修士身份")
    ];
    const targetNameByCandidate = new Map([
      ["candidate-0001", "韩立"],
      ["candidate-0002", "银月"],
      ["candidate-0003", "南宫婉"]
    ]);
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: extracted }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        expect(request.toolNames).toEqual(["submit_batch_match_results"]);
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          items: Array<{
            candidate: { candidateId: string };
            indexCards: Array<{ cardId: string; cardName: string }>;
          }>;
        };
        return {
          content: "",
          toolCalls: [{
            id: "batch-match-aliases",
            name: "submit_batch_match_results",
            arguments: {
              results: payload.items.map((item) => {
                const targetName = targetNameByCandidate.get(item.candidate.candidateId)!;
                return {
                  candidateId: item.candidate.candidateId,
                  result: "matched",
                  matchedCardIds: [item.indexCards.find((card) => card.cardName === targetName)!.cardId],
                  reason: "候选是该正式卡的别名",
                  createCandidateCard: false
                };
              })
            }
          }]
        };
      }
      if (request.stage === "merge" && request.toolNames[0] === "submit_whole_card_merge_batch") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          items: Array<{
            batchItemId: string;
            candidates: Array<{ candidateId: string }>;
            matchedCards: Array<{ cardId: string; cardName: string }>;
          }>;
        };
        expect(payload.items).toHaveLength(3);
        expect(payload.items.map((item) => item.candidates.length)).toEqual([1, 1, 1]);
        return {
          content: "",
          toolCalls: [{
            id: "batch-merge-aliases",
            name: "submit_whole_card_merge_batch",
            arguments: {
              decisions: payload.items.map((item) => {
                const target = item.matchedCards[0]!;
                const content = target.cardName === "韩立"
                  ? "### 韩立\n\n- 身份：新身份一\n"
                  : target.cardName === "银月"
                    ? "### 银月\n\n- 身份：新器灵身份\n"
                    : "### 南宫婉\n\n- 身份：新修士身份\n";
                return {
                  batchItemId: item.batchItemId,
                  outcome: "apply",
                  changes: [{
                    targetCardId: target.cardId,
                    content,
                    summary: `${target.cardName} 的批量合并摘要。`
                  }],
                  rejectedCardIds: [],
                  reason: "已综合本项候选事实"
                };
              })
            }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage} ${request.toolNames.join(",")}`);
    });

    const result = await runStagedCardPipeline(baseInput({
      projectRoot,
      model,
      batching: { candidateScreeningBatchSize: 3, mergeBatchSize: 3 }
    }));

    expect(requests.filter((request) => request.stage === "match")).toHaveLength(1);
    expect(
      requests.filter(
        (request) => request.stage === "merge" && request.toolNames[0] === "submit_whole_card_merge_batch"
      )
    ).toHaveLength(1);
    expect(result.state.candidates.map((item) => item.status)).toEqual(["merged", "merged", "merged"]);
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    expect(report).toContain("- 身份：新身份一");
    expect(report).toContain("- 身份：新器灵身份");
    expect(report).toContain("- 身份：新修士身份");
  });

  it("rejects a stale whole-card batch decision when the report changes before execution", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n\n### 银月\n\n- 身份：旧器灵\n"
    );
    const targetNameByCandidate = new Map([
      ["candidate-0001", "韩立"],
      ["candidate-0002", "银月"]
    ]);
    const { model } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            cards: [candidate("青元子", "身份", "批量旧快照结果"), candidate("月灵", "身份", "批量器灵结果")]
          })
        };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          items: Array<{
            candidate: { candidateId: string };
            indexCards: Array<{ cardId: string; cardName: string }>;
          }>;
        };
        return {
          content: "",
          toolCalls: [{
            id: "batch-match-before-concurrent-write",
            name: "submit_batch_match_results",
            arguments: {
              results: payload.items.map((item) => {
                const targetName = targetNameByCandidate.get(item.candidate.candidateId)!;
                return {
                  candidateId: item.candidate.candidateId,
                  result: "matched",
                  matchedCardIds: [item.indexCards.find((card) => card.cardName === targetName)!.cardId],
                  reason: "候选是正式卡的别名",
                  createCandidateCard: false
                };
              })
            }
          }]
        };
      }
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        items: Array<{
          batchItemId: string;
          matchedCards: Array<{ cardId: string; cardName: string }>;
        }>;
      };
      return {
        content: "",
        toolCalls: [{
          id: "batch-merge-before-concurrent-write",
          name: "submit_whole_card_merge_batch",
          arguments: {
            decisions: payload.items.map((item) => {
              const target = item.matchedCards[0]!;
              return {
                batchItemId: item.batchItemId,
                outcome: "apply",
                changes: [{
                  targetCardId: target.cardId,
                  content: `### ${target.cardName}\n\n- 身份：批量旧快照结果\n`,
                  summary: `${target.cardName} 的批量摘要。`
                }],
                rejectedCardIds: [],
                reason: "按请求时的报告快照更新"
              };
            })
          }
        }]
      };
    });
    const input = baseInput({
      projectRoot,
      model,
      batching: { candidateScreeningBatchSize: 2, mergeBatchSize: 2 }
    });
    const reportPath = path.join(projectRoot, "reports", "[报告]角色卡.md");
    let injectedExternalWrite = false;
    input.executeMergeTool = async ({ toolCall, scope, prepareReceipt }) => {
      if (!injectedExternalWrite) {
        injectedExternalWrite = true;
        const current = await readFile(reportPath, "utf8");
        await writeFile(
          reportPath,
          current.replace("- 身份：旧身份", "- 身份：外部并发新事实"),
          "utf8"
        );
      }
      return executeBuiltinFileTool(toolCall.name, toolCall.arguments, {
        projectRoot,
        reportsRoot: path.join(projectRoot, "reports"),
        allowedReportFileNames: ["[报告]角色卡.md"],
        reportCardChangeScope: scope,
        onReportCardChangePrepared: prepareReceipt
      });
    };

    await expect(runStagedCardPipeline(input)).rejects.toThrow("REPORT_HASH_CONFLICT");

    const report = await readFile(reportPath, "utf8");
    expect(injectedExternalWrite).toBe(true);
    expect(report).toContain("- 身份：外部并发新事实");
    expect(report).not.toContain("- 身份：批量旧快照结果");
  });

  it("surfaces a sensitive raw extraction as a typed window-recovery request", async () => {
    const projectRoot = await createProjectRoot();
    const sensitiveError = new Error("provider sensitive-input rejection");
    const { model, requests } = createModel(() => {
      throw sensitiveError;
    });
    const input = baseInput({ projectRoot, model });
    input.sensitiveInput = {
      isSensitiveFailure: (error) => error === sensitiveError
    };

    await expect(runStagedCardPipeline(input)).rejects.toMatchObject({
      code: "STAGED_SENSITIVE_WINDOW_RECOVERY_REQUIRED",
      retryable: false,
      context: {
        stage: "extract",
        windowId: "591-600",
        templateId: "character-card",
        containsRawNovelText: true,
        scope: "raw_window",
        disposition: "recover_window"
      }
    });
    expect(requests.map((request) => request.stage)).toEqual(["extract"]);
  });

  it("surfaces an unscoped sensitive index request as a non-retryable block", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    const sensitiveError = new Error("provider sensitive-input rejection");
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [] }) };
      }
      if (request.stage === "index") {
        throw sensitiveError;
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const input = baseInput({ projectRoot, model });
    input.sensitiveInput = {
      isSensitiveFailure: (error) => error === sensitiveError
    };

    await expect(runStagedCardPipeline(input)).rejects.toMatchObject({
      code: "STAGED_SENSITIVE_INPUT_BLOCKED",
      retryable: false,
      context: {
        stage: "index",
        containsRawNovelText: false,
        scope: "unscoped_artifact",
        disposition: "block"
      }
    });
    expect(requests.map((request) => request.stage)).toEqual(["extract", "index"]);
  });

  it("persists a sensitive match candidate as skipped and continues with later candidates", async () => {
    const projectRoot = await createProjectRoot();
    const sensitiveError = new Error("provider sensitive-input rejection");
    const decisions: Array<{ action: string; candidateId?: string }> = [];
    let activeSensitiveManifest:
      | StagedCardPipelineModelRequest["context"]["manifest"]
      | undefined;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({ cards: [candidate("敏感候选"), candidate("安全候选")] })
        };
      }
      if (request.stage === "match") {
        if (request.toolNames[0] === "submit_batch_match_results") {
          activeSensitiveManifest = request.context.manifest;
          throw sensitiveError;
        }
        activeSensitiveManifest = undefined;
        if (request.context.manifest.candidateId === "candidate-0001") {
          throw sensitiveError;
        }
        return matchToolResponse({ result: "new", matchedCardIds: [], reason: "new" });
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const input = baseInput({ projectRoot, model });
    input.batching = { candidateScreeningBatchSize: 2, mergeBatchSize: 1 };
    input.sensitiveInput = {
      isSensitiveFailure: (error) => error === sensitiveError,
      onDecision(decision) {
        decisions.push({
          action: decision.action,
          candidateId: decision.context.candidateId
        });
      }
    };
    input.retryModelFallback = {
      createSession: () => ({
        maxSwitchesPerRetrySequence: 0,
        switchModel: () => false
      }),
      sensitiveRecoveryManifest: () => activeSensitiveManifest
    };

    const result = await runStagedCardPipeline(input);

    expect(requests.map((request) => request.stage)).toEqual([
      "extract",
      "match",
      "match",
      "match"
    ]);
    expect(decisions).toEqual([{ action: "skip_candidate", candidateId: "candidate-0001" }]);
    expect(result.state.candidates).toMatchObject([
      {
        candidateId: "candidate-0001",
        status: "skipped_sensitive",
        failure: {
          code: "STAGED_SENSITIVE_CANDIDATE_SKIPPED",
          details: {
            stage: "match",
            windowId: "591-600",
            templateId: "character-card",
            candidateId: "candidate-0001",
            containsRawNovelText: false,
            disposition: "skip_candidate"
          }
        }
      },
      {
        candidateId: "candidate-0002",
        status: "written_new"
      }
    ]);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8"))
      .toContain("### 安全候选");
  });

  it("skips a sensitive whole-card merge without changing the existing report", async () => {
    const projectRoot = await createProjectRoot();
    const originalReport = "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n";
    await writeReport(projectRoot, originalReport);
    const sensitiveError = new Error("provider sensitive-input rejection");
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") {
        return responseWithSummaries(request);
      }
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]?.cardId],
          reason: "same entity"
        });
      }
      if (request.stage === "merge") {
        throw sensitiveError;
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const input = baseInput({ projectRoot, model });
    input.sensitiveInput = {
      isSensitiveFailure: (error) => error === sensitiveError
    };

    const result = await runStagedCardPipeline(input);

    expect(requests.map((request) => request.stage)).toEqual(["extract", "index", "match", "merge"]);
    expect(result.coverageOutcome).toBe("no_update");
    expect(result.state.candidates[0]).toMatchObject({
      status: "skipped_sensitive",
      mergeMode: "whole_card",
      failure: {
        code: "STAGED_SENSITIVE_CANDIDATE_SKIPPED",
        details: {
          stage: "merge",
          candidateId: "candidate-0001",
          mergeMode: "whole_card",
          disposition: "skip_candidate"
        }
      }
    });
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8"))
      .toBe(originalReport);
  });

  it("repairs missing, multiple, disallowed, and semantically invalid match tool calls", async () => {
    const projectRoot = await createProjectRoot();
    let matchAttempt = 0;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            result: "candidates_found",
            cards: [candidate("新人物")]
          })
        };
      }
      if (request.stage === "scope_review") {
        return {
          content: JSON.stringify({
            candidateId: "candidate-0001",
            decision: "accept",
            reason: "候选主体符合当前模板。"
          })
        };
      }
      if (request.stage === "match") {
        matchAttempt += 1;
        if (matchAttempt === 1) {
          return {
            content: JSON.stringify({ result: "new", matchedCardIds: [], reason: "错误地使用了正文 JSON" })
          };
        }
        if (matchAttempt === 2) {
          return {
            content: "",
            toolCalls: [
              { id: "match-2a", name: "submit_match_result", arguments: { result: "new", matchedCardIds: [], reason: "a" } },
              { id: "match-2b", name: "submit_match_result", arguments: { result: "new", matchedCardIds: [], reason: "b" } }
            ]
          };
        }
        if (matchAttempt === 3) {
          return {
            content: "",
            toolCalls: [{ id: "match-3", name: "skip_report_card_changes", arguments: { reason: "wrong tool" } }]
          };
        }
        if (matchAttempt === 4) {
          return matchToolResponse({ result: "matched", matchedCardIds: ["missing-card"], reason: "unknown id" });
        }
        return matchToolResponse({ result: "new", matchedCardIds: [], reason: "报告索引中没有对应卡片" });
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const input = baseInput({
      projectRoot,
      model,
      defaults: stagedDefaults({ maxStructuredCorrectionRounds: 4 })
    });
    input.promptContractVersion = "staged-prompt-v2";
    const result = await runStagedCardPipeline(input);

    const matchRequests = requests.filter((request) => request.stage === "match");
    expect(result.status).toBe("completed");
    expect(matchRequests).toHaveLength(5);
    expect(matchRequests.every((request) => request.toolNames.length === 1)).toBe(true);
    expect(matchRequests.every((request) => request.toolNames[0] === "submit_match_result")).toBe(true);
    expect(matchRequests.every((request) => request.request.toolChoice === "required")).toBe(true);
    expect(
      new Set(
        matchRequests.map(
          (request) => request.request.context.messages.find((message) => message.role === "system")?.content
        )
      ).size
    ).toBe(1);
    expect(matchRequests[1]?.body).toContain("TOOL_CALL_MISSING");
    expect(matchRequests[2]?.body).toContain("TOOL_CALL_COUNT_INVALID");
    expect(matchRequests[3]?.body).toContain("TOOL_NOT_ALLOWED");
    expect(matchRequests[4]?.body).toContain("TOOL_ARGUMENTS_INVALID");
  });

  it("normalizes an omitted matchedCardIds array for an unambiguous new match", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("金光上人")] }) };
      }
      if (request.stage === "match") {
        return {
          content: "",
          toolCalls: [{
            id: "match-new-without-card-ids",
            name: "submit_match_result",
            arguments: {
              result: "new",
              reason: "索引中没有金光上人的同一身份卡片。",
              createCandidateCard: true
            }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model }));

    expect(result.status).toBe("completed");
    expect(requests.filter((request) => request.stage === "match")).toHaveLength(1);
    expect(result.state.candidates[0]).toMatchObject({
      status: "written_new",
      matchedCardIds: [],
      createCandidateCard: true
    });
  });

  it("still corrects an omitted matchedCardIds array for an existing match", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 金光上人\n\n- 身份：金光观修士\n");
    let matchAttempt = 0;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("金光上人")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        matchAttempt += 1;
        const payload = JSON.parse(
          request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
        ) as { indexCards: Array<{ cardId: string }> };
        if (matchAttempt === 1) {
          return {
            content: "",
            toolCalls: [{
              id: "match-existing-without-card-ids",
              name: "submit_match_result",
              arguments: {
                result: "matched",
                reason: "名称与身份一致。",
                createCandidateCard: false
              }
            }]
          };
        }
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "名称与身份一致。"
        });
      }
      if (request.stage === "merge") {
        return {
          content: "",
          toolCalls: [{
            id: "skip-existing-card-update",
            name: "skip_report_card_changes",
            arguments: { reason: "没有新增信息。" }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model }));

    expect(result.status).toBe("completed");
    const matchRequests = requests.filter((request) => request.stage === "match");
    expect(matchRequests).toHaveLength(2);
    expect(matchRequests[1]?.body).toContain("TOOL_ARGUMENTS_INVALID");
  });

  it("switches after three invalid structured responses and gives the new model a fresh repair budget", async () => {
    const projectRoot = await createProjectRoot();
    let activeModel: "primary" | "fallback" = "primary";
    const requestModels: string[] = [];
    const switchEvents: string[] = [];
    const { model, requests } = createModel((request) => {
      requestModels.push(activeModel);
      if (activeModel === "primary") return { content: "not-json" };
      expect(request.stage).toBe("extract");
      return { content: JSON.stringify({ cards: [candidate("新人物")] }) };
    });
    const input = baseInput({ projectRoot, model });
    input.retryModelFallback = {
      createSession: () => ({
        maxSwitchesPerRetrySequence: 1,
        switchModel: (event) => {
          switchEvents.push(event.retryPolicy);
          activeModel = "fallback";
          return true;
        }
      })
    };

    const result = await extractStagedCardArtifact(input);

    expect(result.reused).toBe(false);
    expect(requestModels).toEqual(["primary", "primary", "primary", "fallback"]);
    expect(requests.map((request) => request.stage)).toEqual([
      "extract",
      "repair",
      "repair",
      "extract"
    ]);
    expect(requests.at(-1)?.body).toContain("十章原文专用标记-RAW-NOVEL");
    expect(requests.at(-1)?.body).not.toContain("STAGED_RESPONSE_INVALID_JSON");
    expect(switchEvents).toEqual(["structured_response_correction"]);
  });

  it("switches immediately after an invalid structured response during sensitive recovery", async () => {
    const projectRoot = await createProjectRoot();
    let activeModel: "fallback-one" | "fallback-two" = "fallback-one";
    const requestModels: string[] = [];
    const switchEvents: string[] = [];
    const { model, requests } = createModel((request) => {
      requestModels.push(activeModel);
      if (activeModel === "fallback-one") return { content: "not-json" };
      expect(request.stage).toBe("extract");
      return { content: JSON.stringify({ cards: [candidate("新人物")] }) };
    });
    const input = baseInput({ projectRoot, model });
    input.retryModelFallback = {
      sensitiveRecoveryManifest: () => requests[0]?.request.context.manifest,
      createSession: () => ({
        maxSwitchesPerRetrySequence: 1,
        switchModel: (event) => {
          switchEvents.push(event.retryPolicy);
          activeModel = "fallback-two";
          return true;
        }
      })
    };

    const result = await extractStagedCardArtifact(input);

    expect(result.reused).toBe(false);
    expect(requestModels).toEqual(["fallback-one", "fallback-two"]);
    expect(requests.map((request) => request.stage)).toEqual(["extract", "extract"]);
    expect(switchEvents).toEqual(["structured_response_correction"]);
  });

  it("keeps two tool-call correction rounds during sensitive recovery before switching models", async () => {
    const projectRoot = await createProjectRoot();
    let activeModel: "primary" | "fallback" = "primary";
    const requestModels: string[] = [];
    const switchEvents: string[] = [];
    const { model, requests } = createModel((request) => {
      requestModels.push(activeModel);
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("新人物")] }) };
      }
      if (request.stage === "match" && activeModel === "primary") {
        return { content: "missing tool call" };
      }
      if (request.stage === "match") {
        return matchToolResponse({ result: "new", matchedCardIds: [], reason: "新模型判定为新卡片" });
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const input = baseInput({ projectRoot, model });
    input.retryModelFallback = {
      sensitiveRecoveryManifest: () => requests[0]?.request.context.manifest,
      createSession: () => ({
        maxSwitchesPerRetrySequence: 1,
        switchModel: (event) => {
          switchEvents.push(event.retryPolicy);
          activeModel = "fallback";
          return true;
        }
      })
    };

    const result = await runStagedCardPipeline(input);

    expect(result.status).toBe("completed");
    expect(requestModels.filter((_, index) => requests[index]?.stage === "match")).toEqual([
      "primary",
      "primary",
      "primary",
      "fallback"
    ]);
    const matchRequests = requests.filter((request) => request.stage === "match");
    expect(matchRequests.at(-1)?.body).not.toContain("TOOL_CALL_MISSING");
    expect(switchEvents).toEqual(["tool_call_correction"]);
  });

  it("routes exhausted tool-call corrections to the original sensitive window recovery", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("新人物")] }) };
      }
      if (request.stage === "match") return { content: "missing tool call" };
      throw new Error(`unexpected ${request.stage}`);
    });
    const input = baseInput({ projectRoot, model });
    input.retryModelFallback = {
      sensitiveRecoveryManifest: () => requests[0]?.request.context.manifest,
      createSession: () => ({
        maxSwitchesPerRetrySequence: 0,
        switchModel: () => false
      })
    };

    await expect(runStagedCardPipeline(input)).rejects.toMatchObject({
      code: "STAGED_SENSITIVE_WINDOW_RECOVERY_REQUIRED",
      context: {
        stage: "extract",
        containsRawNovelText: true,
        scope: "raw_window",
        disposition: "recover_window"
      }
    });
    expect(requests.filter((request) => request.stage === "match")).toHaveLength(3);
  });

  it("runs local retrieval in shadow mode while the model still receives the full index", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 角色卡\n\n### 韩立\n\n- 身份：修炼者\n\n### 张铁\n\n- 身份：凡人\n\n### 墨大夫\n\n- 身份：医者\n"
    );
    const savedTraces: Array<{
      selectedCardIds: string[];
      weakLabelMissedCardIds?: string[];
      effectiveSource: string;
    }> = [];
    let matchManifest: StagedCardPipelineModelRequest["context"]["manifest"] | undefined;
    const { model } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "经历", "新经历")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        matchManifest = request.context.manifest;
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string; cardName: string }>;
        };
        expect(payload.indexCards).toHaveLength(3);
        const weakLabelOutsidePool = payload.indexCards.find((card) => card.cardName === "张铁")!;
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [weakLabelOutsidePool.cardId],
          reason: "用于验证影子漏召回观测"
        });
      }
      if (request.stage === "merge") {
        return {
          content: "",
          toolCalls: [{
            id: "shadow-no-change",
            name: "skip_report_card_changes",
            arguments: { reason: "影子模式不改变现有匹配结果" }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const input = baseInput({
      projectRoot,
      model,
      defaults: stagedRetrievalDefaults("shadow", { maxCandidates: 1 })
    });
    input.saveRetrievalTrace = async (trace) => {
      savedTraces.push(trace);
    };

    const result = await runStagedCardPipeline(input);

    expect(result.state.candidates[0]).toMatchObject({
      status: "merged",
      matchIndexSource: "full_index",
      retrievalPolicyHash: expect.any(String)
    });
    expect(matchManifest).toMatchObject({
      retrievalMode: "shadow",
      retrievalSource: "full_index",
      retrievalFullIndexCount: 3,
      retrievalCandidateCount: 1
    });
    expect(savedTraces).toHaveLength(2);
    expect(savedTraces[0]).toMatchObject({
      weakLabelStatus: "pending",
      weakLabelMissedCardIds: undefined
    });
    expect(savedTraces[1]?.selectedCardIds).toHaveLength(1);
    expect(savedTraces[1]).toMatchObject({ weakLabelStatus: "accepted" });
    expect(savedTraces[1]?.weakLabelMissedCardIds).toHaveLength(1);
  });

  it("sends only the guarded retrieval pool to the model in hybrid mode", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 角色卡\n\n### 韩立\n\n- 身份：修炼者\n\n### 张铁\n\n- 身份：凡人\n\n### 墨大夫\n\n- 身份：医者\n"
    );
    const seenMatchCards: string[][] = [];
    const { model } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "经历", "新经历")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string; cardName: string }>;
        };
        seenMatchCards.push(payload.indexCards.map((card) => card.cardName));
        expect(payload.indexCards).toHaveLength(1);
        expect(payload.indexCards[0]?.cardName).toBe("韩立");
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "候选池中的同名卡"
        });
      }
      if (request.stage === "merge") {
        return {
          content: "",
          toolCalls: [{
            id: "hybrid-no-change",
            name: "skip_report_card_changes",
            arguments: { reason: "现有卡片已覆盖" }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const input = baseInput({
      projectRoot,
      model,
      defaults: stagedRetrievalDefaults("hybrid", { maxCandidates: 1 })
    });
    input.saveRetrievalTrace = async () => {
      throw new Error("diagnostic trace disk full");
    };
    input.onRetrievalTraceError = async () => {
      throw new Error("diagnostic logger also unavailable");
    };
    const result = await runStagedCardPipeline(input);

    expect(seenMatchCards).toEqual([["韩立"]]);
    expect(result.state.candidates[0]).toMatchObject({
      status: "merged",
      matchIndexSource: "retrieved_pool",
      retrievalPolicyHash: expect.any(String)
    });
  });

  it("treats an explicit v2 no-relevant-candidates result as a normal no-update outcome", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel((request) => {
      expect(request.stage).toBe("extract");
      return {
        content: JSON.stringify({
          result: "no_relevant_candidates",
          reason: "当前窗口没有符合模板要求的对象。",
          cards: []
        })
      };
    });
    const input = baseInput({ projectRoot, model });
    input.promptContractVersion = "staged-prompt-v2";

    const result = await runStagedCardPipeline(input);

    expect(requests.map((request) => request.stage)).toEqual(["extract"]);
    expect(result.artifact.cards).toEqual([]);
    expect(result.state.candidates).toEqual([]);
    expect(result.coverageOutcome).toBe("no_update");
  });

  it("reviews every v2 candidate against the template and only matches accepted candidates", async () => {
    const projectRoot = await createProjectRoot();
    const candidates = [candidate("空间戒指"), candidate("聚气散"), candidate("边界器物")];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({ result: "candidates_found", cards: candidates })
        };
      }
      if (request.stage === "scope_review") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          data?: { candidate?: { candidateId?: string } };
        };
        const candidateId = payload.data?.candidate?.candidateId;
        const decision = candidateId === "candidate-0001"
          ? "accept"
          : candidateId === "candidate-0002"
            ? "reject_out_of_scope"
            : "uncertain";
        return {
          content: JSON.stringify({
            candidateId,
            decision,
            reason: decision === "accept" ? "属于储物法宝。" : "不允许进入正式报告。",
            ...(decision === "reject_out_of_scope" ? { suggestedTemplateId: "template-pill" } : {})
          })
        };
      }
      if (request.stage === "match") {
        return matchToolResponse({
          result: "new",
          matchedCardIds: [],
          reason: "正式报告中尚无该法宝。"
        });
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const input = baseInput({
      projectRoot,
      model,
      batching: { candidateScreeningBatchSize: 1, mergeBatchSize: 1 }
    });
    input.promptContractVersion = "staged-prompt-v2";

    const result = await runStagedCardPipeline(input);
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");

    expect(requests.map((request) => request.stage)).toEqual([
      "extract",
      "scope_review",
      "scope_review",
      "scope_review",
      "scope_review",
      "match"
    ]);
    expect(result.state.candidates).toMatchObject([
      { candidateId: "candidate-0001", status: "written_new", scopeReview: { result: "accepted" } },
      {
        candidateId: "candidate-0002",
        status: "rejected_out_of_scope",
        scopeReview: { result: "rejected_out_of_scope", suggestedTemplateId: "template-pill" }
      },
      { candidateId: "candidate-0003", status: "scope_uncertain", scopeReview: { result: "uncertain" } }
    ]);
    expect(report).toContain("### 空间戒指");
    expect(report).not.toContain("聚气散");
    expect(report).not.toContain("边界器物");
  });

  it("retries an uncertain scope review and accepts a later decisive result", async () => {
    const projectRoot = await createProjectRoot();
    let scopeAttempt = 0;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            result: "candidates_found",
            cards: [candidate("空间戒指")]
          })
        };
      }
      if (request.stage === "scope_review") {
        scopeAttempt += 1;
        expect(request.context.manifest.scopeReviewAttempt).toBe(scopeAttempt);
        return {
          content: JSON.stringify({
            candidateId: "candidate-0001",
            decision: scopeAttempt === 1 ? "uncertain" : "accept",
            reason: scopeAttempt === 1 ? "首次证据判断不充分。" : "独立复审确认属于当前模板。"
          })
        };
      }
      if (request.stage === "match") {
        return matchToolResponse({
          result: "new",
          matchedCardIds: [],
          reason: "正式索引中尚无该对象。"
        });
      }
      return responseWithSummaries(request);
    });
    const input = baseInput({ projectRoot, model });
    input.promptContractVersion = "staged-prompt-v2";

    const result = await runStagedCardPipeline(input);

    expect(scopeAttempt).toBe(2);
    expect(requests.map((request) => request.stage)).toEqual([
      "extract",
      "scope_review",
      "scope_review",
      "match"
    ]);
    expect(result.state.candidates[0]).toMatchObject({
      status: "written_new",
      scopeReview: { result: "accepted" }
    });
  });

  it("skips only the candidate when a v2 scope review hits sensitive input", async () => {
    const projectRoot = await createProjectRoot();
    const sensitiveError = new Error("provider sensitive-input rejection");
    const decisions: Array<{ action: string; candidateId?: string; scope?: string }> = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            result: "candidates_found",
            cards: [candidate("敏感候选"), candidate("安全候选")]
          })
        };
      }
      if (request.stage === "scope_review") {
        if (request.context.manifest.candidateId === "candidate-0001") {
          expect(request.context.manifest.containsRawNovelText).toBe(false);
          throw sensitiveError;
        }
        return {
          content: JSON.stringify({
            candidateId: "candidate-0002",
            decision: "accept",
            reason: "符合当前模板。"
          })
        };
      }
      if (request.stage === "match") {
        return matchToolResponse({
          result: "new",
          matchedCardIds: [],
          reason: "正式索引中尚无该对象。"
        });
      }
      return responseWithSummaries(request);
    });
    const input = baseInput({ projectRoot, model });
    input.promptContractVersion = "staged-prompt-v2";
    input.sensitiveInput = {
      isSensitiveFailure: (error) => error === sensitiveError,
      onDecision(decision) {
        decisions.push({
          action: decision.action,
          candidateId: decision.context.candidateId,
          scope: decision.context.scope
        });
      }
    };
    const result = await runStagedCardPipeline(input);

    expect(requests.map((request) => request.stage)).toEqual([
      "extract",
      "scope_review",
      "scope_review",
      "match"
    ]);
    expect(decisions).toEqual([{
      action: "skip_candidate",
      candidateId: "candidate-0001",
      scope: "candidate_artifact"
    }]);
    expect(result.state.candidates).toMatchObject([
      { candidateId: "candidate-0001", status: "skipped_sensitive" },
      { candidateId: "candidate-0002", status: "written_new" }
    ]);
  });

  it("keeps all-rejected v2 scope review as no-update and rejects stale review hashes", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            result: "candidates_found",
            cards: [candidate("聚气散")]
          })
        };
      }
      if (request.stage === "scope_review") {
        return {
          content: JSON.stringify({
            candidateId: "candidate-0001",
            decision: "reject_out_of_scope",
            reason: "候选本体属于丹药。"
          })
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const input = baseInput({ projectRoot, model });
    input.promptContractVersion = "staged-prompt-v2";

    const result = await runStagedCardPipeline(input);
    expect(result.coverageOutcome).toBe("no_update");
    expect(requests.map((request) => request.stage)).toEqual(["extract", "scope_review"]);

    const store = createStagedCardArtifactStore({ projectRoot });
    const state = await store.loadState(pipelineArtifactKey());
    state!.candidates[0]!.scopeReview!.candidateHash = "stale-candidate-hash";
    await store.saveState(state!);

    await expect(reviewStagedCardCandidateScopes(input)).rejects.toMatchObject({
      code: "STAGED_INTERMEDIATE_IDENTITY_CONFLICT"
    });
    expect(requests.map((request) => request.stage)).toEqual(["extract", "scope_review"]);
  });

  it("repairs a scope review that returns a decision for the wrong candidate", async () => {
    const projectRoot = await createProjectRoot();
    let scopeAttempt = 0;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            result: "candidates_found",
            cards: [candidate("空间戒指")]
          })
        };
      }
      if (request.stage === "scope_review") {
        scopeAttempt += 1;
        return {
          content: JSON.stringify({
            candidateId: "candidate-wrong",
            decision: "accept",
            reason: "错误候选。"
          })
        };
      }
      if (request.stage === "repair") {
        expect(request.context.manifest.candidateId).toBe("candidate-0001");
        expect(request.context.manifest.validationErrors).toEqual([
          expect.stringContaining("unexpected candidateId")
        ]);
        return {
          content: JSON.stringify({
            candidateId: "candidate-0001",
            decision: "reject_out_of_scope",
            reason: "候选不符合当前模板。"
          })
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const input = baseInput({ projectRoot, model });
    input.promptContractVersion = "staged-prompt-v2";

    const result = await runStagedCardPipeline(input);

    expect(scopeAttempt).toBe(1);
    expect(requests.map((request) => request.stage)).toEqual([
      "extract",
      "scope_review",
      "repair"
    ]);
    expect(result.state.candidates[0]).toMatchObject({
      status: "rejected_out_of_scope",
      scopeReview: { result: "rejected_out_of_scope" }
    });
    expect(result.coverageOutcome).toBe("no_update");
  });

  it("fails closed when a v2 state has advanced beyond scope review without an accepted decision", async () => {
    const projectRoot = await createProjectRoot();
    const first = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            result: "candidates_found",
            cards: [candidate("空间戒指")]
          })
        };
      }
      if (request.stage === "scope_review") {
        return {
          content: JSON.stringify({
            candidateId: "candidate-0001",
            decision: "accept",
            reason: "属于当前模板。"
          })
        };
      }
      if (request.stage === "match") {
        return matchToolResponse({
          result: "new",
          matchedCardIds: [],
          reason: "正式索引中尚无该对象。"
        });
      }
      return responseWithSummaries(request);
    });
    const input = baseInput({ projectRoot, model: first.model });
    input.promptContractVersion = "staged-prompt-v2";
    await runStagedCardPipeline(input);

    const store = createStagedCardArtifactStore({ projectRoot });
    const state = await store.loadState(pipelineArtifactKey());
    expect(state).toBeDefined();
    state!.candidates[0]!.status = "matched_new";
    state!.candidates[0]!.matchedCardIds = [];
    state!.candidates[0]!.createCandidateCard = true;
    delete state!.candidates[0]!.scopeReview;
    await store.saveState(state!);

    const resumed = createModel((request) => {
      throw new Error(`${request.stage} must not run for an unreviewed advanced v2 state`);
    });
    const resumedInput = baseInput({ projectRoot, model: resumed.model });
    resumedInput.promptContractVersion = "staged-prompt-v2";

    await expect(runStagedCardPipeline(resumedInput)).rejects.toMatchObject({
      code: "STAGED_INTERMEDIATE_IDENTITY_CONFLICT"
    });
    expect(resumed.requests).toEqual([]);
  });

  it("finalizes shadow weak labels only after merge acceptance and marks rejected rounds separately", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 丹药报告\n\n### 补元丹\n\n- 功效：补气\n\n### 清心丹\n\n- 功效：静心\n"
    );
    const savedTraces: CardRetrievalTrace[] = [];
    let mergeRound = 0;
    const { model } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("化清丹", "功效", "解除异常状态")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        indexCards?: Array<{ cardId: string }>;
        matchedCards?: Array<{ cardId: string }>;
      };
      if (request.stage === "match") {
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards![0]!.cardId],
          reason: "先交给合并阶段复核"
        });
      }
      mergeRound += 1;
      if (mergeRound === 1) {
        return {
          content: "",
          toolCalls: [{
            id: "shadow-reject",
            name: "reject_report_card_match",
            arguments: {
              rejectedCardIds: [payload.matchedCards![0]!.cardId],
              reason: "不是同一种丹药"
            }
          }]
        };
      }
      return {
        content: "",
        toolCalls: [{
          id: "shadow-accept",
          name: "skip_report_card_changes",
          arguments: { reason: "匹配成立但没有新事实" }
        }]
      };
    });
    const input = baseInput({
      projectRoot,
      model,
      defaults: stagedRetrievalDefaults("shadow", { minCandidates: 1, maxCandidates: 1 })
    });
    input.saveRetrievalTrace = async (trace) => {
      savedTraces.push(trace);
    };

    const result = await runStagedCardPipeline(input);

    expect(result.state.candidates[0]?.status).toBe("merged");
    expect(savedTraces.map((trace) => trace.weakLabelStatus)).toEqual([
      "pending",
      "rejected",
      "pending",
      "accepted"
    ]);
    expect(savedTraces[1]?.weakLabelRejectedCardIds).toHaveLength(1);
    expect(savedTraces[1]?.weakLabelCardIds).toBeUndefined();
    expect(savedTraces[3]?.weakLabelCardIds).toHaveLength(1);
  });

  it("recovers a pending shadow trace after a merge checkpoint interruption", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：修炼者\n");
    const defaults = stagedRetrievalDefaults("shadow", { minCandidates: 1, maxCandidates: 1 });
    const first = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "经历", "新经历")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "同一人物"
        });
      }
      return {
        content: "",
        toolCalls: [{
          id: "shadow-recovery-skip",
          name: "skip_report_card_changes",
          arguments: { reason: "没有新增事实" }
        }]
      };
    });
    const durableStore = createStagedCardArtifactStore({
      projectRoot,
      intermediateDirectoryName: defaults.intermediateDirectoryName,
      summaryMaxChars: defaults.summaryMaxChars
    });
    const interrupted = baseInput({ projectRoot, model: first.model, defaults });
    interrupted.artifactStore = failOneStateCheckpoint(
      durableStore,
      (state) => state.candidates[0]?.status === "related_cards_processed",
      "simulated shadow merge checkpoint interruption"
    );

    await expect(runStagedCardPipeline(interrupted)).rejects.toThrow(
      "simulated shadow merge checkpoint interruption"
    );
    const relativeTracePath = toStagedCardRetrievalTraceRelativePath(
      "job-1",
      "591-600",
      "character-card",
      "candidate-0001"
    );
    const tracePath = path.join(projectRoot, ...relativeTracePath.split("/"));
    expect(JSON.parse(await readFile(tracePath, "utf8"))).toMatchObject({
      weakLabelStatus: "pending"
    });

    const recoveredModel = createModel(() => {
      throw new Error("recovery must consume the durable merge receipt without another model call");
    });
    const recovered = baseInput({ projectRoot, model: recoveredModel.model, defaults });
    recovered.artifactStore = durableStore;
    const result = await runStagedCardPipeline(recovered);

    expect(result.state.candidates[0]?.status).toBe("merged");
    expect(recoveredModel.requests).toHaveLength(0);
    expect(JSON.parse(await readFile(tracePath, "utf8"))).toMatchObject({
      weakLabelStatus: "accepted",
      weakLabelCardIds: [expect.any(String)]
    });
  });

  it("uses the report retrieval profile instead of layering it over the template profile", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：修炼者\n");
    const observedPools: Array<{ minCandidates: number; maxCandidates: number }> = [];
    const { model } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "经历", "新经历")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "验证报告级检索策略优先"
        });
      }
      if (request.stage === "merge") {
        return {
          content: "",
          toolCalls: [{
            id: "profile-precedence-no-change",
            name: "skip_report_card_changes",
            arguments: { reason: "无需变化" }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const defaults = stagedRetrievalDefaults("hybrid", {
      minCandidates: 1,
      maxCandidates: 30
    });
    const reportIdentity = toReportCardIndexIdentity(
      "reports/[报告]角色卡.md",
      "[报告]角色卡.md"
    );
    defaults.cardRetrieval.profileOverrides = {
      "character-card": { pool: { minCandidates: 20 } },
      [reportIdentity]: { pool: { maxCandidates: 10 } }
    };
    const input = baseInput({ projectRoot, model, defaults });
    input.retrievalEngine = {
      async retrieve({ documents, policy }) {
        observedPools.push({
          minCandidates: policy.pool.minCandidates,
          maxCandidates: policy.pool.maxCandidates
        });
        return {
          available: true,
          candidates: documents.map((document) => ({ cardId: document.cardId, score: 1 })),
          channelResults: [{
            channel: "test",
            cardIds: documents.map((document) => document.cardId),
            ranks: documents.map((_, index) => index + 1)
          }]
        };
      }
    };

    await expect(runStagedCardPipeline(input)).resolves.toMatchObject({ status: "completed" });

    expect(observedPools).toEqual([{ minCandidates: 1, maxCandidates: 10 }]);
  });

  it("falls back explicitly to the full index when retrieval documents cannot be rebuilt", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 角色卡\n\n### 韩立\n\n- 身份：修炼者\n\n### 张铁\n\n- 身份：凡人\n"
    );
    let matchManifest: StagedCardPipelineModelRequest["context"]["manifest"] | undefined;
    const { model } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "经历", "新经历")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        matchManifest = request.context.manifest;
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        expect(payload.indexCards).toHaveLength(2);
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "检索不可用时沿用完整索引"
        });
      }
      return {
        content: "",
        toolCalls: [{
          id: "fallback-no-change",
          name: "skip_report_card_changes",
          arguments: { reason: "无需变化" }
        }]
      };
    });
    const input = baseInput({
      projectRoot,
      model,
      defaults: stagedRetrievalDefaults("hybrid", { maxCandidates: 1 })
    });
    input.retrievalDocumentAdapter = {
      lexicalText() {
        throw new Error("simulated retrieval document failure");
      }
    };

    const result = await runStagedCardPipeline(input);

    expect(matchManifest).toMatchObject({
      retrievalMode: "hybrid",
      retrievalSource: "full_index",
      retrievalFallbackReason: "retrieval_unavailable",
      retrievalFullIndexCount: 2,
      retrievalCandidateCount: 0
    });
    expect(result.state.candidates[0]).toMatchObject({
      status: "merged",
      matchIndexSource: "full_index"
    });
  });

  it("keeps all small matched cards in one merge context and updates only changed-card summaries", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n\n### 化身\n\n- 身份：旧化身\n");
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") {
        return responseWithSummaries(request);
      }
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as { indexCards: Array<{ cardId: string }> };
        return matchToolResponse({
          result: "uncertain",
          matchedCardIds: payload.indexCards.map((card) => card.cardId),
          reason: "two related cards"
        });
      }
      if (request.stage === "merge") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          candidate: { cardMarkdown: string };
          matchedCards: Array<{ cardId: string; cardName: string }>;
        };
        expect(payload.matchedCards).toHaveLength(2);
        const changed = payload.matchedCards.find((card) => card.cardName === "韩立")!;
        return {
          content: "",
          toolCalls: [
            {
              id: "whole-multi",
              name: "apply_whole_card_changes",
              arguments: {
                changes: [
                  {
                    targetCardId: changed.cardId,
                    content: payload.candidate.cardMarkdown,
                    summary: "韩立的重评摘要。"
                  }
                ]
              }
            }
          ]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model }));

    const unchanged = result.index.cards.find((card) => card.cardName === "化身");
    const changed = result.index.cards.find((card) => card.cardName === "韩立");
    expect(changed?.summary).toBe("韩立的重评摘要。");
    expect(unchanged?.summary).toBe("化身 的最新摘要。");
    const mergeRequest = requests.find((request) => request.stage === "merge");
    expect(mergeRequest?.toolNames).toEqual(["apply_whole_card_changes", "skip_report_card_changes", "reject_report_card_match"]);
    expect(mergeRequest?.body).not.toContain("十章原文专用标记-RAW-NOVEL");
  });

  it("rejects relation-only matching as authorization to update an old card", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 灵植报告\n\n### 灵谷\n\n- 状态：正常\n");
    const incoming = candidate("无名杂草", "影响", "侵入灵谷并危害既有灵植");
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [incoming] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(
          request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
        ) as {
          indexCards: Array<{ cardId: string }>;
        };
        const correctionText = request.context.messages.map((message) => message.content).join("\n");
        if (correctionText.includes("createCandidateCard must be true only for a new match result")) {
          return matchToolResponse({
            result: "new",
            matchedCardIds: [],
            createCandidateCard: true,
            reason: "杂草与灵谷不是同一实体，应只新建杂草自身。"
          });
        }
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          createCandidateCard: true,
          reason: "候选自身应独立成卡，同时会影响灵谷。"
        });
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model }));

    expect(requests.filter((request) => request.stage === "match")).toHaveLength(2);
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(0);
    expect(result.coverageOutcome).toBe("written");
    expect(result.state.candidates[0]).toMatchObject({
      status: "written_new",
      createCandidateCard: true,
      matchedCardIds: []
    });
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    expect(report).toContain("### 灵谷\n\n- 状态：正常");
    expect(report).toContain("### 无名杂草\n\n- 影响：侵入灵谷并危害既有灵植");
  });

  it("requires a second semantic decision before excluding an exact-name card", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 地点报告\n\n### 东浮\n\n- 定位：对外商贸市镇\n");
    const incoming = candidate("东浮", "商业", "西街店铺售卖金乌丸");
    let mergeAttempt = 0;
    const parameterErrors: Array<{ message: string; kind: string }> = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") return { content: JSON.stringify({ cards: [incoming] }) };
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "标题和核心对象一致"
        });
      }
      mergeAttempt += 1;
      const originalPayload = JSON.parse(
        request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
      ) as { matchedCards: Array<{ cardId: string }> };
      const targetCardId = originalPayload.matchedCards[0]!.cardId;
      if (mergeAttempt === 1) {
        return {
          content: "",
          toolCalls: [{
            id: "reject-exact-name-once",
            name: "reject_report_card_match",
            arguments: {
              rejectedCardIds: [targetCardId],
              reason: "局部内容集中在西街店铺，误认为不是城镇"
            }
          }]
        };
      }
      expect(request.context.messages.map((message) => message.content).join("\n"))
        .toContain("同名正式卡的拒绝需要再次确认");
      return {
        content: "",
        toolCalls: [{
          id: "merge-after-confirmation",
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId,
              content: "### 东浮\n\n- 定位：对外商贸市镇\n- 商业：西街店铺售卖金乌丸\n",
              summary: "东浮是对外商贸市镇，西街店铺售卖金乌丸。"
            }]
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model });
    input.onMergeToolParameterError = async (event) => {
      parameterErrors.push({ message: event.errorMessage, kind: event.correctionKind });
    };

    const result = await runStagedCardPipeline(input);

    expect(requests.filter((request) => request.stage === "match")).toHaveLength(1);
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(2);
    expect(parameterErrors).toHaveLength(1);
    expect(parameterErrors[0]?.kind).toBe("exact_name_identity_confirmation");
    expect(result.state.candidates[0]).toMatchObject({ status: "merged" });
    expect(result.state.candidates[0]).not.toHaveProperty("rejectedCardIds");
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8"))
      .toContain("- 商业：西街店铺售卖金乌丸");
  });

  it("accepts an exact-name rejection after the model explicitly confirms it", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色报告\n\n### 小白\n\n- 类型：灵兽\n");
    const incoming = candidate("小白", "类型", "同名修士");
    let mergeAttempt = 0;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") return { content: JSON.stringify({ cards: [incoming] }) };
      if (request.stage === "index") return responseWithSummaries(request);
      const originalPayload = JSON.parse(
        request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
      ) as {
        indexCards?: Array<{ cardId: string }>;
        matchedCards?: Array<{ cardId: string }>;
      };
      if (request.stage === "match") {
        if (originalPayload.indexCards!.length === 0) {
          return matchToolResponse({
            result: "new",
            matchedCardIds: [],
            createCandidateCard: true,
            reason: "同名异物已排除"
          });
        }
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [originalPayload.indexCards![0]!.cardId],
          reason: "初步同名匹配"
        });
      }
      mergeAttempt += 1;
      return {
        content: "",
        toolCalls: [{
          id: `confirmed-exact-name-rejection-${mergeAttempt}`,
          name: "reject_report_card_match",
          arguments: {
            rejectedCardIds: [originalPayload.matchedCards![0]!.cardId],
            ...(mergeAttempt === 1
              ? {}
              : {
                  identityDecisions: [{
                    targetCardId: originalPayload.matchedCards![0]!.cardId,
                    relation: "different_core_entity"
                  }]
                }),
            reason: "已核对整卡：一个是灵兽，一个是修士，确属同名异物"
          }
        }]
      };
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model }));

    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(2);
    expect(requests.filter((request) => request.stage === "match")).toHaveLength(2);
    expect(result.state.candidates[0]).toMatchObject({
      status: "written_new",
      matchRejectionCount: 1,
      rejectedCardIds: [expect.any(String)]
    });
  });

  it("does not exclude an exact-name card when structured confirmation says it is the same core entity", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色报告\n\n### 阿鬼\n\n- 身份：村中少年\n");
    const incoming = candidate("阿鬼", "身份", "村中少年");
    let matchAttempt = 0;
    let mergeAttempt = 0;
    const parameterErrors: string[] = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") return { content: JSON.stringify({ cards: [incoming] }) };
      if (request.stage === "index") return responseWithSummaries(request);
      const originalPayload = JSON.parse(
        request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
      ) as {
        indexCards?: Array<{ cardId: string }>;
        matchedCards?: Array<{ cardId: string }>;
      };
      if (request.stage === "match") {
        matchAttempt += 1;
        if (matchAttempt > 1) {
          return matchToolResponse({
            result: "new",
            matchedCardIds: [],
            createCandidateCard: true,
            reason: "错误排除同名卡后试图新建阿鬼。"
          });
        }
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [originalPayload.indexCards![0]!.cardId],
          reason: "标题和核心实体一致。"
        });
      }

      mergeAttempt += 1;
      const targetCardId = originalPayload.matchedCards![0]!.cardId;
      if (mergeAttempt <= 2) {
        return {
          content: "",
          toolCalls: [{
            id: `reject-same-entity-${mergeAttempt}`,
            name: "reject_report_card_match",
            arguments: {
              rejectedCardIds: [targetCardId],
              ...(mergeAttempt === 1
                ? {}
                : {
                    identityDecisions: [{
                      targetCardId,
                      relation: "same_core_entity"
                    }]
                  }),
              reason: mergeAttempt === 1
                ? "先拒绝后复核。"
                : "复核后承认候选与正式卡是同一个阿鬼，且没有新内容。"
            }
          }]
        };
      }
      expect(request.context.messages.map((message) => message.content).join("\n"))
        .toContain("skip_report_card_changes");
      return {
        content: "",
        toolCalls: [{
          id: "skip-same-entity",
          name: "skip_report_card_changes",
          arguments: { reason: "候选与正式卡是同一个阿鬼，且没有新内容。" }
        }]
      };
    });
    const input = baseInput({ projectRoot, model });
    input.onMergeToolParameterError = (event) => {
      parameterErrors.push(event.errorMessage);
    };

    const result = await runStagedCardPipeline(input);

    expect(result.status).toBe("completed");
    expect(result.coverageOutcome).toBe("no_update");
    expect(matchAttempt).toBe(1);
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(3);
    expect(parameterErrors).toHaveLength(2);
    expect(parameterErrors[1]).toContain("different_core_entity");
    expect(result.state.candidates[0]).toMatchObject({ status: "merged" });
    expect(result.state.candidates[0]).not.toHaveProperty("rejectedCardIds");
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    expect(report.match(/^### 阿鬼$/gmu)).toHaveLength(1);
  });

  it("rematches without a rejected target and creates the candidate when no match remains", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 丹药报告\n\n### 补元丹\n\n- 功效：补充元气\n");
    const incoming = candidate("化清丹", "功效", "解除特定异常状态");
    let matchAttempt = 0;
    const seenMatchIndexes: string[][] = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [incoming] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        matchAttempt += 1;
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        seenMatchIndexes.push(payload.indexCards.map((card) => card.cardId));
        if (matchAttempt === 1) {
          return matchToolResponse({
            result: "matched",
            matchedCardIds: [payload.indexCards[0]!.cardId],
            reason: "初次误认为是同一种丹药。"
          });
        }
        expect(payload.indexCards).toEqual([]);
        return matchToolResponse({
          result: "new",
          matchedCardIds: [],
          createCandidateCard: true,
          reason: "排除错配后没有其他候选。"
        });
      }
      if (request.stage === "merge") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          matchedCards: Array<{ cardId: string }>;
        };
        return {
          content: "",
          toolCalls: [{
            id: "reject-wrong-match",
            name: "reject_report_card_match",
            arguments: {
              rejectedCardIds: [payload.matchedCards[0]!.cardId],
              reason: "化清丹与补元丹是不同丹药，不能合并。"
            }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model }));

    expect(requests.filter((request) => request.stage === "match")).toHaveLength(2);
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(1);
    expect(seenMatchIndexes[0]).toHaveLength(1);
    expect(seenMatchIndexes[1]).toEqual([]);
    expect(result.state.candidates[0]).toMatchObject({
      status: "written_new",
      createCandidateCard: true,
      rejectedCardIds: [seenMatchIndexes[0]![0]]
    });
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    expect(report).toContain("### 补元丹\n\n- 功效：补充元气");
    expect(report).toContain("### 化清丹\n\n- 功效：解除特定异常状态");
  });

  it("reruns hybrid retrieval after merge rejection and excludes the rejected target in every channel", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 丹药报告\n\n### 补元丹\n\n- 功效：补气\n\n### 清心丹\n\n- 功效：静心\n"
    );
    const incoming = candidate("化清丹", "功效", "解除异常状态");
    const matchPools: string[][] = [];
    const traces: Array<{ selectedCardIds: string[]; excludedCardIds: string[] }> = [];
    let mergeAttempt = 0;
    const { model } = createModel((request) => {
      if (request.stage === "extract") return { content: JSON.stringify({ cards: [incoming] }) };
      if (request.stage === "index") return responseWithSummaries(request);
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        indexCards?: Array<{ cardId: string }>;
        matchedCards?: Array<{ cardId: string }>;
      };
      if (request.stage === "match") {
        const ids = payload.indexCards!.map((card) => card.cardId);
        matchPools.push(ids);
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [ids[0]!],
          reason: "测试候选池逐轮排除"
        });
      }
      mergeAttempt += 1;
      if (mergeAttempt === 1) {
        return {
          content: "",
          toolCalls: [{
            id: "hybrid-reject-first",
            name: "reject_report_card_match",
            arguments: {
              rejectedCardIds: [payload.matchedCards![0]!.cardId],
              reason: "第一个候选不是同一种丹药"
            }
          }]
        };
      }
      return {
        content: "",
        toolCalls: [{
          id: "hybrid-second-no-change",
          name: "skip_report_card_changes",
          arguments: { reason: "第二个候选无需补充" }
        }]
      };
    });
    const input = baseInput({
      projectRoot,
      model,
      defaults: stagedRetrievalDefaults("hybrid", { maxCandidates: 1 })
    });
    input.retrievalEngine = {
      async retrieve({ documents, query }) {
        const visibleDocuments = documents.filter(
          (document) => !query.excludedCardIds.includes(document.cardId)
        );
        return {
          available: true,
          candidates: visibleDocuments.map((document, index) => ({
            cardId: document.cardId,
            score: 1 - index * 0.1
          })),
          channelResults: [{
            channel: "semantic",
            cardIds: visibleDocuments.map((document) => document.cardId),
            ranks: visibleDocuments.map((_, index) => index + 1)
          }]
        };
      }
    };
    input.saveRetrievalTrace = async (trace) => {
      traces.push(trace);
    };

    const result = await runStagedCardPipeline(input);

    expect(matchPools).toHaveLength(2);
    expect(matchPools[0]).toHaveLength(1);
    expect(matchPools[1]).toHaveLength(1);
    expect(matchPools[1]?.[0]).not.toBe(matchPools[0]?.[0]);
    expect(traces).toHaveLength(2);
    expect(traces[1]?.excludedCardIds).toEqual([matchPools[0]![0]]);
    expect(result.state.candidates[0]).toMatchObject({
      status: "merged",
      matchRejectionCount: 1,
      rejectedCardIds: [matchPools[0]![0]],
      matchIndexSource: "retrieved_pool"
    });
  });

  it("stops with a typed failure after the configured number of match rejections", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 丹药报告\n\n### 补元丹\n\n- 功效：补气\n\n### 清心丹\n\n- 功效：静心\n");
    const incoming = candidate("化清丹", "功效", "解除异常状态");
    let matchCount = 0;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") return { content: JSON.stringify({ cards: [incoming] }) };
      if (request.stage === "index") return responseWithSummaries(request);
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        indexCards?: Array<{ cardId: string }>;
        matchedCards?: Array<{ cardId: string }>;
      };
      if (request.stage === "match") {
        matchCount += 1;
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards![0]!.cardId],
          reason: `第 ${matchCount} 次错误候选`
        });
      }
      return {
        content: "",
        toolCalls: [{
          id: `reject-${matchCount}`,
          name: "reject_report_card_match",
          arguments: {
            rejectedCardIds: [payload.matchedCards![0]!.cardId],
            reason: "不是同一种丹药"
          }
        }]
      };
    });

    await expect(
      runStagedCardPipeline(baseInput({
        projectRoot,
        model,
        defaults: stagedDefaults({ maxMatchRejectionRounds: 1 })
      }))
    ).rejects.toMatchObject({ code: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED" });
    expect(requests.filter((request) => request.stage === "match")).toHaveLength(2);
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(2);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8"))
      .not.toContain("### 化清丹");
  });

  it("safely reopens one legacy rejection-limit checkpoint and retries its exact-name card", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 地点报告\n\n### 东浮\n\n- 定位：商贸市镇\n\n### 山脚灵田带\n\n- 去向：灵谷销往东浮\n"
    );
    const incoming = candidate("东浮", "商业", "西街店铺售卖金乌丸");
    const defaults = stagedDefaults({ maxMatchRejectionRounds: 1 });
    const durableStore = createStagedCardArtifactStore({
      projectRoot,
      intermediateDirectoryName: defaults.intermediateDirectoryName,
      summaryMaxChars: defaults.summaryMaxChars
    });
    let firstMatchRound = 0;
    const first = createModel((request) => {
      if (request.stage === "extract") return { content: JSON.stringify({ cards: [incoming] }) };
      if (request.stage === "index") return responseWithSummaries(request);
      const payload = JSON.parse(
        request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
      ) as {
        indexCards?: Array<{ cardId: string; cardName: string }>;
        matchedCards?: Array<{ cardId: string }>;
      };
      if (request.stage === "match") {
        firstMatchRound += 1;
        const targetName = firstMatchRound === 1 ? "山脚灵田带" : "东浮";
        const target = payload.indexCards!.find((card) => card.cardName === targetName)!;
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [target.cardId],
          reason: `旧流程第 ${firstMatchRound} 轮匹配`
        });
      }
      return {
        content: "",
        toolCalls: [{
          id: `legacy-reject-${firstMatchRound}`,
          name: "reject_report_card_match",
          arguments: {
            rejectedCardIds: [payload.matchedCards![0]!.cardId],
            ...(firstMatchRound === 1
              ? {}
              : {
                  identityDecisions: [{
                    targetCardId: payload.matchedCards![0]!.cardId,
                    relation: "different_core_entity"
                  }]
                }),
            reason: firstMatchRound === 1 ? "只是销售关系" : "将核心对象误认为店铺"
          }
        }]
      };
    });
    const firstInput = baseInput({ projectRoot, model: first.model, defaults });
    firstInput.artifactStore = durableStore;

    await expect(runStagedCardPipeline(firstInput)).rejects.toMatchObject({
      code: "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"
    });
    const failed = await durableStore.loadState(pipelineArtifactKey());
    const wrongCardId = failed!.candidates[0]!.rejectedCardIds![0]!;
    const exactCardId = failed!.candidates[0]!.matchedCardIds![0]!;
    expect(failed!.candidates[0]).toMatchObject({
      status: "failed",
      resumeStatus: "merging_whole_card",
      rejectedCardIds: [wrongCardId],
      matchedCardIds: [exactCardId]
    });

    const recoveredPools: Array<Array<{ cardId: string; cardName: string }>> = [];
    const recoveredModel = createModel((request) => {
      if (request.stage === "index") return responseWithSummaries(request);
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        indexCards?: Array<{ cardId: string; cardName: string }>;
      };
      if (request.stage === "match") {
        recoveredPools.push(payload.indexCards!);
        const exact = payload.indexCards!.find((card) => card.cardName === "东浮")!;
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [exact.cardId],
          reason: "恢复后重新核对同名核心对象"
        });
      }
      if (request.stage === "merge") {
        return {
          content: "",
          toolCalls: [{
            id: "legacy-recovery-skip",
            name: "skip_report_card_changes",
            arguments: { reason: "现有卡已经覆盖该事实" }
          }]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });
    const recoveredInput = baseInput({ projectRoot, model: recoveredModel.model, defaults });
    recoveredInput.artifactStore = durableStore;

    const result = await runStagedCardPipeline(recoveredInput);

    expect(recoveredPools).toHaveLength(1);
    expect(recoveredPools[0]!.map((card) => card.cardId)).toContain(exactCardId);
    expect(recoveredPools[0]!.map((card) => card.cardId)).not.toContain(wrongCardId);
    expect(result.state.candidates[0]).toMatchObject({
      status: "merged",
      matchRejectionCount: 0,
      matchRejectionLimitRecoveryCount: 1,
      rejectedCardIds: [wrongCardId],
      matchedCardIds: [exactCardId]
    });
  });

  it("repairs a mismatched whole-card title and then a summary above the hard limit", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    let mergeAttempt = 0;
    const parameterErrors: Array<{ errorCode: string; errorMessage: string; parameterRules: Record<string, unknown> }> = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "same"
        });
      }

      mergeAttempt += 1;
      const payload = JSON.parse(
        request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
      ) as { matchedCards: Array<{ cardId: string }> };
      return {
        content: "",
        toolCalls: [{
          id: `merge-title-${mergeAttempt}`,
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId: payload.matchedCards[0]!.cardId,
              content: mergeAttempt === 1
                ? "### 王林\n\n- 身份：错误标题。\n"
                : "### 韩立\n\n- 身份：新身份。\n",
              summary: mergeAttempt === 2 ? "长".repeat(301) : "韩立身份已更新。"
            }]
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model });
    input.onMergeToolParameterError = async (event) => {
      parameterErrors.push(event);
    };

    const result = await runStagedCardPipeline(input);

    expect(result.status).toBe("completed");
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(3);
    expect(parameterErrors.map((event) => event.errorCode)).toEqual([
      "INVALID_CARD_CONTENT",
      "INVALID_ARGUMENTS"
    ]);
    expect(parameterErrors[0]?.errorMessage).toContain("INVALID_CARD_TITLE");
    expect(parameterErrors[1]?.errorMessage).toContain("summary must not exceed 300");
    expect(JSON.stringify(parameterErrors[1]?.parameterRules)).toContain("应控制在 200 个 Unicode 字符以内");
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toContain(
      "- 身份：新身份。"
    );
  });

  it("corrects duplicate field changes and mismatched summary coverage within the same window", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    const defaults = stagedDefaults({
      modelInteractionMaxChars: 500_000,
      wholeCardMergeMaxChars: 500
    });
    let mergeAttempt = 0;
    const parameterErrors: Array<{
      errorCode: string;
      errorMessage: string;
      willRetry: boolean;
    }> = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "same"
        });
      }

      mergeAttempt += 1;
      const payload = JSON.parse(
        request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
      ) as {
        matchedCards: Array<{ cardId: string }>;
        currentBatch: { batchId: string; fields: Array<{ fieldId: string; fieldName: string }> };
      };
      const targetCardId = payload.matchedCards[0]!.cardId;
      const field = payload.currentBatch.fields[0]!;
      const change = {
        targetCardId,
        fieldId: field.fieldId,
        content: `- ${field.fieldName}：新身份`
      };
      return {
        content: "",
        toolCalls: [{
          id: `${payload.currentBatch.batchId}-${mergeAttempt}`,
          name: "apply_field_batch_changes",
          arguments: {
            changes: mergeAttempt === 1 ? [change, change] : [change],
            cardChangeSummaries: [{
              targetCardId: mergeAttempt === 2 ? "card-not-changed" : targetCardId,
              summary: "韩立身份已更新。"
            }]
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model, defaults });
    input.onMergeToolParameterError = async (event) => {
      parameterErrors.push(event);
    };

    const result = await runStagedCardPipeline(input);

    expect(result.status).toBe("completed");
    expect(result.state.candidates[0]).toMatchObject({ status: "merged" });
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(3);
    expect(parameterErrors).toEqual([
      expect.objectContaining({
        errorCode: "INVALID_ARGUMENTS",
        errorMessage: expect.stringContaining("DUPLICATE_FIELD_CHANGE"),
        willRetry: true
      }),
      expect.objectContaining({
        errorCode: "INVALID_ARGUMENTS",
        errorMessage: expect.stringContaining("must cover exactly"),
        willRetry: true
      })
    ]);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toContain(
      "- 身份：新身份"
    );
  });

  it("retries a merge from the Markdown structure result without an error-code allowlist", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    let mergeAttempt = 0;
    const parameterErrors: Array<{ errorCode: string; errorMessage: string }> = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "same"
        });
      }

      mergeAttempt += 1;
      const payload = JSON.parse(
        request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
      ) as { matchedCards: Array<{ cardId: string }> };
      return {
        content: "",
        toolCalls: [{
          id: `merge-structure-${mergeAttempt}`,
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId: payload.matchedCards[0]!.cardId,
              content:
                mergeAttempt === 1
                  ? "### 韩立\n\n- 身份：新身份。\n\n```json\n{\"证据\":true}\n"
                  : "### 韩立\n\n- 身份：新身份。\n",
              summary: "韩立身份已更新。"
            }]
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model });
    input.onMergeToolParameterError = async (event) => {
      parameterErrors.push(event);
    };

    const result = await runStagedCardPipeline(input);

    expect(result.status).toBe("completed");
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(2);
    expect(parameterErrors).toEqual([
      expect.objectContaining({
        errorCode: "INVALID_CARD_CONTENT",
        errorMessage: expect.stringContaining("Markdown 结构无效")
      })
    ]);
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    expect(report).toContain("- 身份：新身份。");
    expect(report).not.toContain("```json");
  });

  it("switches models after merge correction attempts are exhausted and resets the correction context", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    let activeModel: "primary" | "fallback" = "primary";
    let mergeAttempt = 0;
    const parameterErrors: Array<{ willRetry: boolean; correctionRound: number }> = [];
    const switchEvents: Array<{
      retryPolicy: string;
      attempts: number;
      errorCode: string;
      errorMessage: string;
    }> = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "same"
        });
      }

      mergeAttempt += 1;
      const payload = JSON.parse(
        request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
      ) as { matchedCards: Array<{ cardId: string }> };
      return {
        content: "",
        toolCalls: [{
          id: `merge-fallback-${mergeAttempt}`,
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId: payload.matchedCards[0]!.cardId,
              content: activeModel === "primary"
                ? "### 错误标题\n\n- 身份：错误内容。\n"
                : "### 韩立\n\n- 身份：新身份。\n",
              summary: "韩立身份已更新。"
            }]
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model });
    input.onMergeToolParameterError = (event) => {
      parameterErrors.push(event);
    };
    input.retryModelFallback = {
      createSession: () => ({
        maxSwitchesPerRetrySequence: 1,
        switchModel: (event) => {
          switchEvents.push(event);
          activeModel = "fallback";
          return true;
        }
      })
    };

    const result = await runStagedCardPipeline(input);

    expect(result.status).toBe("completed");
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(4);
    expect(switchEvents).toEqual([
      expect.objectContaining({
        retryPolicy: "merge_tool_correction",
        attempts: 3,
        errorCode: "INVALID_CARD_CONTENT",
        errorMessage: expect.stringContaining("INVALID_CARD_TITLE")
      })
    ]);
    expect(parameterErrors).toHaveLength(3);
    expect(parameterErrors.at(-1)).toEqual(
      expect.objectContaining({ correctionRound: 3, willRetry: true })
    );
    const fallbackMergeRequest = requests.filter((request) => request.stage === "merge").at(-1)!;
    expect(fallbackMergeRequest.body).not.toContain("INVALID_CARD_TITLE");
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toContain(
      "- 身份：新身份。"
    );
  });

  it("routes an otherwise-small merge through field batches when it exceeds the configurable whole-card cap", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    const defaults = stagedDefaults({
      modelInteractionMaxChars: 500_000,
      wholeCardMergeMaxChars: 500
    });
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "same"
        });
      }
      expect(request.stage).toBe("merge");
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        currentBatch?: { batchId: string };
      };
      expect(payload.currentBatch).toBeDefined();
      return {
        content: "本批字段无需更新。",
        toolCalls: [{
          id: payload.currentBatch!.batchId,
          name: "skip_report_card_changes",
          arguments: { reason: "本批字段无需更新" }
        }]
      };
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model, defaults }));

    expect(result.status).toBe("completed");
    const mergeRequests = requests.filter((request) => request.stage === "merge");
    expect(mergeRequests.length).toBeGreaterThan(0);
    expect(mergeRequests.every((request) => request.toolNames.includes("apply_field_batch_changes"))).toBe(true);
    expect(mergeRequests.every((request) => !request.toolNames.includes("apply_whole_card_changes"))).toBe(true);
  });

  it("uses deterministic full-field batches, persists each successful batch, and finalizes per-card summaries without resending large card bodies", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      `# 角色卡\n\n### 韩立\n\n- 身份：${"旧身份".repeat(1_000)}\n- 关系：${"旧关系".repeat(1_000)}\n`
    );
    const defaults = stagedDefaults({ modelInteractionMaxChars: 10_500 });
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "新字段", "新事实")] }) };
      }
      if (request.stage === "index") {
        const body = request.context.messages.map((message) => message.content).join("\n");
        if (body.includes("cardChangeSummaries")) {
          const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as { cardId: string };
          return { content: JSON.stringify({ summaries: [{ cardId: payload.cardId, summary: "韩立的字段批次最终摘要。" }] }) };
        }
        return responseWithSummaries(request);
      }
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as { indexCards: Array<{ cardId: string }> };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      if (request.stage === "merge") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          matchedCards: Array<{ cardId: string }>;
          currentBatch: { batchId: string; fields: Array<{ fieldId: string; fieldName: string; source: string }> };
        };
        const field = payload.currentBatch.fields[0]!;
        const targetCardId = payload.matchedCards[0]!.cardId;
        const change =
          field.source === "existing"
            ? {
                targetCardId,
                fieldId: field.fieldId,
                content: `- ${field.fieldName}：已更新`
              }
            : {
                targetCardId,
                fieldId: field.fieldId,
                content: `- ${field.fieldName}：新事实`
              };
        return {
          content: "",
          toolCalls: [
            {
              id: payload.currentBatch.batchId,
              name: "apply_field_batch_changes",
              arguments: {
                changes: [change],
                cardChangeSummaries: [{ targetCardId, summary: `${field.fieldName} 已合并。` }]
              }
            }
          ]
        };
      }
      throw new Error(`unexpected ${request.stage}`);
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model, defaults }));

    expect(result.status).toBe("completed");
    const mergeRequests = requests.filter((request) => request.stage === "merge");
    expect(mergeRequests.length).toBeGreaterThan(1);
    for (const request of mergeRequests) {
      expect(request.toolNames).toEqual(["apply_field_batch_changes", "skip_report_card_changes", "reject_report_card_match"]);
      expect(request.body).not.toContain("十章原文专用标记-RAW-NOVEL");
    }
    const batchReportHashes = mergeRequests.map((request) => {
      const payload = JSON.parse(request.request.context.messages.at(-1)?.content ?? "{}") as { reportHash?: string };
      return payload.reportHash;
    });
    expect(batchReportHashes.every((reportHash) => reportHash === undefined)).toBe(true);
    expect(result.state.candidates[0]?.status).toBe("merged");
    expect(result.index.cards[0]?.summary).toBe("韩立的字段批次最终摘要。");
    const finalSummaryRequest = requests.filter((request) => request.stage === "index").at(-1)!;
    expect(finalSummaryRequest.body).toContain("cardChangeSummaries");
    expect(finalSummaryRequest.body).not.toContain("- 身份：已更新");
    expect(finalSummaryRequest.body).not.toContain("- 关系：已更新");
  });

  it("stops at a typed field context budget failure before calling the merge model", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    const defaults = stagedDefaults();
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立")] }) };
      }
      if (request.stage === "index") {
        return responseWithSummaries(request);
      }
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as { indexCards: Array<{ cardId: string }> };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      throw new Error(`merge should not be called: ${request.stage}`);
    });

    await expect(
      runStagedCardPipeline(
        baseInput({ projectRoot, model, defaults, contextWindowTokens: 1, estimatedCharsPerToken: 1 })
      )
    ).rejects.toMatchObject({ code: "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED" } satisfies Partial<StagedCardPipelineError>);
    expect(requests.some((request) => request.stage === "merge")).toBe(false);
  });

  it("resumes a failed third candidate from its first pending field batch without re-extracting, re-matching, or replaying successful batches", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      [
        "# 角色卡",
        "",
        "### 韩立",
        "",
        `- A：${"旧A".repeat(1_500)}`,
        `- B：${"旧B".repeat(1_500)}`,
        `- C：${"旧C".repeat(1_500)}`,
        ""
      ].join("\n")
    );
    const defaults = stagedDefaults({ modelInteractionMaxChars: 12_000 });

    const fieldBatchToolResponse = (request: StagedCardPipelineModelRequest, suffix: string): StagedCardPipelineModelResponse => {
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        matchedCards: Array<{ cardId: string }>;
        currentBatch: { batchId: string; fields: Array<{ fieldId: string; fieldName: string }> };
      };
      const field = payload.currentBatch.fields[0]!;
      const targetCardId = payload.matchedCards[0]!.cardId;
      return {
        content: "",
        toolCalls: [
          {
            id: payload.currentBatch.batchId,
            name: "apply_field_batch_changes",
            arguments: {
              changes: [
                {
                  targetCardId,
                  fieldId: field.fieldId,
                  content: `- ${field.fieldName}：${suffix}`
                }
              ],
              cardChangeSummaries: [{ targetCardId, summary: `${field.fieldName} 已更新。` }]
            }
          }
        ]
      };
    };

    let firstRunFieldBatchCount = 0;
    const first = createModel((request) => {
      if (request.stage === "extract") {
        return {
          content: JSON.stringify({
            cards: [candidate("新甲", "身份", "新甲"), candidate("新乙", "身份", "新乙"), candidate("韩立", "A", "新A")]
          })
        };
      }
      if (request.stage === "index") {
        return responseWithSummaries(request);
      }
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          candidate: { cardName: string };
          indexCards: Array<{ cardId: string; cardName: string }>;
        };
        if (payload.candidate.cardName.startsWith("新")) {
          return matchToolResponse({ result: "new", matchedCardIds: [], reason: "new" });
        }
        const matched = payload.indexCards.find((card) => card.cardName === payload.candidate.cardName)!;
        return matchToolResponse({ result: "matched", matchedCardIds: [matched.cardId], reason: "same" });
      }
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        currentBatch?: { batchId: string };
      };
      if (payload.currentBatch) {
        firstRunFieldBatchCount += 1;
        if (firstRunFieldBatchCount === 3) {
          throw new Error("simulated third-field interruption");
        }
        return fieldBatchToolResponse(request, `批次${firstRunFieldBatchCount}`);
      }
      throw new Error("only the third candidate should enter merge");
    });
    const firstInput = baseInput({ projectRoot, model: first.model, defaults });

    await expect(runStagedCardPipeline(firstInput)).rejects.toThrow("simulated third-field interruption");
    expect(firstRunFieldBatchCount).toBe(3);
    const statePath = path.join(projectRoot, "runs", "job-1", "intermediate", "591-600", "character-card.state.json");
    const interrupted = JSON.parse(await readFile(statePath, "utf8")) as {
      candidates: Array<{
        candidateId: string;
        status: string;
        resumeStatus?: string;
        matchedCardIds?: string[];
        fieldBatchPlan?: Array<{ batchId: string }>;
        fieldBatches?: Array<{ batchId: string; status: string }>;
      }>;
    };
    const interruptedThird = interrupted.candidates[2]!;
    expect(JSON.stringify(interruptedThird)).toContain("simulated third-field interruption");
    expect(interrupted.candidates.slice(0, 2).map((item) => item.status)).toEqual(["written_new", "written_new"]);
    expect(interruptedThird.status).toBe("failed");
    expect(interruptedThird.resumeStatus).toBe("merging_field_batch");
    expect(interruptedThird.fieldBatches?.filter((batch) => batch.status === "completed").map((batch) => batch.batchId)).toEqual([
      "batch-0001",
      "batch-0002"
    ]);

    const second = createModel((request) => {
      if (request.stage === "extract" || request.stage === "match") {
        throw new Error(`${request.stage} must not repeat during field-batch recovery`);
      }
      if (request.stage === "index") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as { cardId?: string; cardChangeSummaries?: unknown };
        expect(payload.cardId).toBeTruthy();
        expect(payload.cardChangeSummaries).toBeTruthy();
        return { content: JSON.stringify({ summaries: [{ cardId: payload.cardId, summary: "韩立恢复后的最终摘要。" }] }) };
      }
      return fieldBatchToolResponse(request, "恢复批次");
    });

    const recovered = await runStagedCardPipeline(baseInput({
      projectRoot,
      model: second.model,
      defaults,
      batching: { candidateScreeningBatchSize: 4, mergeBatchSize: 3 }
    }));

    expect(recovered.status).toBe("completed");
    expect(recovered.state.candidates[2]?.status).toBe("merged");
    const recoveryMergeRequests = second.requests.filter((request) => request.stage === "merge");
    expect(recoveryMergeRequests).toHaveLength(1);
    const recoveryPayload = JSON.parse(recoveryMergeRequests[0]!.request.context.messages.at(-1)?.content ?? "{}") as {
      currentBatch: { batchId: string };
    };
    expect(recoveryPayload.currentBatch.batchId).toBe("batch-0003");
    expect(recoveryMergeRequests[0]?.body).not.toContain("批次1");
    expect(recoveryMergeRequests[0]?.body).not.toContain("批次2");
    const restored = JSON.parse(await readFile(statePath, "utf8")) as { candidates: typeof interrupted.candidates };
    expect(restored.candidates[2]?.matchedCardIds).toEqual(interruptedThird.matchedCardIds);
    expect(restored.candidates[2]?.fieldBatchPlan).toEqual(interruptedThird.fieldBatchPlan);
  });

  it("recovers a whole-card report write from its receipt when the final state checkpoint fails without replaying the merge", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    const incoming = candidate("韩立", "身份", "新身份");
    const first = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [incoming] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        matchedCards: Array<{ cardId: string }>;
      };
      const targetCard = payload.matchedCards[0]!;
      return {
        content: "",
        toolCalls: [{
          id: "whole-write-before-checkpoint",
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId: targetCard.cardId,
              content: incoming.cardMarkdown,
              summary: "韩立写入回执后的摘要。"
            }]
          }
        }]
      };
    });
    const defaults = stagedDefaults();
    const durableStore = createStagedCardArtifactStore({
      projectRoot,
      intermediateDirectoryName: defaults.intermediateDirectoryName,
      summaryMaxChars: defaults.summaryMaxChars
    });
    const firstInput = baseInput({ projectRoot, model: first.model, defaults });
    firstInput.artifactStore = failOneStateCheckpoint(
      durableStore,
      (state) => state.candidates.some((candidateState) => candidateState.status === "merged"),
      "simulated whole-card state checkpoint failure"
    );

    await expect(runStagedCardPipeline(firstInput)).rejects.toThrow("simulated whole-card state checkpoint failure");
    expect(first.requests.filter((request) => request.stage === "merge")).toHaveLength(1);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toContain("- 身份：新身份");
    await expect(durableStore.loadMergeReceipt(pipelineArtifactKey())).resolves.toMatchObject({
      candidateId: "candidate-0001",
      mergeMode: "whole_card",
      changed: true
    });

    const recovered = createModel((request) => {
      if (request.stage === "extract" || request.stage === "match" || request.stage === "merge") {
        throw new Error(`${request.stage} must not repeat after a whole-card write receipt`);
      }
      return responseWithSummaries(request);
    });
    const recoveredInput = baseInput({
      projectRoot,
      model: recovered.model,
      defaults,
      batching: { candidateScreeningBatchSize: 4, mergeBatchSize: 3 }
    });
    await reviewStagedCardCandidateScopes(recoveredInput);
    expect(recovered.requests).toEqual([]);
    const result = await runStagedCardPipeline(recoveredInput);

    expect(result.status).toBe("completed");
    expect(result.coverageOutcome).toBe("written");
    expect(result.state.candidates[0]?.status).toBe("merged");
    expect(recovered.requests.filter((request) => request.stage === "merge")).toHaveLength(0);
    expect((await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).match(/- 身份：新身份/gu)).toHaveLength(1);
    await expect(durableStore.loadMergeReceipt(pipelineArtifactKey())).resolves.toBeUndefined();
  });

  it("recognizes a self-created card by its saved identity after its body changes before recovery", async () => {
    const projectRoot = await createProjectRoot();
    const incoming = candidate("无名杂草", "影响", "侵入灵田");
    const first = createModel((request) => {
      if (request.stage === "extract") return { content: JSON.stringify({ cards: [incoming] }) };
      if (request.stage === "match") {
        return matchToolResponse({ result: "new", matchedCardIds: [], reason: "独立新对象" });
      }
      return responseWithSummaries(request);
    });
    const defaults = stagedDefaults();
    const durableStore = createStagedCardArtifactStore({
      projectRoot,
      intermediateDirectoryName: defaults.intermediateDirectoryName,
      summaryMaxChars: defaults.summaryMaxChars
    });
    const firstInput = baseInput({ projectRoot, model: first.model, defaults });
    firstInput.artifactStore = failOneStateCheckpoint(
      durableStore,
      (state) => state.candidates.some((candidateState) => candidateState.status === "written_new"),
      "simulated self-card checkpoint failure"
    );

    await expect(runStagedCardPipeline(firstInput)).rejects.toThrow("simulated self-card checkpoint failure");
    const reportPath = path.join(projectRoot, "reports", "[报告]角色卡.md");
    const externallyUpdated = (await readFile(reportPath, "utf8")).replace(
      "- 影响：侵入灵田",
      "- 影响：侵入灵田，后续又影响灵谷"
    );
    await writeFile(reportPath, externallyUpdated, "utf8");

    const recovered = createModel((request) => {
      if (request.stage === "extract" || request.stage === "match" || request.stage === "merge") {
        throw new Error(`${request.stage} must not repeat after the self-card write`);
      }
      return responseWithSummaries(request);
    });
    const result = await runStagedCardPipeline(baseInput({ projectRoot, model: recovered.model, defaults }));

    expect(result.state.candidates[0]).toMatchObject({
      status: "written_new",
      createdCandidateCardId: expect.any(String)
    });
    const finalReport = await readFile(reportPath, "utf8");
    expect(finalReport.match(/### 无名杂草/gu)).toHaveLength(1);
    expect(finalReport).toContain("后续又影响灵谷");
  });

  it("recognizes a report replacement after an abrupt post-write stop because the tool saved its receipt first", async () => {
    const projectRoot = await createProjectRoot();
    const original = "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n";
    await writeReport(projectRoot, original);
    const incoming = candidate("韩立", "身份", "新身份");
    const defaults = stagedDefaults();
    const durableStore = createStagedCardArtifactStore({
      projectRoot,
      intermediateDirectoryName: defaults.intermediateDirectoryName,
      summaryMaxChars: defaults.summaryMaxChars
    });
    const first = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [incoming] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        matchedCards: Array<{ cardId: string }>;
      };
      const target = payload.matchedCards[0]!;
      return {
        content: "",
        toolCalls: [{
          id: "write-ahead-hard-stop",
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId: target.cardId,
              content: incoming.cardMarkdown,
              summary: "韩立的写前回执摘要。"
            }]
          }
        }]
      };
    });
    const firstInput = baseInput({ projectRoot, model: first.model, defaults });
    firstInput.artifactStore = durableStore;
    firstInput.executeMergeTool = async ({ toolCall, scope, prepareReceipt }) => {
      await executeBuiltinFileTool(toolCall.name, toolCall.arguments, {
        projectRoot,
        reportsRoot: path.join(projectRoot, "reports"),
        allowedReportFileNames: ["[报告]角色卡.md"],
        reportCardChangeScope: scope,
        onReportCardChangePrepared: prepareReceipt
      });
      // Models a process stop after the tool's formal report replacement but
      // before the pipeline can receive its normal tool result/checkpoint.
      throw new Error("simulated abrupt stop after formal report replacement");
    };

    await expect(runStagedCardPipeline(firstInput)).rejects.toThrow("simulated abrupt stop after formal report replacement");
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toContain("- 身份：新身份");
    await expect(durableStore.loadMergeReceipt(pipelineArtifactKey())).resolves.toMatchObject({
      expectedReportHash: expect.any(String),
      changed: true,
      newReportHash: expect.any(String)
    });

    const recovered = createModel((request) => {
      if (request.stage === "index") return responseWithSummaries(request);
      throw new Error(`${request.stage} must not repeat after the write-ahead receipt proves the report write`);
    });
    const result = await runStagedCardPipeline(baseInput({ projectRoot, model: recovered.model, defaults }));

    expect(result.status).toBe("completed");
    expect(result.coverageOutcome).toBe("written");
    expect(recovered.requests.filter((request) => request.stage === "merge")).toHaveLength(0);
    expect((await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).match(/- 身份：新身份/gu)).toHaveLength(1);
    await expect(durableStore.loadMergeReceipt(pipelineArtifactKey())).resolves.toBeUndefined();
  });

  it("cleans a receipt already consumed by state so it cannot poison the next candidate", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      "# 角色卡\n\n### 韩立\n\n- 身份：旧韩立\n\n### 银月\n\n- 身份：旧银月\n"
    );
    const firstCard = candidate("韩立", "身份", "新韩立");
    const secondCard = candidate("银月", "身份", "新银月");
    const defaults = stagedDefaults();
    const makeWholeMergeModel = (forbidFirstMerge: boolean) => createModel((request) => {
      if (request.stage === "extract") {
        if (forbidFirstMerge) {
          throw new Error("extract must not repeat after the stale receipt cleanup");
        }
        return { content: JSON.stringify({ cards: [firstCard, secondCard] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          candidate: { cardName: string };
          indexCards: Array<{ cardId: string; cardName: string }>;
        };
        const target = payload.indexCards.find((card) => card.cardName === payload.candidate.cardName)!;
        return matchToolResponse({ result: "matched", matchedCardIds: [target.cardId], reason: "same" });
      }
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        candidate: { cardName: string; cardMarkdown: string };
        matchedCards: Array<{ cardId: string }>;
      };
      const candidateId = request.context.manifest.candidateId!;
      if (forbidFirstMerge && candidateId === "candidate-0001") {
        throw new Error("the already-consumed first receipt must not trigger another merge");
      }
      const target = payload.matchedCards[0]!;
      return {
        content: "",
        toolCalls: [{
          id: `merge-${candidateId}`,
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId: target.cardId,
              content: payload.candidate.cardMarkdown,
              summary: `${payload.candidate.cardName} 的更新摘要。`
            }]
          }
        }]
      };
    });
    const first = makeWholeMergeModel(false);
    const durableStore = createStagedCardArtifactStore({
      projectRoot,
      intermediateDirectoryName: defaults.intermediateDirectoryName,
      summaryMaxChars: defaults.summaryMaxChars
    });
    const interruptedInput = baseInput({ projectRoot, model: first.model, defaults });
    interruptedInput.artifactStore = failOneMergeReceiptDelete(
      durableStore,
      "simulated stop after state consumes receipt but before cleanup"
    );

    await expect(runStagedCardPipeline(interruptedInput)).rejects.toThrow(
      "simulated stop after state consumes receipt but before cleanup"
    );
    const interruptedState = await durableStore.loadState(pipelineArtifactKey());
    expect(interruptedState?.candidates[0]).toMatchObject({
      status: "merged",
      resultingReportHash: expect.any(String)
    });
    await expect(durableStore.loadMergeReceipt(pipelineArtifactKey())).resolves.toMatchObject({
      candidateId: "candidate-0001",
      mergeMode: "whole_card"
    });

    const recovered = makeWholeMergeModel(true);
    const result = await runStagedCardPipeline(baseInput({ projectRoot, model: recovered.model, defaults }));

    expect(result.status).toBe("completed");
    expect(result.state.candidates.map((item) => item.status)).toEqual(["merged", "merged"]);
    const recoveryMergeRequests = recovered.requests.filter((request) => request.stage === "merge");
    expect(recoveryMergeRequests).toHaveLength(1);
    expect(
      JSON.parse(recoveryMergeRequests[0]!.request.context.messages.at(-1)?.content ?? "{}")
    ).toMatchObject({ candidate: { cardName: "银月" } });
    await expect(durableStore.loadMergeReceipt(pipelineArtifactKey())).resolves.toBeUndefined();
  });

  it("recognizes a written field-batch receipt after its checkpoint fails and resumes from the following batch", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      `# 角色卡\n\n### 韩立\n\n- A：${"旧A".repeat(1_500)}\n- B：${"旧B".repeat(1_500)}\n`
    );
    const defaults = stagedDefaults({ modelInteractionMaxChars: 10_000 });
    const incoming = candidate("韩立", "A", "新A");
    const fieldBatchResponse = (request: StagedCardPipelineModelRequest): StagedCardPipelineModelResponse => {
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        matchedCards: Array<{ cardId: string }>;
        currentBatch: {
          batchId: string;
          fields: Array<{ fieldId: string; fieldName: string; source: "existing" | "incoming_only" }>;
        };
      };
      const field = payload.currentBatch.fields[0]!;
      const targetCardId = payload.matchedCards[0]!.cardId;
      const change = field.source === "existing"
        ? {
            targetCardId,
            fieldId: field.fieldId,
            content: `- ${field.fieldName}：${field.fieldName} 的新值`
          }
        : {
            targetCardId,
            fieldId: field.fieldId,
            content: `- ${field.fieldName}：${field.fieldName} 的新值`
          };
      return {
        content: "",
        toolCalls: [{
          id: payload.currentBatch.batchId,
          name: "apply_field_batch_changes",
          arguments: {
            changes: [change],
            cardChangeSummaries: [{ targetCardId, summary: `${field.fieldName} 已写入。` }]
          }
        }]
      };
    };
    const first = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [incoming] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      return fieldBatchResponse(request);
    });
    const durableStore = createStagedCardArtifactStore({
      projectRoot,
      intermediateDirectoryName: defaults.intermediateDirectoryName,
      summaryMaxChars: defaults.summaryMaxChars
    });
    const firstInput = baseInput({ projectRoot, model: first.model, defaults });
    firstInput.artifactStore = failOneStateCheckpoint(
      durableStore,
      (state) => state.candidates.some((candidateState) =>
        candidateState.status === "merging_field_batch" &&
        candidateState.fieldBatches?.some((batch) => batch.status === "completed")
      ),
      "simulated field-batch state checkpoint failure"
    );

    await expect(runStagedCardPipeline(firstInput)).rejects.toThrow("simulated field-batch state checkpoint failure");
    const firstMerge = first.requests.find((request) => request.stage === "merge")!;
    const firstBatchId = (JSON.parse(firstMerge.request.context.messages.at(-1)?.content ?? "{}") as {
      currentBatch: { batchId: string };
    }).currentBatch.batchId;
    await expect(durableStore.loadMergeReceipt(pipelineArtifactKey())).resolves.toMatchObject({
      candidateId: "candidate-0001",
      mergeMode: "field_batch",
      batchId: firstBatchId,
      changed: true
    });

    const recovered = createModel((request) => {
      if (request.stage === "extract" || request.stage === "match") {
        throw new Error(`${request.stage} must not repeat during field-batch receipt recovery`);
      }
      if (request.stage === "index") return responseWithSummaries(request);
      return fieldBatchResponse(request);
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model: recovered.model, defaults }));

    const recoveryMerges = recovered.requests.filter((request) => request.stage === "merge");
    expect(result.status).toBe("completed");
    expect(result.coverageOutcome).toBe("written");
    expect(result.state.candidates[0]?.status).toBe("merged");
    expect(recoveryMerges.length).toBeGreaterThan(0);
    expect(
      recoveryMerges.map((request) => (JSON.parse(request.request.context.messages.at(-1)?.content ?? "{}") as {
        currentBatch: { batchId: string };
      }).currentBatch.batchId)
    ).not.toContain(firstBatchId);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toContain("- A：A 的新值");
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toContain("- B：B 的新值");
    await expect(durableStore.loadMergeReceipt(pipelineArtifactKey())).resolves.toBeUndefined();
  });

  it("resumes an active field-batch owner before an earlier pending candidate", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      `# 角色卡\n\n### 韩立\n\n- A：${"旧A".repeat(1_500)}\n- B：${"旧B".repeat(1_500)}\n`
    );
    const earlierCandidate = candidate("先行者", "身份", "已写入事实");
    const fieldOwner = candidate("韩立", "A", "恢复后的A");
    const defaults = stagedDefaults({
      modelInteractionMaxChars: 10_000,
      wholeCardMergeMaxChars: 1_000
    });
    const durableStore = createStagedCardArtifactStore({
      projectRoot,
      intermediateDirectoryName: defaults.intermediateDirectoryName,
      summaryMaxChars: defaults.summaryMaxChars
    });
    const first = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [earlierCandidate, fieldOwner] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          candidate: { cardName: string };
          indexCards: Array<{ cardId: string; cardName: string }>;
        };
        if (request.context.manifest.candidateId === "candidate-0001") {
          return matchToolResponse({ result: "new", matchedCardIds: [], reason: "首次出现" });
        }
        const target = payload.indexCards.find((card) => card.cardName === "韩立")!;
        return matchToolResponse({ result: "matched", matchedCardIds: [target.cardId], reason: "同一实体" });
      }
      expect(request.context.manifest.candidateId).toBe("candidate-0002");
      throw new Error("simulated stop with an active field-batch owner");
    });
    const firstInput = baseInput({ projectRoot, model: first.model, defaults });
    firstInput.artifactStore = durableStore;

    await expect(runStagedCardPipeline(firstInput)).rejects.toThrow(
      "simulated stop with an active field-batch owner"
    );
    const interruptedState = await durableStore.loadState(pipelineArtifactKey());
    const artifact = await durableStore.loadIntermediate(pipelineArtifactKey());
    expect(interruptedState?.candidates[1]).toMatchObject({
      status: "failed",
      resumeStatus: "batching_fields"
    });
    expect(artifact).toBeDefined();
    if (!interruptedState || !artifact) throw new Error("expected interrupted staged-card artifacts");
    // Preserve the later active field owner while modeling an earlier candidate
    // that was returned to pending_match by an independent prior decision.
    const initialState = createInitialStagedCardProcessingState(artifact, "2026-08-08T00:00:00.000Z");
    await durableStore.saveState({
      ...interruptedState,
      candidates: [initialState.candidates[0]!, interruptedState.candidates[1]!]
    });
    await expect(durableStore.loadMergeReceipt(pipelineArtifactKey())).resolves.toBeUndefined();

    const candidateScopedRequests: string[] = [];
    const recovered = createModel((request) => {
      if (request.stage === "index") return responseWithSummaries(request);
      const candidateId = request.context.manifest.candidateId!;
      candidateScopedRequests.push(`${request.stage}:${candidateId}`);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string; cardName: string }>;
        };
        const target = payload.indexCards.find((card) => card.cardName === "先行者")!;
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [target.cardId],
          reason: "正式卡已存在",
          createCandidateCard: false
        });
      }
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        currentBatch?: {
          batchId: string;
          fields: Array<{ fieldId: string; fieldName: string }>;
        };
        matchedCards: Array<{ cardId: string }>;
      };
      if (!payload.currentBatch) {
        return {
          content: "",
          toolCalls: [{
            id: "skip-already-written-earlier-candidate",
            name: "skip_report_card_changes",
            arguments: { reason: "正式卡已包含该事实" }
          }]
        };
      }
      const targetCardId = payload.matchedCards[0]!.cardId;
      return {
        content: "",
        toolCalls: [{
          id: payload.currentBatch.batchId,
          name: "apply_field_batch_changes",
          arguments: {
            changes: payload.currentBatch.fields.map((field) => ({
              targetCardId,
              fieldId: field.fieldId,
              content: `- ${field.fieldName}：恢复后${field.fieldName}`
            })),
            cardChangeSummaries: [{ targetCardId, summary: "韩立字段已恢复。" }]
          }
        }]
      };
    });
    const recoveredInput = baseInput({
      projectRoot,
      model: recovered.model,
      defaults,
      batching: { candidateScreeningBatchSize: 2, mergeBatchSize: 2 }
    });
    recoveredInput.artifactStore = durableStore;

    const result = await runStagedCardPipeline(recoveredInput);

    expect(candidateScopedRequests[0]).toBe("merge:candidate-0002");
    expect(candidateScopedRequests).toContain("match:candidate-0001");
    expect(result.state.candidates.map((item) => item.status)).toEqual(["merged", "merged"]);
    const report = await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8");
    expect(report).toContain("- A：恢复后A");
    expect(report.match(/^### 先行者$/gmu)).toHaveLength(1);
  });

  it("summarizes one oversized legacy card through complete field batches and a compact final aggregation without raw novel text or tools", async () => {
    const projectRoot = await createProjectRoot();
    const fieldBlocks = Array.from({ length: 5 }, (_, index) => `- 字段${index + 1}：${"长内容".repeat(38)}`);
    const reportContent = ["# 角色卡", "", "### 超大旧卡", "", ...fieldBlocks, ""].join("\n");
    await writeReport(projectRoot, reportContent);
    const defaults = stagedDefaults({ modelInteractionMaxChars: 1_200 });
    const { model, requests } = createModel((request) => {
      expect(request.stage).toBe("index");
      expect(request.toolNames).toEqual([]);
      const body = request.context.messages.map((message) => message.content).join("\n");
      expect(body).not.toContain("十章原文专用标记-RAW-NOVEL");
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        cardId: string;
        partialSummaries?: string[];
        cards?: Array<{ cardId: string; cardName: string; cardMarkdown: string }>;
      };
      if (payload.partialSummaries) {
        expect(payload.partialSummaries.length).toBeGreaterThan(1);
        expect(body).not.toContain(reportContent);
        return { content: JSON.stringify({ summaries: [{ cardId: payload.cardId, summary: "超大旧卡的最终聚合摘要。" }] }) };
      }
      const card = payload.cards?.[0]!;
      expect(card.cardMarkdown).not.toBe(reportContent);
      expect(fieldBlocks.some((field) => card.cardMarkdown.includes(field))).toBe(true);
      return { content: JSON.stringify({ summaries: [{ cardId: card.cardId, summary: `${card.cardName} 的字段摘要。` }] }) };
    });

    const result = await ensureStagedCardReportIndex(baseInput({ projectRoot, model, defaults }));

    expect(result.status).toBe("rebuilt");
    expect(result.index.cards).toHaveLength(1);
    expect(result.index.cards[0]?.summary).toBe("超大旧卡的最终聚合摘要。");
    expect(requests.length).toBeGreaterThan(2);
    const indexRequestBodies = requests.map((request) => request.body);
    for (const field of fieldBlocks) {
      expect(indexRequestBodies.some((body) => body.includes(field))).toBe(true);
    }
    expect(indexRequestBodies.some((body) => body.includes(reportContent))).toBe(false);
  });

  it("sends a legacy index field intact without changing the formal report", async () => {
    const projectRoot = await createProjectRoot();
    const fieldTail = "OVERSIZED-INDEX-FIELD-TAIL-MUST-BE-PRESERVED";
    const oversizedField = `- 超大字段：${"字段内容".repeat(13_360)}${fieldTail}`;
    const reportContent = ["# 角色卡", "", "### 超大旧卡", "", oversizedField, ""].join("\n");
    await writeReport(projectRoot, reportContent);
    const defaults = stagedDefaults({ modelInteractionMaxChars: 500_000 });
    const { model, requests } = createModel((request) => {
      expect(request.stage).toBe("index");
      expect(request.context.manifest.interactionChars).toBeLessThanOrEqual(defaults.modelInteractionMaxChars);
      const body = request.context.messages.map((message) => message.content).join("\n");
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        cardId?: string;
        partialSummaries?: string[];
        cards?: Array<{ cardId: string; cardMarkdown: string }>;
      };
      expect(payload.partialSummaries).toBeUndefined();
      expect(body).not.toContain("索引摘要输入已截断");
      expect(body).toContain(fieldTail);
      const card = payload.cards?.[0]!;
      return {
        content: JSON.stringify({
          summaries: [{ cardId: card.cardId, summary: "完整超大字段的卡片摘要。" }]
        })
      };
    });

    const result = await ensureStagedCardReportIndex(baseInput({ projectRoot, model, defaults }));

    expect(result.status).toBe("rebuilt");
    expect(result.index.cards[0]?.summary).toBe("完整超大字段的卡片摘要。");
    expect(requests.map((request) => request.stage)).toEqual(["index"]);
    await expect(readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).resolves.toBe(
      reportContent
    );
  });

  it("accepts tool-based whole-card NO_CHANGE, checkpoints it, and ignores accompanying prose", async () => {
    const projectRoot = await createProjectRoot();
    const initialReport = "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n";
    await writeReport(projectRoot, initialReport);
    let reportWrittenNotifications = 0;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      expect(request.stage).toBe("merge");
      return {
        content: "I'll analyze the candidate before using the required tool.",
        toolCalls: [{
          id: "whole-no-change",
          name: "skip_report_card_changes",
          arguments: {
            reason: "候选证据没有改变已知事实"
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model });
    input.onReportWritten = async () => {
      reportWrittenNotifications += 1;
    };

    const result = await runStagedCardPipeline(input);

    expect(result.coverageOutcome).toBe("no_update");
    expect(result.state.candidates[0]?.status).toBe("merged");
    expect(reportWrittenNotifications).toBe(0);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toBe(initialReport);
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(1);
    expect(requests.filter((request) => request.stage === "index")).toHaveLength(1);
  });

  it("repairs content-only NO_CHANGE into a valid skip tool call", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    let mergeAttempt = 0;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "same"
        });
      }
      mergeAttempt += 1;
      if (mergeAttempt === 1) {
        return {
          content: JSON.stringify({ result: "NO_CHANGE", reason: "正文返回不再是合法合并协议" }),
          toolCalls: []
        };
      }
      if (mergeAttempt === 2) {
        return {
          content: "",
          toolCalls: [
            { id: "merge-multiple-1", name: "skip_report_card_changes", arguments: { reason: "a" } },
            { id: "merge-multiple-2", name: "skip_report_card_changes", arguments: { reason: "b" } }
          ]
        };
      }
      return {
        content: "",
        toolCalls: [{
          id: "merge-corrected-skip",
          name: "skip_report_card_changes",
          arguments: { reason: "当前候选没有需要写入的新增信息" }
        }]
      };
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model }));

    const mergeRequests = requests.filter((request) => request.stage === "merge");
    expect(result.status).toBe("completed");
    expect(result.coverageOutcome).toBe("no_update");
    expect(mergeRequests).toHaveLength(3);
    expect(mergeRequests[1]?.body).toContain("TOOL_CALL_MISSING");
    expect(mergeRequests[2]?.body).toContain("TOOL_CALL_COUNT_INVALID");
  });

  it("accepts tool-based field-batch NO_CHANGE, checkpoints every batch, and does not write or re-summarize", async () => {
    const projectRoot = await createProjectRoot();
    const initialReport =
      `# 角色卡\n\n### 韩立\n\n- 身份：${"旧身份".repeat(1_000)}\n` +
      `- 关系：${"旧关系".repeat(1_000)}\n`;
    await writeReport(projectRoot, initialReport);
    const defaults = stagedDefaults({ modelInteractionMaxChars: 10_000 });
    let reportWrittenNotifications = 0;
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      expect(request.stage).toBe("merge");
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        currentBatch: { batchId: string };
      };
      return {
        content: "本批字段无需更新。",
        toolCalls: [{
          id: payload.currentBatch.batchId,
          name: "skip_report_card_changes",
          arguments: {
            reason: "本批字段无需更新"
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model, defaults });
    input.onReportWritten = async () => {
      reportWrittenNotifications += 1;
    };

    const result = await runStagedCardPipeline(input);

    expect(result.coverageOutcome).toBe("no_update");
    expect(result.state.candidates[0]?.fieldBatches?.every((batch) => batch.status === "completed")).toBe(true);
    expect(result.state.candidates[0]?.fieldBatches?.every((batch) => batch.changedFieldIds?.length === 0)).toBe(true);
    expect(reportWrittenNotifications).toBe(0);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toBe(initialReport);
    expect(requests.filter((request) => request.stage === "index")).toHaveLength(1);
  });

  it("returns semantic parameter rules plus host-bound fields and repairs an invalid field block", async () => {
    const projectRoot = await createProjectRoot();
    const initialReport =
      `# 角色卡\n\n### 韩立\n\n- 身份：${"旧身份".repeat(4_000)}\n` +
      `- 关系：${"旧关系".repeat(4_000)}\n`;
    await writeReport(projectRoot, initialReport);
    const defaults = stagedDefaults({ modelInteractionMaxChars: 40_000 });
    const parameterErrors: Array<{
      errorCode: string;
      errorMessage: string;
      willRetry: boolean;
      parameterRules: Record<string, unknown>;
    }> = [];
    const correctionToolResults: string[] = [];
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({
          result: "matched",
          matchedCardIds: [payload.indexCards[0]!.cardId],
          reason: "same"
        });
      }

      expect(request.stage).toBe("merge");
      const sourceMessage = [...request.context.messages].reverse().find((message) => message.role === "user");
      const payload = JSON.parse(sourceMessage?.content ?? "{}") as {
        matchedCards: Array<{ cardId: string }>;
        currentBatch: { batchId: string; fields: Array<{ fieldId: string }> };
      };
      const correctionMessage = request.context.messages.at(-1);
      const isCorrection = correctionMessage?.role === "tool";
      if (isCorrection) correctionToolResults.push(correctionMessage.content);
      return {
        content: isCorrection ? "已按工具错误中的完整参数规则修正。" : "本批字段无需更新。",
        toolCalls: [{
          id: `${payload.currentBatch.batchId}-${isCorrection ? "corrected" : "invalid"}`,
          name: isCorrection ? "skip_report_card_changes" : "apply_field_batch_changes",
          arguments: isCorrection
            ? { reason: "本批字段无需更新" }
            : {
                changes: [{
                  targetCardId: payload.matchedCards[0]!.cardId,
                  fieldId: payload.currentBatch.fields[0]!.fieldId,
                  content: "- 错误字段：这不是当前字段的完整同名段块。"
                }],
                cardChangeSummaries: [{ targetCardId: payload.matchedCards[0]!.cardId, summary: "字段更新。" }]
              }
        }]
      };
    });
    const input = baseInput({ projectRoot, model, defaults });
    input.onMergeToolParameterError = async (event) => {
      parameterErrors.push(event);
    };

    const result = await runStagedCardPipeline(input);

    expect(result.coverageOutcome).toBe("no_update");
    expect(parameterErrors.length).toBeGreaterThan(0);
    expect(parameterErrors.every((event) => event.willRetry)).toBe(true);
    expect(parameterErrors.every((event) => event.errorCode === "INVALID_FIELD_CONTENT")).toBe(true);
    expect(parameterErrors.every((event) => event.errorMessage.includes("content 必须包含一个完整且同名的字段块"))).toBe(true);
    expect(correctionToolResults).toHaveLength(parameterErrors.length);
    const feedback = correctionToolResults[0]!;
    for (const parameterName of [
      "outputFileName",
      "candidateId",
      "mergeMode",
      "batchId",
      "expectedReportHash",
      "matchedCardIds",
      "allowedFieldIds",
      "changes",
      "operation",
      "targetCardId",
      "expectedCardHash",
      "fieldId",
      "fieldName",
      "expectedFieldHash",
      "content",
      "skip_report_card_changes",
      "cardChangeSummaries"
    ]) {
      expect(feedback).toContain(parameterName);
    }
    expect(feedback).toContain("INVALID_FIELD_CONTENT");
    expect(feedback).toContain("每条应控制在 200 个 Unicode 字符以内");
    expect(feedback).not.toContain("每条最多 300 个 Unicode 字符");
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toBe(initialReport);
    expect(requests.filter((request) => request.stage === "merge").length).toBe(parameterErrors.length * 2);
  });

  it("keeps coverage as written when all persisted field batches resume only to finish the index", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(
      projectRoot,
      `# 角色卡\n\n### 韩立\n\n- 身份：${"旧身份".repeat(1_000)}\n- 关系：${"旧关系".repeat(1_000)}\n`
    );
    const defaults = stagedDefaults({ modelInteractionMaxChars: 12_000 });
    const fieldBatchResponse = (request: StagedCardPipelineModelRequest): StagedCardPipelineModelResponse => {
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        matchedCards: Array<{ cardId: string }>;
        currentBatch: { batchId: string; fields: Array<{ fieldId: string; fieldName: string; source: string }> };
      };
      const field = payload.currentBatch.fields[0]!;
      const targetCardId = payload.matchedCards[0]!.cardId;
      return {
        content: "",
        toolCalls: [{
          id: payload.currentBatch.batchId,
          name: "apply_field_batch_changes",
          arguments: {
            changes: [field.source === "existing"
              ? {
                  targetCardId,
                  fieldId: field.fieldId,
                  content: `- ${field.fieldName}：已更新`
                }
              : {
                  targetCardId,
                  fieldId: field.fieldId,
                  content: `- ${field.fieldName}：新增事实`
                }],
            cardChangeSummaries: [{ targetCardId, summary: `${field.fieldName} 已更新。` }]
          }
        }]
      };
    };
    const first = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "新字段", "新增事实")] }) };
      }
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      if (request.stage === "index") {
        const body = request.context.messages.map((message) => message.content).join("\n");
        if (body.includes("cardChangeSummaries")) {
          throw new Error("simulated final-index interruption");
        }
        return responseWithSummaries(request);
      }
      return fieldBatchResponse(request);
    });

    await expect(runStagedCardPipeline(baseInput({ projectRoot, model: first.model, defaults }))).rejects.toThrow(
      "simulated final-index interruption"
    );
    expect(first.requests.filter((request) => request.stage === "merge").length).toBeGreaterThan(0);

    const recovered = createModel((request) => {
      if (request.stage === "extract" || request.stage === "match" || request.stage === "merge") {
        throw new Error(`${request.stage} must not repeat after all field batches are persisted`);
      }
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as { cardId: string };
      return { content: JSON.stringify({ summaries: [{ cardId: payload.cardId, summary: "恢复后的最终摘要。" }] }) };
    });

    const result = await runStagedCardPipeline(baseInput({ projectRoot, model: recovered.model, defaults }));

    expect(result.coverageOutcome).toBe("written");
    expect(result.state.candidates[0]?.status).toBe("merged");
    expect(recovered.requests.filter((request) => request.stage === "merge")).toHaveLength(0);
  });

  it("counts estimated output and tool-schema chars before invoking a field merge", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    const defaults = stagedDefaults({ modelInteractionMaxChars: 10_000 });
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      throw new Error(`merge must be rejected by preflight, got ${request.stage}`);
    });
    const input = baseInput({ projectRoot, model, defaults, contextWindowTokens: 1_000, estimatedCharsPerToken: 4 });
    input.toolSchemaChars = 2_200;

    await expect(runStagedCardPipeline(input)).rejects.toMatchObject({
      code: "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED"
    } satisfies Partial<StagedCardPipelineError>);
    expect(requests.some((request) => request.stage === "merge")).toBe(false);
  });

  it("skips an undersized retry model before retrying the exhausted merge on a compatible model", async () => {
    const projectRoot = await createProjectRoot();
    await writeReport(projectRoot, "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n");
    let activeModel: "MiniMax-M3" | "MiniMax-M2.7" | "deepseek-v4-flash" = "MiniMax-M3";
    const { model, requests } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      if (activeModel === "MiniMax-M3") {
        return { content: "missing required merge tool call" };
      }
      if (activeModel === "MiniMax-M2.7") {
        throw new Error("the undersized retry model must be skipped before model invocation");
      }
      const payload = JSON.parse(
        request.context.messages.find((message) => message.role === "user")?.content ?? "{}"
      ) as { matchedCards: Array<{ cardId: string }> };
      return {
        content: "",
        toolCalls: [{
          id: "deepseek-merge",
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId: payload.matchedCards[0]!.cardId,
              content: "### 韩立\n\n- 身份：新身份\n",
              summary: "韩立身份已更新。"
            }]
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model });
    input.resolveContextBudget = () => {
      return activeModel === "MiniMax-M2.7"
        ? { contextWindowTokens: 1, estimatedCharsPerToken: 1, toolSchemaChars: 0 }
        : { contextWindowTokens: 1_000_000, estimatedCharsPerToken: 4, toolSchemaChars: 0 };
    };
    const compatibilityChecks: string[] = [];
    input.retryModelFallback = {
      createSession: () => ({
        maxSwitchesPerRetrySequence: 2,
        switchModel: (event) => {
          expect(event.retryPolicy).toBe("merge_tool_correction");
          activeModel = "MiniMax-M2.7";
          return true;
        }
      }),
      ensureRequestCompatible: (request) => {
        compatibilityChecks.push(`${activeModel}:${request.inputChars}`);
        activeModel = "deepseek-v4-flash";
        return true;
      }
    };

    const result = await runStagedCardPipeline(input);

    expect(result.status).toBe("completed");
    expect(compatibilityChecks).toEqual([expect.stringMatching(/^MiniMax-M2\.7:/u)]);
    expect(requests.filter((request) => request.stage === "merge")).toHaveLength(4);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8"))
      .toContain("- 身份：新身份");
  });

  it("fails clearly when every configured retry model is too small", async () => {
    const projectRoot = await createProjectRoot();
    const { model, requests } = createModel(() => {
      throw new Error("an oversized request must not reach the provider");
    });
    const input = baseInput({
      projectRoot,
      model,
      rawNovelText: "超".repeat(20_000),
      contextWindowTokens: 1,
      estimatedCharsPerToken: 1
    });
    input.retryModelFallback = {
      createSession: () => ({
        maxSwitchesPerRetrySequence: 2,
        switchModel: () => false
      }),
      ensureRequestCompatible: () => false
    };

    await expect(extractStagedCardArtifact(input)).rejects.toMatchObject({
      code: "MODEL_INTERACTION_CONTEXT_BUDGET_EXCEEDED",
      message: expect.stringContaining("no configured retry model has enough context capacity")
    } satisfies Partial<StagedCardPipelineError>);
    expect(requests).toHaveLength(0);
  });

  it("stops after a merge-model response if cancellation arrives before the response is consumed", async () => {
    const projectRoot = await createProjectRoot();
    const initialReport = "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n";
    await writeReport(projectRoot, initialReport);
    let aborted = false;
    let mergeToolExecutions = 0;
    const { model } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        matchedCards: Array<{ cardId: string }>;
      };
      aborted = true;
      return {
        content: "",
        toolCalls: [{
          id: "merge-after-abort",
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId: payload.matchedCards[0]!.cardId,
              content: candidate("韩立", "身份", "新身份").cardMarkdown,
              summary: "新摘要。"
            }]
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model });
    input.shouldAbort = () => aborted;
    input.executeMergeTool = async () => {
      mergeToolExecutions += 1;
      throw new Error("cancelled response must not execute the tool");
    };

    await expect(runStagedCardPipeline(input)).rejects.toMatchObject({
      code: "STAGED_PIPELINE_ABORTED"
    } satisfies Partial<StagedCardPipelineError>);
    expect(mergeToolExecutions).toBe(0);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toBe(initialReport);
  });

  it("rechecks cancellation after waiting for the report lock and before executing the merge tool", async () => {
    const projectRoot = await createProjectRoot();
    const initialReport = "# 角色卡\n\n### 韩立\n\n- 身份：旧身份\n";
    await writeReport(projectRoot, initialReport);
    let aborted = false;
    let mergeToolExecutions = 0;
    const { model } = createModel((request) => {
      if (request.stage === "extract") {
        return { content: JSON.stringify({ cards: [candidate("韩立", "身份", "新身份")] }) };
      }
      if (request.stage === "index") return responseWithSummaries(request);
      if (request.stage === "match") {
        const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
          indexCards: Array<{ cardId: string }>;
        };
        return matchToolResponse({ result: "matched", matchedCardIds: [payload.indexCards[0]!.cardId], reason: "same" });
      }
      const payload = JSON.parse(request.context.messages.at(-1)?.content ?? "{}") as {
        matchedCards: Array<{ cardId: string }>;
      };
      return {
        content: "",
        toolCalls: [{
          id: "merge-after-lock-wait",
          name: "apply_whole_card_changes",
          arguments: {
            changes: [{
              targetCardId: payload.matchedCards[0]!.cardId,
              content: candidate("韩立", "身份", "新身份").cardMarkdown,
              summary: "新摘要。"
            }]
          }
        }]
      };
    });
    const input = baseInput({ projectRoot, model });
    input.shouldAbort = () => aborted;
    input.withReportLock = async (action) => {
      aborted = true;
      return action();
    };
    input.executeMergeTool = async () => {
      mergeToolExecutions += 1;
      throw new Error("cancelled lock acquisition must not execute the tool");
    };

    await expect(runStagedCardPipeline(input)).rejects.toMatchObject({
      code: "STAGED_PIPELINE_ABORTED"
    } satisfies Partial<StagedCardPipelineError>);
    expect(mergeToolExecutions).toBe(0);
    expect(await readFile(path.join(projectRoot, "reports", "[报告]角色卡.md"), "utf8")).toBe(initialReport);
  });
});
