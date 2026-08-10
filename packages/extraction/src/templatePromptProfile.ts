export interface TemplatePromptProfileDefaults {
  compressionVersion: string;
  exampleSectionPatterns: readonly string[];
  referenceSectionPatterns: readonly string[];
  placeholderPatterns: readonly string[];
  alwaysKeepHeadingPatterns: readonly string[];
  minProfileChars: number;
}

export interface TemplatePromptProfileTemplate {
  id: string;
  name: string;
  fileName: string;
  body: string;
}

export interface TemplatePromptProfile {
  templateId: string;
  templateName: string;
  outputFileName: string;
  templateHash: string;
  compressionVersion: string;
  originalChars: number;
  profileChars: number;
  compressionRatio: number;
  fallback: boolean;
  fallbackReason?: string;
  body: string;
}

export interface BuildTemplatePromptProfileInput {
  defaults: TemplatePromptProfileDefaults;
  template: TemplatePromptProfileTemplate;
  templateHash: string;
}

interface CompiledProfilePatterns {
  dropSectionPatterns: RegExp[];
  placeholderPatterns: RegExp[];
  alwaysKeepHeadingPatterns: RegExp[];
}

const HEADING_PATTERN = /^(#{1,6})\s+/u;
const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
const PLACEHOLDER_RESIDUE_PATTERN = /^[\p{P}\p{S}\s]*$/u;
const MAX_FALLBACK_BODY_CHARS = 1200;

interface MarkdownFence {
  marker: "`" | "~";
  length: number;
}

function compilePattern(pattern: string): RegExp {
  return new RegExp(pattern, "iu");
}

function compileProfilePatterns(defaults: TemplatePromptProfileDefaults): CompiledProfilePatterns {
  return {
    dropSectionPatterns: [
      ...defaults.exampleSectionPatterns.map(compilePattern),
      ...defaults.referenceSectionPatterns.map(compilePattern)
    ],
    placeholderPatterns: defaults.placeholderPatterns.map(compilePattern),
    alwaysKeepHeadingPatterns: defaults.alwaysKeepHeadingPatterns.map(compilePattern)
  };
}

function matchesAny(patterns: readonly RegExp[], value: string): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

function normalizeProfileBody(lines: readonly string[]): string {
  return lines
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function parseFenceOpen(line: string): MarkdownFence | undefined {
  const match = FENCE_OPEN_PATTERN.exec(line);

  if (!match) {
    return undefined;
  }

  const fence = match[1];
  const marker = fence[0] as MarkdownFence["marker"];

  // CommonMark does not allow backticks in the info string of a backtick fence.
  if (marker === "`" && match[2].includes("`")) {
    return undefined;
  }

  return { marker, length: fence.length };
}

function isFenceClose(line: string, fence: MarkdownFence): boolean {
  const match = FENCE_CLOSE_PATTERN.exec(line);

  return Boolean(
    match && match[1][0] === fence.marker && match[1].length >= fence.length
  );
}

function stripMarkdownContainerPrefix(value: string): string {
  return value
    .trim()
    .replace(/^(?:>\s*)+/u, "")
    .replace(/^(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/u, "")
    .replace(/^#{1,6}\s+/u, "")
    .replace(/\s+#+$/u, "")
    .trim();
}

function consistsOnlyOfPlaceholders(value: string, placeholderPatterns: readonly RegExp[]): boolean {
  let remaining = value.trim();
  let matchedPlaceholder = false;

  for (const pattern of placeholderPatterns) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    remaining = remaining.replace(new RegExp(pattern.source, flags), () => {
      matchedPlaceholder = true;
      return "";
    });
  }

  return matchedPlaceholder && PLACEHOLDER_RESIDUE_PATTERN.test(remaining);
}

function isPlaceholderLine(line: string, placeholderPatterns: readonly RegExp[]): boolean {
  const content = stripMarkdownContainerPrefix(line);

  if (consistsOnlyOfPlaceholders(content, placeholderPatterns)) {
    return true;
  }

  const valueSeparatorIndex = content.search(/[:：=]/u);
  return (
    valueSeparatorIndex >= 0 &&
    consistsOnlyOfPlaceholders(content.slice(valueSeparatorIndex + 1), placeholderPatterns)
  );
}

function stripTemplateBody(body: string, patterns: CompiledProfilePatterns): string {
  const keptLines: string[] = [];
  let droppingSectionAtLevel: number | undefined;
  let activeFence: MarkdownFence | undefined;

  for (const rawLine of body.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    const trimmedLine = line.trim();
    if (activeFence) {
      if (droppingSectionAtLevel === undefined) {
        keptLines.push(line);
      }

      if (isFenceClose(line, activeFence)) {
        activeFence = undefined;
      }
      continue;
    }

    const openingFence = parseFenceOpen(line);
    if (openingFence) {
      activeFence = openingFence;
      if (droppingSectionAtLevel === undefined) {
        keptLines.push(line);
      }
      continue;
    }

    const headingMatch = HEADING_PATTERN.exec(trimmedLine);
    const headingLevel = headingMatch?.[1].length;

    if (
      droppingSectionAtLevel !== undefined &&
      headingLevel !== undefined &&
      headingLevel <= droppingSectionAtLevel
    ) {
      droppingSectionAtLevel = undefined;
    }

    if (
      droppingSectionAtLevel === undefined &&
      headingLevel !== undefined &&
      matchesAny(patterns.dropSectionPatterns, trimmedLine)
    ) {
      droppingSectionAtLevel = headingLevel;
      continue;
    }

    if (droppingSectionAtLevel !== undefined) {
      continue;
    }

    if (isPlaceholderLine(trimmedLine, patterns.placeholderPatterns)) {
      continue;
    }

    keptLines.push(line);
  }

  const profileBody = normalizeProfileBody(keptLines);

  if (profileBody) {
    return profileBody;
  }

  return normalizeProfileBody(
    body
      .split(/\r?\n/u)
      .filter((line) => matchesAny(patterns.alwaysKeepHeadingPatterns, line.trim()))
  );
}

function buildFallbackBody(input: BuildTemplatePromptProfileInput, strippedBody: string): string {
  const fallbackSource = strippedBody || input.template.body.trim().slice(0, MAX_FALLBACK_BODY_CHARS);

  return [
    "模板压缩信息不足，请保守执行。",
    "必须只根据当前窗口文本和已读取的既有报告写入；当前窗口没有证据时保持为空或标记无更新。",
    fallbackSource
  ]
    .filter((line) => line.trim())
    .join("\n\n");
}

export function buildTemplatePromptProfile(input: BuildTemplatePromptProfileInput): TemplatePromptProfile {
  const patterns = compileProfilePatterns(input.defaults);
  const strippedBody = stripTemplateBody(input.template.body, patterns);
  const fallback = strippedBody.length < input.defaults.minProfileChars;
  const body = fallback ? buildFallbackBody(input, strippedBody) : strippedBody;
  const originalChars = input.template.body.length;
  const profileChars = body.length;

  return {
    templateId: input.template.id,
    templateName: input.template.name,
    outputFileName: input.template.fileName,
    templateHash: input.templateHash,
    compressionVersion: input.defaults.compressionVersion,
    originalChars,
    profileChars,
    compressionRatio: originalChars > 0 ? profileChars / originalChars : 1,
    fallback,
    ...(fallback ? { fallbackReason: "压缩后内容不足，使用保守回退卡片。" } : {}),
    body
  };
}

export function renderTemplatePromptProfileCard(profile: TemplatePromptProfile): string {
  return [
    `### ${profile.templateName}`,
    `- templateId: ${profile.templateId}`,
    `- templateName: ${profile.templateName}`,
    `- outputFileName: ${profile.outputFileName}`,
    `- templateHash: ${profile.templateHash}`,
    `- compressionVersion: ${profile.compressionVersion}`,
    `- profileFallback: ${profile.fallback ? "true" : "false"}`,
    `- originalChars: ${profile.originalChars}`,
    `- profileChars: ${profile.profileChars}`,
    "",
    profile.body
  ].join("\n");
}
