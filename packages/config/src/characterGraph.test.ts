import { describe, expect, it } from "vitest";
import { DEFAULT_CHARACTER_GRAPH_POLICY, isCharacterGraphReport } from "./characterGraph";

describe("character graph policy", () => {
  it("严格选择人物报告，兼容既有报告前缀、路径与扩展名", () => {
    expect(isCharacterGraphReport("[报告]角色卡.md")).toBe(true);
    expect(isCharacterGraphReport("reports/【报告】人物卡.txt")).toBe(true);
    expect(isCharacterGraphReport("角色卡")).toBe(true);
    expect(isCharacterGraphReport("[报告]势力卡.md")).toBe(false);
    expect(isCharacterGraphReport("角色卡备份.md")).toBe(false);
    expect(isCharacterGraphReport("[报告]自定义角色.md", { ...DEFAULT_CHARACTER_GRAPH_POLICY, reportNames: ["自定义角色"] })).toBe(true);
  });

  it("每个关系类别有独立图例，名称与规则可配置且限额有效", () => {
    const policy = DEFAULT_CHARACTER_GRAPH_POLICY;
    expect(new Set(policy.relationStyles.map((style) => style.kind)).size).toBe(policy.relationStyles.length);
    for (const rule of policy.relationRules) expect(policy.relationStyles.some((style) => style.kind === rule.kind)).toBe(true);
    expect(policy.maxReportBytes).toBe(32 * 1024 * 1024);
    expect(policy.summaryMaxChars).toBeGreaterThan(0);
    expect(policy.openRelationLabelMaxChars).toBeGreaterThan(0);
  });
});
