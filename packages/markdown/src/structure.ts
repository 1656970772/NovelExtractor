export type MarkdownFenceMarker = "`" | "~";

export interface MarkdownStructuralLine {
  index: number;
  lineNumber: number;
  start: number;
  end: number;
  text: string;
  trimmed: string;
  insideFence: boolean;
  fenceBoundary?: "open" | "close";
}

export interface MarkdownStructureIssue {
  kind: "unclosed_fenced_code_block";
  lineNumber: number;
  marker: MarkdownFenceMarker;
  message: string;
}

export interface MarkdownStructureInspection {
  lines: MarkdownStructuralLine[];
  issues: MarkdownStructureIssue[];
}

interface ActiveFence {
  marker: MarkdownFenceMarker;
  length: number;
  lineNumber: number;
}

interface FenceToken {
  marker: MarkdownFenceMarker;
  length: number;
  suffix: string;
}

export function inspectMarkdownStructure(content: string): MarkdownStructureInspection {
  const lines: MarkdownStructuralLine[] = [];
  let activeFence: ActiveFence | undefined;
  let offset = 0;

  for (const [index, lineWithEnding] of splitLinesWithEndings(content).entries()) {
    const text = stripLineEnding(lineWithEnding);
    const trimmed = text.trim();
    const token = parseFenceToken(trimmed);
    let fenceBoundary: MarkdownStructuralLine["fenceBoundary"];

    if (activeFence === undefined && token !== undefined) {
      activeFence = {
        marker: token.marker,
        length: token.length,
        lineNumber: index + 1
      };
      fenceBoundary = "open";
    } else if (
      activeFence !== undefined &&
      token?.marker === activeFence.marker &&
      token.length >= activeFence.length &&
      token.suffix.trim() === ""
    ) {
      fenceBoundary = "close";
    }

    lines.push({
      index,
      lineNumber: index + 1,
      start: offset,
      end: offset + lineWithEnding.length,
      text,
      trimmed,
      insideFence: activeFence !== undefined,
      ...(fenceBoundary === undefined ? {} : { fenceBoundary })
    });

    if (fenceBoundary === "close") {
      activeFence = undefined;
    }
    offset += lineWithEnding.length;
  }

  return {
    lines,
    issues:
      activeFence === undefined
        ? []
        : [
            {
              kind: "unclosed_fenced_code_block",
              lineNumber: activeFence.lineNumber,
              marker: activeFence.marker,
              message: `第 ${activeFence.lineNumber} 行开始的 ${activeFence.marker.repeat(activeFence.length)} 代码围栏未闭合。`
            }
          ]
  };
}

function parseFenceToken(line: string): FenceToken | undefined {
  const match = /^(?<run>`{3,}|~{3,})(?<suffix>.*)$/u.exec(line);
  const run = match?.groups?.run;
  if (run === undefined) return undefined;
  return {
    marker: run[0] as MarkdownFenceMarker,
    length: run.length,
    suffix: match?.groups?.suffix ?? ""
  };
}

function splitLinesWithEndings(content: string): string[] {
  return content.match(/[^\n]*(?:\n|$)/gu)?.filter((line) => line !== "") ?? [];
}

function stripLineEnding(value: string): string {
  return value.replace(/\r?\n$/u, "");
}
