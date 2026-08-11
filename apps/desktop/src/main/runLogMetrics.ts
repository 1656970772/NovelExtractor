import { Buffer } from "node:buffer";
import { TOOL_LOOP_ROUND_REASON_LABELS, type ToolLoopRoundReason } from "./toolErrorClassification";

export type RunLogMetrics = {
  modelRequestCount: number;
  toolCallCountByName: Record<string, number>;
  recoverableRetryCount: number;
  unsafePathCount: number;
  invalidArgumentsCount: number;
  unknownToolFailures: string[];
  roundReasonCounts: Record<string, number>;
  fullReportReadCount: number;
  windowTextReferenceCount: number;
  expandedToolSchemaCount: number;
  systemMessageChars: number;
  fullLogBytes: number;
};

type ToolCallBlock = {
  name: string;
  body: string;
};

const SIMPLE_READ_FILE_LABEL = "读取文件：";

const SIMPLE_TOOL_CALL_LABELS: Record<string, string> = {
  [SIMPLE_READ_FILE_LABEL]: "read_file",
  "查找报告文件：": "glob",
  "搜索文件：": "grep",
  "列出目录：": "ls",
  "读取报告字段：": "read_report_excerpt",
  "更新报告字段：": "upsert_report_section",
  "写入报告：": "write_file",
  "更新报告：": "edit_file",
  "批量更新报告：": "multi_edit",
  "标记无新增：": "mark_no_update",
  "执行命令：": "bash",
  "读取后台命令输出：": "bash_output",
  "等待后台任务完成": "wait",
  "终止后台任务：": "kill_shell"
};

function countMatches(text: string, pattern: RegExp): number {
  return Array.from(text.matchAll(pattern)).length;
}

function incrementCount(counts: Record<string, number>, key: string, amount = 1): void {
  counts[key] = (counts[key] ?? 0) + amount;
}

function countModelRequests(logText: string): number {
  const fullLogCount = countMatches(logText, /\[[^\]\r\n]+\]\[大模型请求\]\[Prompt\]/gu);
  if (fullLogCount > 0) {
    // full/simple 拼接同一运行时，full 标签是权威来源，simple 摘要不再参与计数以避免双计数。
    return fullLogCount;
  }

  const providerBodyCount = countMatches(logText, /\[[^\]\r\n]+\]\[大模型请求\]\[ProviderBody\]/gu);
  if (providerBodyCount > 0) {
    return providerBodyCount;
  }

  return countMatches(logText, /请求模型：窗口\s+[^，,\r\n]+[，,]第\s+\d+\s+轮/gu);
}

function countToolCallsByName(logText: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const fullLogMatches = Array.from(logText.matchAll(/\[[^\]\r\n]+\]\[工具调用\]\[([^\]\r\n]+)\]/gu));
  if (fullLogMatches.length > 0) {
    // full/simple 拼接同一运行时，full 标签是权威来源，simple 摘要不再参与计数以避免双计数。
    for (const match of fullLogMatches) {
      incrementCount(counts, match[1]);
    }
    return counts;
  }

  for (const [label, toolName] of Object.entries(SIMPLE_TOOL_CALL_LABELS)) {
    const count = countMatches(logText, new RegExp(escapeRegExp(label), "gu"));
    if (count > 0) {
      counts[toolName] = count;
    }
  }

  for (const match of logText.matchAll(/调用工具：([a-zA-Z0-9_-]+)/gu)) {
    incrementCount(counts, match[1]);
  }

  return counts;
}

function countRecoverableRetries(logText: string): number {
  const classificationCount = countMatches(logText, /^\s*classification:\s*recoverable_by_model\s*$/gmu);
  if (classificationCount > 0) {
    return classificationCount;
  }

  const recoverableFlagCount = countMatches(logText, /^\s*是否可恢复错误:\s*true\s*$/gmu);
  if (recoverableFlagCount > 0) {
    return recoverableFlagCount;
  }

  return countMatches(logText, /返回可恢复错误/gu);
}

function parseUnknownToolFailures(logText: string): string[] {
  const names = new Set<string>();
  for (const match of logText.matchAll(/Tool is not enabled:\s*([^\s,，.;。"'`]+)/giu)) {
    const toolName = match[1].trim();
    if (toolName !== "") {
      names.add(toolName);
    }
  }
  return [...names].sort();
}

function parseRoundReasonCounts(logText: string): Record<string, number> {
  const simpleCounts = parseSimpleRoundReasonCounts(logText);
  if (Object.keys(simpleCounts).length > 0) {
    return simpleCounts;
  }

  return parseFullRoundReasonCounts(logText);
}

function parseSimpleRoundReasonCounts(logText: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const match of logText.matchAll(/多轮原因：([^\r\n]+)/gu)) {
    const summary = match[1].trim();
    if (summary === "无") {
      continue;
    }

    for (const item of summary.split(/[，,]/u)) {
      const itemMatch = item.trim().match(/^(.+?)\s+(\d+)\s*次$/u);
      if (!itemMatch) {
        continue;
      }
      incrementCount(counts, itemMatch[1].trim(), Number(itemMatch[2]));
    }
  }
  return counts;
}

function parseFullRoundReasonCounts(logText: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const labelsByReason = TOOL_LOOP_ROUND_REASON_LABELS as Record<ToolLoopRoundReason, string>;
  for (const [reason, label] of Object.entries(labelsByReason)) {
    const escapedReason = escapeRegExp(reason);
    const pattern = new RegExp(`^\\s*${escapedReason}:\\s*(\\d+)\\s*$`, "gmu");
    for (const match of logText.matchAll(pattern)) {
      const count = Number(match[1]);
      if (count > 0) {
        incrementCount(counts, label, count);
      }
    }
  }
  return counts;
}

function collectToolCallBlocks(logText: string): ToolCallBlock[] {
  const blocks: ToolCallBlock[] = [];
  let current: { name: string; lines: string[] } | undefined;

  for (const line of logText.split(/\r?\n/u)) {
    const toolCallHeader = line.match(/^\[[^\]\r\n]+\]\[工具调用\]\[([^\]\r\n]+)\](.*)$/u);
    if (toolCallHeader) {
      if (current) {
        blocks.push({ name: current.name, body: current.lines.join("\n") });
      }
      current = { name: toolCallHeader[1], lines: [] };
      const inlineValue = toolCallHeader[2].trim();
      if (inlineValue !== "") {
        current.lines.push(inlineValue);
      }
      continue;
    }

    if (/^\[[^\]\r\n]+\]\[[^\]\r\n]+\]/u.test(line)) {
      if (current) {
        blocks.push({ name: current.name, body: current.lines.join("\n") });
        current = undefined;
      }
      continue;
    }

    if (current) {
      current.lines.push(line);
    }
  }

  if (current) {
    blocks.push({ name: current.name, body: current.lines.join("\n") });
  }

  return blocks;
}

function countFullReportReads(logText: string): number {
  const readFileBlocks = collectToolCallBlocks(logText).filter((block) => block.name === "read_file");
  if (readFileBlocks.length > 0) {
    return readFileBlocks.filter((block) => !hasBoundedReadArguments(block.body) && extractPathValues(block.body).some(isReportReadPath)).length;
  }

  let count = 0;
  const simpleReadFilePattern = new RegExp(`${escapeRegExp(SIMPLE_READ_FILE_LABEL)}([^\\r\\n]+)`, "gu");
  for (const match of logText.matchAll(simpleReadFilePattern)) {
    if (isReportReadPath(cleanPathValue(match[1]))) {
      count += 1;
    }
  }
  return count;
}

function hasBoundedReadArguments(blockBody: string): boolean {
  return /^\s*(?:offset|limit):\s*.*$/gmu.test(blockBody);
}

function extractPathValues(blockBody: string): string[] {
  const paths: string[] = [];
  const lines = blockBody.split(/\r?\n/u);

  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^\s*path:\s*(.*)$/u);
    if (!match) {
      continue;
    }

    const inlineValue = cleanPathValue(match[1]);
    if (inlineValue !== "") {
      paths.push(inlineValue);
      continue;
    }

    for (let nextIndex = index + 1; nextIndex < lines.length; nextIndex += 1) {
      const nestedMatch = lines[nextIndex].match(/^\s*-\s+(.+)$/u);
      if (!nestedMatch) {
        break;
      }
      const nestedValue = cleanPathValue(nestedMatch[1]);
      if (nestedValue !== "") {
        paths.push(nestedValue);
      }
    }
  }

  return paths;
}

function cleanPathValue(value: string): string {
  return value.trim().replace(/^['"`]|['"`]$/gu, "");
}

function isReportReadPath(value: string): boolean {
  const normalized = value.replace(/\\/gu, "/");
  const baseName = normalized.split("/").pop() ?? normalized;
  return normalized.includes("/reports/") || normalized.startsWith("reports/") || (!normalized.includes("/") && baseName.endsWith(".md"));
}

type ModelRequestLogBlock = {
  kind: "Prompt" | "ProviderBody";
  lines: string[];
};

function collectModelRequestLogBlocks(logText: string): ModelRequestLogBlock[] {
  const blocks: ModelRequestLogBlock[] = [];
  let current: ModelRequestLogBlock | undefined;

  const flush = () => {
    if (current) {
      blocks.push(current);
      current = undefined;
    }
  };

  for (const line of logText.split(/\r?\n/u)) {
    const promptHeader = /^\[[^\]\r\n]+\]\[大模型请求\]\[Prompt\]/u.test(line);
    const providerBodyHeader = /^\[[^\]\r\n]+\]\[大模型请求\]\[ProviderBody\]/u.test(line);
    if (promptHeader || providerBodyHeader) {
      flush();
      current = {
        kind: providerBodyHeader ? "ProviderBody" : "Prompt",
        lines: []
      };
      continue;
    }

    if (/^\[[^\]\r\n]+\]\[[^\]\r\n]+\]/u.test(line)) {
      flush();
      continue;
    }

    current?.lines.push(line);
  }

  flush();
  return blocks;
}

function leadingIndent(line: string): number {
  return line.match(/^\s*/u)?.[0].length ?? 0;
}

type RenderedStringField = {
  value: string;
  nextIndex: number;
};

function readRenderedStringField(
  lines: readonly string[],
  startIndex: number,
  fieldIndent: number,
  fieldName: string
): RenderedStringField | undefined {
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") {
      continue;
    }

    const indent = leadingIndent(line);
    if (indent < fieldIndent) {
      return undefined;
    }
    if (indent > fieldIndent) {
      continue;
    }

    const trimmed = line.trim();
    const separatorIndex = trimmed.indexOf(":");
    if (separatorIndex < 0 || trimmed.slice(0, separatorIndex) !== fieldName) {
      return undefined;
    }

    const rawValue = trimmed.slice(separatorIndex + 1).replace(/^\s/u, "");
    if (rawValue !== "" && !/^[|>][+-]?\d*$/u.test(rawValue)) {
      return { value: rawValue, nextIndex: index + 1 };
    }

    const valueLines: string[] = [];
    let nextIndex = index + 1;
    for (; nextIndex < lines.length; nextIndex += 1) {
      const valueLine = lines[nextIndex];
      if (valueLine.trim() === "") {
        if (leadingIndent(valueLine) <= fieldIndent) {
          break;
        }
        valueLines.push("");
        continue;
      }

      if (leadingIndent(valueLine) <= fieldIndent) {
        break;
      }
      valueLines.push(valueLine.slice(Math.min(valueLine.length, fieldIndent + 2)));
    }

    return { value: valueLines.join("\n"), nextIndex };
  }

  return undefined;
}

function systemRoleIndent(line: string): number | undefined {
  const match = line.match(/^(\s*)role:\s*["']?([^"']+?)["']?\s*$/u);
  if (!match || match[2].trim() !== "system") {
    return undefined;
  }

  return match[1].length;
}

function countUnicodeCharacters(value: string): number {
  return Array.from(value).length;
}

function countSystemMessageCharsInBlock(lines: readonly string[]): number {
  let systemMessageChars = 0;
  let hasRoleBasedSystemMessage = false;

  for (let index = 0; index < lines.length; index += 1) {
    const roleIndent = systemRoleIndent(lines[index]);
    if (roleIndent === undefined) {
      continue;
    }

    const content = readRenderedStringField(lines, index + 1, roleIndent, "content");
    if (!content) {
      continue;
    }

    hasRoleBasedSystemMessage = true;
    systemMessageChars += countUnicodeCharacters(content.value);
  }

  if (hasRoleBasedSystemMessage) {
    return systemMessageChars;
  }

  let nativeSystemChars = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    const fieldMatch = trimmed.match(/^(system|systemInstruction|instructions):/u);
    if (!fieldMatch) {
      continue;
    }

    const fieldIndent = leadingIndent(lines[index]);
    const field = readRenderedStringField(lines, index, fieldIndent, fieldMatch[1]);
    if (field) {
      nativeSystemChars += countUnicodeCharacters(field.value);
    }
  }

  return nativeSystemChars;
}

function countSystemMessageChars(logText: string): number {
  const blocks = collectModelRequestLogBlocks(logText);
  const providerBlocks = blocks.filter((block) => block.kind === "ProviderBody");
  const selectedBlocks = providerBlocks.length > 0
    ? providerBlocks
    : blocks.filter((block) => block.kind === "Prompt");
  return selectedBlocks.reduce((total, block) => total + countSystemMessageCharsInBlock(block.lines), 0);
}

function countExpandedToolSchemaDescriptions(logText: string): number {
  const blocks = collectModelRequestLogBlocks(logText);
  const promptCount = blocks
    .filter((block) => block.kind === "Prompt")
    .reduce((total, block) => total + countPromptToolSchemaDescriptions(block.lines), 0);
  const providerBodyCount = blocks
    .filter((block) => block.kind === "ProviderBody")
    .reduce((total, block) => total + countProviderBodyToolDescriptions(block.lines), 0);
  return providerBodyCount > 0 ? providerBodyCount : promptCount;
}

function countPromptToolSchemaDescriptions(lines: string[]): number {
  let count = 0;
  let inToolsBlock = false;
  let currentToolFieldIndent: number | undefined;
  let parameterBlockIndents: number[] = [];

  for (const line of lines) {
    if (line.trim() === "") {
      continue;
    }

    const indent = line.match(/^\s*/u)?.[0].length ?? 0;

    if (indent === 0) {
      inToolsBlock = /^tools:\s*$/u.test(line);
      currentToolFieldIndent = undefined;
      parameterBlockIndents = [];
      continue;
    }

    if (!inToolsBlock) {
      continue;
    }

    parameterBlockIndents = parameterBlockIndents.filter((parameterIndent) => indent > parameterIndent);

    const toolItemMatch = line.match(/^(\s*)-\s*(.*)$/u);
    if (toolItemMatch) {
      if (parameterBlockIndents.length > 0) {
        continue;
      }
      currentToolFieldIndent = toolItemMatch[1].length + 2;
      if (/^description:/u.test(toolItemMatch[2])) {
        count += 1;
      }
      continue;
    }

    if (indent === currentToolFieldIndent && /^\s*description:/u.test(line) && parameterBlockIndents.length === 0) {
      count += 1;
    }

    if (/^\s*parameters:\s*/u.test(line)) {
      parameterBlockIndents.push(indent);
    }
  }

  return count;
}

type ProviderBodyScope = {
  indent: number;
  key: string;
  isDeclaration: boolean;
  isSchema: boolean;
};

const PROVIDER_BODY_SCHEMA_KEYS = new Set(["parameters", "input_schema", "inputSchema", "json", "properties"]);

function countProviderBodyToolDescriptions(lines: string[]): number {
  let count = 0;
  const scopes: ProviderBodyScope[] = [];

  const popToParentOf = (indent: number) => {
    while (scopes.length > 0 && indent <= scopes[scopes.length - 1].indent) {
      scopes.pop();
    }
  };
  const hasSchemaScope = () => scopes.some((scope) => scope.isSchema);
  const hasAncestorKey = (key: string) => scopes.some((scope) => scope.key === key);
  const pushScope = (indent: number, key: string, isDeclaration: boolean) => {
    scopes.push({
      indent,
      key,
      isDeclaration,
      isSchema: PROVIDER_BODY_SCHEMA_KEYS.has(key) || (scopes.at(-1)?.isSchema ?? false)
    });
  };
  const handleField = (indent: number, value: string) => {
    const fieldMatch = value.match(/^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(.*))?$/u);
    if (!fieldMatch) {
      return;
    }

    const key = fieldMatch[1];
    const inlineValue = fieldMatch[2]?.trim() ?? "";
    const hasInlineValue = inlineValue !== "";

    if (key === "description" && hasInlineValue && !hasSchemaScope() && scopes.at(-1)?.isDeclaration) {
      count += 1;
      return;
    }

    if (hasInlineValue) {
      return;
    }

    const isDeclaration = key === "toolSpec" || (key === "function" && hasAncestorKey("tools"));
    pushScope(indent, key, isDeclaration);
  };

  for (const line of lines) {
    if (line.trim() === "") {
      continue;
    }

    const itemMatch = line.match(/^(\s*)-\s*(.*)$/u);
    if (itemMatch) {
      const indent = itemMatch[1].length;
      popToParentOf(indent);
      const parentKey = scopes.at(-1)?.key;
      pushScope(indent, "[]", parentKey === "tools" || parentKey === "functionDeclarations");
      const inlineValue = itemMatch[2].trim();
      if (inlineValue !== "") {
        handleField(indent + 2, inlineValue);
      }
      continue;
    }

    const indent = line.match(/^\s*/u)?.[0].length ?? 0;
    popToParentOf(indent);
    handleField(indent, line.trim());
  }

  return count;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function parseRunLogMetrics(logText: string): RunLogMetrics {
  return {
    modelRequestCount: countModelRequests(logText),
    toolCallCountByName: countToolCallsByName(logText),
    recoverableRetryCount: countRecoverableRetries(logText),
    unsafePathCount: countMatches(logText, /\bUNSAFE_PATH\b/gu),
    invalidArgumentsCount: countMatches(logText, /\bINVALID_ARGUMENTS\b/gu),
    unknownToolFailures: parseUnknownToolFailures(logText),
    roundReasonCounts: parseRoundReasonCounts(logText),
    fullReportReadCount: countFullReportReads(logText),
    windowTextReferenceCount: countMatches(logText, /\[窗口原文见\s+[^\]\r\n]+\]/gu),
    expandedToolSchemaCount: countExpandedToolSchemaDescriptions(logText),
    systemMessageChars: countSystemMessageChars(logText),
    fullLogBytes: Buffer.byteLength(logText, "utf8")
  };
}
