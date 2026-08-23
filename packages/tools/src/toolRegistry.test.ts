import { describe, expect, it } from "vitest";
import {
  getEnabledToolDefinitions,
  getEnabledTools,
  normalizeToolArgumentsForSchema,
  validateToolArguments
} from "./toolRegistry";
import {
  STAGED_CARD_BATCH_MATCH_TOOL_NAME,
  STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME
} from "./toolPolicy";

describe("P0 tool registry", () => {
  it("exposes the configured Reasonix tools in deterministic order", () => {
    expect(
      getEnabledTools([
        "read_file",
        "write_file",
        "edit_file",
        "multi_edit",
        "read_report_excerpt",
        "upsert_report_section",
        "grep",
        "glob",
        "ls",
        "bash",
        "bash_output",
        "wait",
        "kill_shell",
        "mark_no_update"
      ]).map((tool) => tool.name)
    ).toEqual([
      "read_file",
      "write_file",
      "edit_file",
      "multi_edit",
      "read_report_excerpt",
      "upsert_report_section",
      "grep",
      "glob",
      "ls",
      "bash",
      "bash_output",
      "wait",
      "kill_shell",
      "mark_no_update"
    ]);
  });

  it("filters enabled tools while preserving configured order", () => {
    expect(getEnabledTools(["multi_edit", "grep", "ls"]).map((tool) => tool.name)).toEqual(["multi_edit", "grep", "ls"]);
  });

  it("exposes staged-only batch state tool protocols", () => {
    const [batchMatchTool, wholeCardMergeBatchTool] = getEnabledTools([
      STAGED_CARD_BATCH_MATCH_TOOL_NAME,
      STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME
    ]);
    const batchMatchParameters = batchMatchTool?.parameters as any;

    expect(batchMatchTool).toMatchObject({
      name: "submit_batch_match_results",
      parameters: {
        type: "object",
        required: ["results"],
        additionalProperties: false,
        properties: {
          results: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["candidateId", "result", "matchedCardIds", "reason", "createCandidateCard"],
              additionalProperties: false,
              properties: {
                candidateId: { type: "string", minLength: 1 },
                result: { type: "string", enum: ["new", "matched", "uncertain"] },
                matchedCardIds: {
                  type: "array",
                  uniqueItems: true,
                  items: { type: "string", minLength: 1 }
                },
                reason: { type: "string", minLength: 1 },
                createCandidateCard: { type: "boolean" }
              }
            }
          }
        }
      }
    });
    expect(
      batchMatchParameters.properties.results.items.properties.matchedCardIds.description
    ).toContain("同一实体、同一正式卡身份");
    expect(
      batchMatchParameters.properties.results.items.properties.matchedCardIds.description
    ).toContain("其他关系不得填写");
    expect(
      batchMatchParameters.properties.results.items.properties.createCandidateCard.description
    ).toContain("matched 或 uncertain 时必须为 false");
    expect(wholeCardMergeBatchTool).toMatchObject({
      name: "submit_whole_card_merge_batch",
      parameters: {
        type: "object",
        required: ["decisions"],
        additionalProperties: false,
        properties: {
          decisions: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["batchItemId", "outcome", "changes", "rejectedCardIds", "reason"],
              additionalProperties: false,
              properties: {
                batchItemId: { type: "string", minLength: 1 },
                outcome: { type: "string", enum: ["apply", "skip", "reject"] },
                changes: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["targetCardId", "content", "summary"],
                    additionalProperties: false,
                    properties: {
                      targetCardId: { type: "string", minLength: 1 },
                      content: { type: "string", minLength: 1 },
                      summary: { type: "string", minLength: 1 }
                    }
                  }
                },
                rejectedCardIds: {
                  type: "array",
                  uniqueItems: true,
                  items: { type: "string", minLength: 1 }
                },
                reason: { type: "string", minLength: 1 }
              }
            }
          }
        }
      }
    });

    expect(validateToolArguments(batchMatchTool!.parameters, {
      results: [{
        candidateId: "candidate-0001",
        result: "matched",
        matchedCardIds: ["card-0001"],
        reason: "同一核心实体。",
        createCandidateCard: false
      }]
    })).toEqual([]);
    expect(validateToolArguments(wholeCardMergeBatchTool!.parameters, {
      decisions: [{
        batchItemId: "batch-item-0001",
        outcome: "apply",
        changes: [{
          targetCardId: "card-0001",
          content: "### 韩立\n\n- 身份：修士\n",
          summary: "韩立的身份已更新。"
        }],
        rejectedCardIds: [],
        reason: "候选证据补充了身份。"
      }]
    })).toEqual([]);
  });

  it("exposes Reasonix JSON Schema parameter definitions for tool calling", () => {
    const tools = getEnabledTools([
      "read_file",
      "edit_file",
      "multi_edit",
      "bash_output",
      "wait",
      "mark_no_update",
      "submit_match_result",
      "read_report_excerpt",
      "apply_whole_card_changes",
      "apply_field_batch_changes",
      "skip_report_card_changes",
      "upsert_report_section"
    ]);

    expect(tools[0].parameters).toMatchObject({
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer" },
        limit: { type: "integer" }
      },
      required: ["path"]
    });
    expect(tools[1].parameters).toMatchObject({
      type: "object",
      properties: {
        old_string: { type: "string" },
        new_string: { type: "string" }
      },
      required: ["path", "old_string", "new_string"]
    });
    expect(JSON.stringify(tools[2].parameters)).toContain("replace_all");
    expect(tools[3].parameters).toMatchObject({
      type: "object",
      properties: {
        job_id: { type: "string" }
      },
      required: ["job_id"]
    });
    expect(JSON.stringify(tools[4].parameters)).toContain("timeout_seconds");
    expect(tools[5].parameters).toMatchObject({
      type: "object",
      properties: {
        path: { type: "string" },
        reason: { type: "string" }
      },
      required: ["path", "reason"],
      additionalProperties: false
    });
    expect(tools[6].parameters).toMatchObject({
      type: "object",
      properties: {
        result: { type: "string", enum: ["new", "matched", "uncertain"] },
        matchedCardIds: { type: "array", uniqueItems: true, items: { type: "string" } },
        reason: { type: "string" },
        createCandidateCard: { type: "boolean" }
      },
      required: ["result", "matchedCardIds", "reason", "createCandidateCard"],
      additionalProperties: false
    });
    expect(tools[7].parameters).toMatchObject({
      type: "object",
      properties: {
        outputFileName: { type: "string" },
        queries: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["cardName", "fields"],
            additionalProperties: false,
            properties: {
              cardName: { type: "string" },
              fields: { type: "array", minItems: 1, items: { type: "string" } }
            }
          }
        },
        maxChars: { type: "integer", minimum: 500, maximum: 20000 }
      },
      required: ["outputFileName", "queries"],
      additionalProperties: false
    });
    const upsertTool = tools.find((tool) => tool.name === "upsert_report_section");
    expect(upsertTool?.parameters).toMatchObject({
      type: "object",
      properties: {
        outputFileName: { type: "string" },
        updates: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["cardName", "content"],
            additionalProperties: false,
            properties: {
              operation: { type: "string", enum: ["add_card", "add_field", "replace_field"] },
              cardName: { type: "string" },
              fieldName: { type: "string" },
              content: { type: "string" }
            }
          }
        }
      },
      required: ["outputFileName", "updates"],
      additionalProperties: false
    });
    const upsertParameters = upsertTool?.parameters as
      | {
          properties: {
            updates: {
              description?: string;
              items: {
                properties: {
                  content: { description?: string };
                };
              };
            };
          };
        }
      | undefined;
    const updatesSchema = upsertParameters?.properties.updates;
    const contentSchema = updatesSchema?.items.properties.content;
    expect(updatesSchema?.description).toContain("add_card");
    expect(updatesSchema?.description).toContain("add_field");
    expect(updatesSchema?.description).toContain("replace_field");
    expect(updatesSchema?.description).not.toContain("要替换的字段块数组");
    expect(contentSchema?.description).toMatch(/add_card|卡片/u);
    expect(contentSchema?.description).not.toContain("必须以 - 字段名");
    expect(JSON.stringify(upsertTool?.parameters)).not.toContain("old_string");
    expect(JSON.stringify(upsertTool?.parameters)).not.toContain("sectionId");
    expect(JSON.stringify(upsertTool?.parameters)).not.toContain("writeMode");

    const wholeCardTool = tools.find((tool) => tool.name === "apply_whole_card_changes");
    expect(wholeCardTool?.parameters).toMatchObject({
      type: "object",
      properties: {
        changes: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["targetCardId", "content", "summary"],
            additionalProperties: false,
            properties: {
              targetCardId: { type: "string" },
              content: { type: "string" },
              summary: { type: "string" }
            }
          }
        }
      },
      required: ["changes"],
      additionalProperties: false
    });
    expect(JSON.stringify(wholeCardTool?.parameters)).not.toMatch(/Hash|candidateId|mergeMode|outputFileName/u);

    const fieldBatchTool = tools.find((tool) => tool.name === "apply_field_batch_changes");
    expect(fieldBatchTool?.parameters).toMatchObject({
      type: "object",
      properties: {
        changes: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["targetCardId", "fieldId", "content"],
            additionalProperties: false
          }
        },
        cardChangeSummaries: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["targetCardId", "summary"],
            additionalProperties: false
          }
        }
      },
      required: ["changes", "cardChangeSummaries"],
      additionalProperties: false
    });
    expect(JSON.stringify(fieldBatchTool?.parameters)).not.toMatch(/Hash|operation|fieldName|allowedFieldIds/u);

    const skipTool = tools.find((tool) => tool.name === "skip_report_card_changes");
    expect(skipTool?.parameters).toEqual({
      type: "object",
      properties: {
        reason: { type: "string", minLength: 1, description: expect.any(String) }
      },
      required: ["reason"],
      additionalProperties: false
    });
  });

  it("describes read_report_excerpt as card field block reading", () => {
    const [tool] = getEnabledTools(["read_report_excerpt"]);

    expect(tool.description).toContain("卡片字段块");
    expect(tool.description).toContain("cardName");
    expect(tool.description).toContain("fields");
  });

  it("exposes canonical tool definition sources without OpenAI wrappers", () => {
    const [tool] = getEnabledToolDefinitions(["upsert_report_section"]);

    expect(tool).toMatchObject({
      name: "upsert_report_section",
      description: expect.stringContaining("字段块"),
      inputSchema: {
        type: "object",
        properties: {
          updates: {
            type: "array",
            items: { type: "object" }
          }
        }
      }
    });
    expect(JSON.stringify(tool)).not.toContain("\"function\"");
    expect(JSON.stringify(tool)).not.toContain("\"parameters\"");
    expect(getEnabledTools(["upsert_report_section"])[0].parameters).toEqual(tool.inputSchema);
  });

  it("applies the configured staged-card summary target and hard limit to merge tool schemas", () => {
    const tools = getEnabledToolDefinitions(
      [
        "apply_whole_card_changes",
        "apply_field_batch_changes",
        STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME
      ],
      { stagedCardSummary: { targetChars: 200, maxChars: 300 } }
    );

    const wholeCardSchema = tools[0]?.inputSchema as any;
    const wholeCardSummary = wholeCardSchema.properties.changes.items.properties.summary;
    expect(wholeCardSummary).toMatchObject({
      type: "string",
      maxLength: 300,
      description: expect.stringContaining("200 个 Unicode 字符以内")
    });

    const fieldBatchSchema = tools[1]?.inputSchema as any;
    const fieldBatchSummary =
      fieldBatchSchema.properties.cardChangeSummaries.items.properties.summary;
    expect(fieldBatchSummary).toMatchObject({
      type: "string",
      maxLength: 300,
      description: expect.stringContaining("200 个 Unicode 字符以内")
    });

    const wholeCardMergeBatchSchema = tools[2]?.inputSchema as any;
    const wholeCardMergeBatchSummary =
      wholeCardMergeBatchSchema.properties.decisions.items.properties.changes.items.properties.summary;
    expect(wholeCardMergeBatchSummary).toMatchObject({
      type: "string",
      maxLength: 300,
      description: expect.stringContaining("200 个 Unicode 字符以内")
    });

    expect(JSON.stringify(tools)).not.toContain("应控制在 300 个 Unicode 字符以内");
  });

  it("makes staged-card tool semantics explicit without freezing request-scoped IDs", () => {
    const tools = Object.fromEntries(
      getEnabledTools([
        "submit_match_result",
        "apply_whole_card_changes",
        "apply_field_batch_changes",
        "skip_report_card_changes",
        "reject_report_card_match"
      ]).map((tool) => [tool.name, tool])
    ) as Record<string, { description: string; parameters: any }>;

    for (const name of Object.keys(tools)) {
      expect(tools[name]?.description).not.toMatch(/staged-card-v\d+/u);
      expect(JSON.stringify(tools[name])).not.toMatch(/staged-card-v\d+/u);
    }

    const matchSchema = tools.submit_match_result.parameters;
    expect(matchSchema.properties.result).toMatchObject({
      type: "string",
      enum: ["new", "matched", "uncertain"]
    });
    expect(matchSchema.properties.matchedCardIds).toMatchObject({
      type: "array",
      uniqueItems: true,
      items: { type: "string", minLength: 1 }
    });
    expect(matchSchema.properties.matchedCardIds.description).toContain("同一实体、同一正式卡身份");
    expect(matchSchema.properties.matchedCardIds.description).toContain("其他关系不得填写");
    expect(matchSchema.properties.reason).toMatchObject({ type: "string", minLength: 1 });
    expect(matchSchema.properties.createCandidateCard).toMatchObject({ type: "boolean" });
    expect(matchSchema.properties.createCandidateCard.description).toContain(
      "matched 或 uncertain 时必须为 false"
    );

    const wholeSchema = tools.apply_whole_card_changes.parameters;
    const wholeChange = wholeSchema.properties.changes.items;
    expect(wholeSchema.properties.changes).toMatchObject({ type: "array", minItems: 1 });
    expect(wholeChange.properties.targetCardId).toMatchObject({ type: "string", minLength: 1 });
    expect(wholeChange.properties.content).toMatchObject({ type: "string", minLength: 1 });
    expect(wholeChange.properties.content.description).toContain("完整单卡 Markdown");
    expect(wholeChange.properties.content.description).toContain("受保护的卡片标题");
    expect(wholeChange.properties.content.description).toContain("不能只提交变更片段");

    const fieldSchema = tools.apply_field_batch_changes.parameters;
    const fieldChange = fieldSchema.properties.changes.items;
    const fieldSummary = fieldSchema.properties.cardChangeSummaries.items;
    expect(fieldSchema.properties.changes).toMatchObject({ type: "array", minItems: 1 });
    expect(fieldSchema.properties.cardChangeSummaries).toMatchObject({ type: "array", minItems: 1 });
    expect(fieldChange.properties.targetCardId).toMatchObject({ type: "string", minLength: 1 });
    expect(fieldChange.properties.fieldId).toMatchObject({ type: "string", minLength: 1 });
    expect(fieldChange.properties.content).toMatchObject({ type: "string", minLength: 1 });
    expect(fieldChange.properties.content.description).toContain("完整、未截断的字段块");
    expect(fieldChange.properties.content.description).toContain("不得只提交增量片段");
    expect(fieldSummary.properties.targetCardId).toMatchObject({ type: "string", minLength: 1 });
    expect(fieldSummary.properties.summary).toMatchObject({ type: "string", minLength: 1 });

    const skipSchema = tools.skip_report_card_changes.parameters;
    expect(skipSchema.properties.reason).toMatchObject({ type: "string", minLength: 1 });

    const rejectSchema = tools.reject_report_card_match.parameters;
    expect(rejectSchema.required).toEqual(["rejectedCardIds", "reason"]);
    expect(rejectSchema.properties.rejectedCardIds).toMatchObject({
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { type: "string", minLength: 1 }
    });
    expect(rejectSchema.properties.identityDecisions).toMatchObject({
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["targetCardId", "relation"],
        additionalProperties: false,
        properties: {
          targetCardId: { type: "string", minLength: 1 },
          relation: {
            type: "string",
            enum: ["different_core_entity", "same_core_entity"]
          }
        }
      }
    });

    for (const schema of [
      matchSchema.properties.matchedCardIds.items,
      wholeChange.properties.targetCardId,
      fieldChange.properties.targetCardId,
      fieldChange.properties.fieldId,
      fieldSummary.properties.targetCardId
    ]) {
      expect(schema).not.toHaveProperty("enum");
    }
  });

  it("reports nested array schema violations with stable paths", () => {
    const errors = validateToolArguments(
      {
        type: "object",
        properties: {
          updates: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                cardName: { type: "string" },
                fieldName: { type: "string" },
                content: { type: "string" }
              },
              required: ["cardName", "fieldName", "content"],
              additionalProperties: false
            }
          }
        },
        required: ["updates"],
        additionalProperties: false
      },
      { updates: "韩立,核心性格" }
    );

    expect(errors).toEqual([{ path: "$.updates", message: "必须是数组" }]);
  });

  it("normalizes JSON-stringified container fields according to schema", () => {
    const schema = {
      type: "object",
      properties: {
        updates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              cardName: { type: "string" },
              tags: { type: "array", items: { type: "string" } }
            }
          }
        },
        rawText: { type: "string" }
      }
    };

    expect(
      normalizeToolArgumentsForSchema(schema, {
        updates: JSON.stringify([{ cardName: "韩立", tags: JSON.stringify(["谨慎"]) }]),
        rawText: JSON.stringify(["保持字符串"])
      })
    ).toEqual({
      updates: [{ cardName: "韩立", tags: ["谨慎"] }],
      rawText: "[\"保持字符串\"]"
    });

    expect(normalizeToolArgumentsForSchema(schema, { updates: "韩立,核心性格" })).toEqual({
      updates: "韩立,核心性格"
    });
  });

  it("normalizes concatenated JSON object arguments by merging object chunks", () => {
    const schema = {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" }
      },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false
    };

    expect(
      normalizeToolArgumentsForSchema(
        schema,
        '{}{"path":"[报告]NPC性格与代表事件.md","old_string":"- 核心性格：旧内容。","new_string":"- 核心性格：谨慎行事。"}'
      )
    ).toEqual({
      path: "[报告]NPC性格与代表事件.md",
      old_string: "- 核心性格：旧内容。",
      new_string: "- 核心性格：谨慎行事。"
    });

    expect(
      normalizeToolArgumentsForSchema(
        schema,
        '{"path":"[报告]NPC性格与代表事件.md"}{"old_string":"旧","new_string":"新"}'
      )
    ).toEqual({
      path: "[报告]NPC性格与代表事件.md",
      old_string: "旧",
      new_string: "新"
    });
  });

  it("reports missing required fields and extra object fields", () => {
    const errors = validateToolArguments(
      {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false
      },
      { extra: true }
    );

    expect(errors).toEqual([
      { path: "$.path", message: "缺少必填字段" },
      { path: "$.extra", message: "不允许额外字段" }
    ]);
  });

  it("reports numeric minimum and maximum violations used by current tool schemas", () => {
    const errors = validateToolArguments(
      {
        type: "object",
        properties: {
          offset: { type: "integer", minimum: 0 },
          maxChars: { type: "integer", minimum: 500, maximum: 20000 }
        }
      },
      { offset: -1, maxChars: 30000 }
    );

    expect(errors).toEqual([
      { path: "$.offset", message: "不能小于 0" },
      { path: "$.maxChars", message: "不能大于 20000" }
    ]);
  });

  it("describes upsert_report_section as field-block writing without old_string", () => {
    const [tool] = getEnabledTools(["upsert_report_section"]);

    expect(tool.description).toContain("add_card");
    expect(tool.description).toContain("add_field");
    expect(tool.description).toContain("replace_field");
    expect(tool.description).toContain("已存在");
    expect(tool.description).not.toContain("不隐式" + "创建新卡片或新字段");
  });

  it("describes mark_no_update as recording an outcome without writing a report", () => {
    const [markNoUpdateTool] = getEnabledTools(["mark_no_update"]);

    expect(markNoUpdateTool.description).toContain("Record that a selected report has no new information");
    expect(markNoUpdateTool.description).not.toContain("Create");
  });

  it("describes write_file with the Reasonix overwrite semantics", () => {
    const [writeFileTool] = getEnabledTools(["write_file"]);

    expect(writeFileTool.description).toContain("overwriting existing content");
  });

  it("surfaces the Reasonix report-inventory guidance in registry descriptions", () => {
    const tools = getEnabledTools(["glob", "ls", "bash", "read_file"]);

    expect(tools.find((tool) => tool.name === "glob")?.description).toContain("报告是否存在已由宿主清单提供");
    expect(tools.find((tool) => tool.name === "ls")?.description).toContain("不要用 glob/ls/bash 查找报告");
    expect(tools.find((tool) => tool.name === "bash")?.description).toContain("不要用 glob/ls/bash 查找报告");
    expect(tools.find((tool) => tool.name === "read_file")?.description).toContain(
      "读取已有报告时，优先根据 grep 命中行用 offset/limit 读取必要上下文"
    );
  });

  it("fails clearly for unknown tool names", () => {
    expect(() => getEnabledTools(["read_file", "unknown_tool"])).toThrow(/Unknown tool: unknown_tool/u);
  });
});
