import {
  classifyToolEffects,
  STAGED_CARD_BATCH_MATCH_TOOL_NAME,
  STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME,
  type BuiltinToolName
} from "./toolPolicy";
import { Workspace } from "./reasonix/workspace";

export interface JsonSchema {
  type: "object" | "array" | "string" | "number" | "boolean" | "integer";
  description?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

export interface ToolSchema {
  name: BuiltinToolName;
  description: string;
  parameters: unknown;
}

export interface ToolDefinitionSource {
  name: BuiltinToolName;
  description: string;
  inputSchema: unknown;
}

export interface ToolValidationError {
  path: string;
  message: string;
}

export interface ToolSchemaOptions {
  stagedCardSummary?: {
    targetChars: number;
    maxChars: number;
  };
}

const stringSchema = (description: string): JsonSchema => ({ type: "string", description });

const MARK_NO_UPDATE_TOOL: ToolSchema = {
  name: "mark_no_update",
  description: "Record that a selected report has no new information for the current window without writing a report file.",
  parameters: {
    type: "object",
    properties: {
      path: stringSchema("Selected report file name under the reports root."),
      reason: stringSchema("Short reason why the current window has no new information for this report.")
    },
    required: ["path", "reason"],
    additionalProperties: false
  }
};

const SUBMIT_MATCH_RESULT_TOOL: ToolSchema = {
  name: "submit_match_result",
  description:
    "提交当前候选卡片与正式报告索引的同一身份匹配结论。matchedCardIds 不能承载关系更新；new 必须创建候选自身，matched 或 uncertain 不得另建候选卡。",
  parameters: {
    type: "object",
    properties: {
      result: {
        type: "string",
        enum: ["new", "matched", "uncertain"],
        description: "匹配结论：new 表示索引中没有同一身份卡片，matched 表示已确认同一身份，uncertain 表示存在疑似同一身份卡片但不能完全确认。"
      },
      matchedCardIds: {
        type: "array",
        items: { type: "string", minLength: 1 },
        uniqueItems: true,
        description: "当前正式报告索引中与候选卡片属于同一实体、同一正式卡身份的全部 cardId；单纯提及、所属、包含、交易、因果或其他关系不得填写。不得重复；result 为 matched 或 uncertain 时至少填写一个，result 为 new 时必须为空数组。"
      },
      reason: {
        type: "string",
        minLength: 1,
        description: "非空的简短理由，说明名称、摘要和候选卡片内容如何支持该匹配结论。"
      },
      createCandidateCard: {
        type: "boolean",
        description: "是否创建候选自身：result 为 new 时必须为 true；matched 或 uncertain 时必须为 false。关系影响不能通过该字段授权更新其他卡。"
      }
    },
    required: ["result", "matchedCardIds", "reason", "createCandidateCard"],
    additionalProperties: false
  }
};

const SUBMIT_BATCH_MATCH_RESULTS_TOOL: ToolSchema = {
  name: STAGED_CARD_BATCH_MATCH_TOOL_NAME,
  description:
    "批量提交当前 staged 候选组的同一身份匹配结论。每个 candidateId 必须恰好提交一项；new 必须创建候选自身，matched 或 uncertain 不得另建候选卡。",
  parameters: {
    type: "object",
    properties: {
      results: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            candidateId: {
              type: "string",
              minLength: 1,
              description: "当前批次中的候选卡 ID。"
            },
            result: {
              type: "string",
              enum: ["new", "matched", "uncertain"],
              description: "匹配结论。"
            },
            matchedCardIds: {
              type: "array",
              items: { type: "string", minLength: 1 },
              uniqueItems: true,
              description: "与该候选属于同一实体、同一正式卡身份的正式卡 cardId；单纯提及、所属、包含、交易、因果或其他关系不得填写；new 时必须为空数组。"
            },
            reason: {
              type: "string",
              minLength: 1,
              description: "支持该匹配结论的非空简短理由。"
            },
            createCandidateCard: {
              type: "boolean",
              description: "是否创建候选自身：new 时必须为 true；matched 或 uncertain 时必须为 false。"
            }
          },
          required: ["candidateId", "result", "matchedCardIds", "reason", "createCandidateCard"],
          additionalProperties: false
        }
      }
    },
    required: ["results"],
    additionalProperties: false
  }
};

const SUBMIT_WHOLE_CARD_MERGE_BATCH_TOOL: ToolSchema = {
  name: STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME,
  description:
    "批量提交当前 staged 整卡合并组的状态决策。每个 batchItemId 必须恰好提交一项 apply、skip 或 reject 决策；该工具只提交决策，不直接写入报告。",
  parameters: {
    type: "object",
    properties: {
      decisions: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            batchItemId: {
              type: "string",
              minLength: 1,
              description: "当前整卡合并批次中的项目 ID。"
            },
            outcome: {
              type: "string",
              enum: ["apply", "skip", "reject"],
              description: "apply 提交整卡变更，skip 表示无需更新，reject 表示匹配目标错误。"
            },
            changes: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  targetCardId: { type: "string", minLength: 1 },
                  content: {
                    type: "string",
                    minLength: 1,
                    description: "该目标卡更新后的完整单卡 Markdown。"
                  },
                  summary: {
                    type: "string",
                    minLength: 1,
                    description: "基于更新结果正文重评的一句话摘要。"
                  }
                },
                required: ["targetCardId", "content", "summary"],
                additionalProperties: false
              },
              description: "apply 时的完整整卡变更；skip 或 reject 时应为空数组。"
            },
            rejectedCardIds: {
              type: "array",
              items: { type: "string", minLength: 1 },
              uniqueItems: true,
              description: "reject 时被否决的匹配目标；apply 或 skip 时应为空数组。"
            },
            reason: {
              type: "string",
              minLength: 1,
              description: "支持该批项决策的非空简短理由。"
            }
          },
          required: ["batchItemId", "outcome", "changes", "rejectedCardIds", "reason"],
          additionalProperties: false
        }
      }
    },
    required: ["decisions"],
    additionalProperties: false
  }
};

const BUILTIN_TOOLS = new Map<string, ToolSchema>([
  ...new Workspace().tools().map((tool) => [
    tool.name,
    {
      name: tool.name as BuiltinToolName,
      description: tool.description(),
      parameters: tool.schema()
    } satisfies ToolSchema
  ] as const),
  ["submit_match_result", SUBMIT_MATCH_RESULT_TOOL],
  [STAGED_CARD_BATCH_MATCH_TOOL_NAME, SUBMIT_BATCH_MATCH_RESULTS_TOOL],
  [STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME, SUBMIT_WHOLE_CARD_MERGE_BATCH_TOOL],
  ["mark_no_update", MARK_NO_UPDATE_TOOL]
]);

function applyStagedCardSummarySchema(
  value: unknown,
  contract: NonNullable<ToolSchemaOptions["stagedCardSummary"]>,
  propertyName?: string
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => applyStagedCardSummarySchema(item, contract));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  const record = value as Record<string, unknown>;
  const mapped = Object.fromEntries(
    Object.entries(record).map(([key, child]) => [
      key,
      applyStagedCardSummarySchema(child, contract, key)
    ])
  );
  if (propertyName === "summary" && record.type === "string") {
    return {
      ...mapped,
      description: `一句话摘要，应控制在 ${contract.targetChars} 个 Unicode 字符以内。`,
      maxLength: contract.maxChars
    };
  }
  return mapped;
}

function configureToolSchema(tool: ToolSchema, options?: ToolSchemaOptions): ToolSchema {
  const contract = options?.stagedCardSummary;
  if (
    contract === undefined ||
    (tool.name !== "apply_whole_card_changes" &&
      tool.name !== "apply_field_batch_changes" &&
      tool.name !== STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME)
  ) {
    return tool;
  }
  return {
    ...tool,
    parameters: applyStagedCardSummarySchema(tool.parameters, contract)
  };
}

export function getEnabledTools(enabledNames: string[], options?: ToolSchemaOptions): ToolSchema[] {
  for (const name of enabledNames) {
    classifyToolEffects(name);
  }

  return enabledNames.map((name) => {
    const tool = BUILTIN_TOOLS.get(name);
    if (tool === undefined) {
      throw new Error(`Unknown tool: ${name}`);
    }
    return configureToolSchema(tool, options);
  });
}

export function getEnabledToolDefinitions(
  enabledNames: string[],
  options?: ToolSchemaOptions
): ToolDefinitionSource[] {
  return getEnabledTools(enabledNames, options).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters
  }));
}

export function validateToolArguments(schema: unknown, value: unknown): ToolValidationError[] {
  return validateJsonSchemaValue(schema, value, "$");
}

export function normalizeToolArgumentsForSchema(schema: unknown, value: unknown): unknown {
  return normalizeJsonSchemaValue(schema, value);
}

export function parseConcatenatedJsonObjectString(value: string): Record<string, unknown> | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return undefined;
  }

  const chunks: Array<Record<string, unknown>> = [];
  let index = 0;
  while (index < trimmed.length) {
    while (index < trimmed.length && /\s/u.test(trimmed[index] ?? "")) {
      index += 1;
    }
    if (index >= trimmed.length) {
      break;
    }
    if (trimmed[index] !== "{") {
      return undefined;
    }

    const endIndex = findJsonValueEnd(trimmed, index);
    if (endIndex === undefined) {
      return undefined;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed.slice(index, endIndex)) as unknown;
    } catch {
      return undefined;
    }
    if (!isPlainJsonObject(parsed)) {
      return undefined;
    }
    chunks.push(parsed);
    index = endIndex;
  }

  return chunks.length === 0 ? undefined : Object.assign({}, ...chunks);
}

function normalizeJsonSchemaValue(schema: unknown, value: unknown): unknown {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return value;
  }

  const record = schema as Record<string, unknown>;
  const type = record.type;

  if (type === "object") {
    const objectValue = parseJsonContainerString(value, "object") ?? value;
    if (objectValue === null || typeof objectValue !== "object" || Array.isArray(objectValue)) {
      return objectValue;
    }

    const properties = objectRecord(record.properties);
    const valueRecord = objectValue as Record<string, unknown>;
    let changed = false;
    const normalized: Record<string, unknown> = {};

    for (const [key, childValue] of Object.entries(valueRecord)) {
      const childSchema = properties[key];
      const normalizedChild =
        childSchema === undefined ? childValue : normalizeJsonSchemaValue(childSchema, childValue);
      normalized[key] = normalizedChild;
      changed ||= normalizedChild !== childValue;
    }

    return changed ? normalized : objectValue;
  }

  if (type === "array") {
    const arrayValue = parseJsonContainerString(value, "array") ?? value;
    if (!Array.isArray(arrayValue)) {
      return arrayValue;
    }

    let changed = false;
    const normalized = arrayValue.map((item) => {
      const normalizedItem = normalizeJsonSchemaValue(record.items, item);
      changed ||= normalizedItem !== item;
      return normalizedItem;
    });

    return changed ? normalized : arrayValue;
  }

  return value;
}

function parseJsonContainerString(value: unknown, expectedType: "array" | "object"): unknown {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  if (expectedType === "object") {
    return parseConcatenatedJsonObjectString(trimmed);
  }

  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function findJsonValueEnd(value: string, startIndex: number): number | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = startIndex; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }

    if (char === "\"") {
      inString = true;
      continue;
    }
    if (char === "{" || char === "[") {
      depth += 1;
      continue;
    }
    if (char !== "}" && char !== "]") {
      continue;
    }

    depth -= 1;
    if (depth === 0) {
      return index + 1;
    }
    if (depth < 0) {
      return undefined;
    }
  }

  return undefined;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateJsonSchemaValue(schema: unknown, value: unknown, path: string): ToolValidationError[] {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return [];
  }

  const record = schema as Record<string, unknown>;
  const type = record.type;

  if (type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return [{ path, message: "必须是对象" }];
    }

    const valueRecord = value as Record<string, unknown>;
    const required = stringArray(record.required);
    const properties = objectRecord(record.properties);
    const missing = required
      .filter((key) => !(key in valueRecord))
      .map((key) => ({ path: `${path}.${key}`, message: "缺少必填字段" }));
    const extra =
      record.additionalProperties === false
        ? Object.keys(valueRecord)
            .filter((key) => !(key in properties))
            .map((key) => ({ path: `${path}.${key}`, message: "不允许额外字段" }))
        : [];
    const nested = Object.entries(properties).flatMap(([key, childSchema]) =>
      key in valueRecord ? validateJsonSchemaValue(childSchema, valueRecord[key], `${path}.${key}`) : []
    );

    return [...missing, ...extra, ...nested];
  }

  if (type === "array") {
    if (!Array.isArray(value)) {
      return [{ path, message: "必须是数组" }];
    }

    const minItems = typeof record.minItems === "number" ? record.minItems : undefined;
    const lengthErrors =
      minItems !== undefined && value.length < minItems
        ? [{ path, message: `数组长度不能少于 ${minItems}` }]
        : [];
    const itemErrors = value.flatMap((item, index) => validateJsonSchemaValue(record.items, item, `${path}[${index}]`));

    return [...lengthErrors, ...itemErrors];
  }

  if (type === "string") {
    return typeof value === "string" ? [] : [{ path, message: "必须是字符串" }];
  }

  if (type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      return [{ path, message: "必须是整数" }];
    }

    return validateNumberBounds(record, value, path);
  }

  if (type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return [{ path, message: "必须是数字" }];
    }

    return validateNumberBounds(record, value, path);
  }

  if (type === "boolean") {
    return typeof value === "boolean" ? [] : [{ path, message: "必须是布尔值" }];
  }

  return [];
}

function objectRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  return {};
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function validateNumberBounds(
  schema: Record<string, unknown>,
  value: number,
  path: string
): ToolValidationError[] {
  const minimum = typeof schema.minimum === "number" ? schema.minimum : undefined;
  const maximum = typeof schema.maximum === "number" ? schema.maximum : undefined;

  return [
    ...(minimum !== undefined && value < minimum ? [{ path, message: `不能小于 ${minimum}` }] : []),
    ...(maximum !== undefined && value > maximum ? [{ path, message: `不能大于 ${maximum}` }] : [])
  ];
}
