import { describe, expect, it } from "vitest";
import {
  buildNormalizedNames,
  extractBracketAliases,
  normalizeName,
  normalizeText
} from "./normalize";

describe("retrieval text normalization", () => {
  it("normalizes Unicode composition, full-width latin/digits and whitespace deterministically", () => {
    expect(normalizeText("  ＡＢＣ１２３\te\u0301  ")).toBe("abc123 é");
    expect(normalizeName(" 金 乌 城　大阵 ")).toBe("金乌城大阵");
    expect(normalizeName(" Sword   Sect ")).toBe("sword sect");
  });

  it("extracts Chinese bracket aliases and keeps the base identity", () => {
    expect(extractBracketAliases("无空剑门（又名：剑宗、无空门）")).toEqual([
      "剑宗",
      "无空门"
    ]);
    expect(buildNormalizedNames("无空剑门（又名：剑宗、无空门）", ["Sword Sect"])).toEqual([
      "sword sect",
      "剑宗",
      "无空剑门",
      "无空剑门(又名:剑宗、无空门)",
      "无空门"
    ]);
  });
});
