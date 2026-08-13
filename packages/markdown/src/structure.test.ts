import { describe, expect, it } from "vitest";
import { inspectMarkdownStructure } from "./structure";

describe("inspectMarkdownStructure", () => {
  it("reports an unclosed fenced block with its opening line", () => {
    const result = inspectMarkdownStructure("### 韩立\n\n```json\n{\"身份\":\"修炼者\"}\n");

    expect(result.issues).toEqual([
      expect.objectContaining({
        kind: "unclosed_fenced_code_block",
        lineNumber: 3,
        marker: "`"
      })
    ]);
    expect(result.lines.find((line) => line.lineNumber === 4)?.insideFence).toBe(true);
  });

  it("requires a compatible closing fence and exposes headings outside fenced content", () => {
    const result = inspectMarkdownStructure(
      "### 韩立\n\n````md\n### 代码中的标题\n```\n````\n\n### 银月\n"
    );

    expect(result.issues).toEqual([]);
    expect(
      result.lines.filter((line) => !line.insideFence && line.trimmed.startsWith("### ")).map((line) => line.trimmed)
    ).toEqual(["### 韩立", "### 银月"]);
  });
});
