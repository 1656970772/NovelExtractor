import { describe, expect, it } from "vitest";
import { buildTemplatePromptProfile, renderTemplatePromptProfileCard } from "./templatePromptProfile";

const profileDefaults = {
  compressionVersion: "template-profile-v1",
  exampleSectionPatterns: ["^#{1,6}\\s*示例", "^#{1,6}\\s*案例", "^案例\\d*[:：]"],
  referenceSectionPatterns: ["^#{1,6}\\s*参考", "^参考范围[:：]"],
  placeholderPatterns: ["^状态[:：]\\s*模板", "待补充", "原文未说明", "\\{\\{[^}]+\\}\\}"],
  alwaysKeepHeadingPatterns: ["^#{1,6}\\s*字段", "^#{1,6}\\s*禁止", "^#{1,6}\\s*输出"],
  minProfileChars: 40
};

describe("template prompt profile", () => {
  it("removes examples, reference samples and placeholder text from the prompt card", () => {
    const profile = buildTemplatePromptProfile({
      defaults: profileDefaults,
      template: {
        id: "template-character",
        name: "人物关系模板",
        fileName: "人物关系.md",
        body: [
          "# 人物关系模板",
          "状态：模板",
          "",
          "## 字段",
          "- 人物",
          "- 关系",
          "- 当前窗口证据",
          "",
          "## 禁止事项",
          "- 禁止使用后续章节或全书先验。",
          "",
          "## 示例",
          "示例事件链：韩立未来结丹成功。",
          "",
          "## 参考范围",
          "参考范围：全书后续情节。",
          "",
          "待补充：{{人物名称}}"
        ].join("\n")
      },
      templateHash: "hash-character"
    });
    const card = renderTemplatePromptProfileCard(profile);

    expect(profile.fallback).toBe(false);
    expect(card).toContain("templateId: template-character");
    expect(card).toContain("templateName: 人物关系模板");
    expect(card).toContain("outputFileName: 人物关系.md");
    expect(card).toContain("templateHash: hash-character");
    expect(card).toContain("compressionVersion: template-profile-v1");
    expect(card).toContain("人物");
    expect(card).toContain("禁止使用后续章节");
    expect(card).not.toContain("状态：模板");
    expect(card).not.toContain("示例事件链");
    expect(card).not.toContain("参考范围：全书后续情节");
    expect(card).not.toContain("{{人物名称}}");
  });

  it("falls back with a diagnostic card when the compressed profile is too small", () => {
    const profile = buildTemplatePromptProfile({
      defaults: { ...profileDefaults, minProfileChars: 200 },
      template: {
        id: "template-empty",
        name: "空模板",
        fileName: "空模板.md",
        body: "## 示例\n示例内容：待补充。"
      },
      templateHash: "hash-empty"
    });
    const card = renderTemplatePromptProfileCard(profile);

    expect(profile.fallback).toBe(true);
    expect(profile.fallbackReason).toContain("压缩后内容不足");
    expect(card).toContain("profileFallback: true");
    expect(card).toContain("templateId: template-empty");
    expect(card).toContain("outputFileName: 空模板.md");
  });

  it("removes a complete example section without treating fenced headings as section boundaries", () => {
    const profile = buildTemplatePromptProfile({
      defaults: profileDefaults,
      template: {
        id: "template-fenced-example",
        name: "围栏案例模板",
        fileName: "围栏案例.md",
        body: [
          "# 围栏案例模板",
          "## 规则",
          "- 只保留稳定规则。",
          "",
          "## 案例",
          "```markdown",
          "# 《作品名》功法术法神通",
          "## 功法术法神通卡片",
          "```",
          "案例围栏后的说明也属于案例章节。",
          "### 案例子章节",
          "子章节内容不应泄漏。",
          "",
          "## 输出",
          "- 输出结构化卡片。"
        ].join("\n")
      },
      templateHash: "hash-fenced-example"
    });

    expect(profile.body).toContain("只保留稳定规则");
    expect(profile.body).toContain("输出结构化卡片");
    expect(profile.body).not.toContain("《作品名》功法术法神通");
    expect(profile.body).not.toContain("案例围栏后的说明");
    expect(profile.body).not.toContain("案例子章节");
    expect(profile.body).not.toContain("```");
  });

  it("removes placeholder values but preserves rules that merely describe placeholder wording", () => {
    const profile = buildTemplatePromptProfile({
      defaults: profileDefaults,
      template: {
        id: "template-placeholder-semantics",
        name: "占位语义模板",
        fileName: "占位语义.md",
        body: [
          "# 占位语义模板",
          "## 规则",
          "- 原文未说明时，应明确写为“原文未说明”，不得自行推断。",
          "- 待补充只是占位状态，不得把它当成事实。",
          "",
          "## 字段",
          "- 名称：原文未说明",
          "- 别名：待补充",
          "- 描述：{{描述}}",
          "原文未说明",
          "待补充：{{人物名称}}",
          "- 已知内容：应当保留。"
        ].join("\n")
      },
      templateHash: "hash-placeholder-semantics"
    });

    expect(profile.body).toContain("原文未说明时，应明确写为“原文未说明”");
    expect(profile.body).toContain("待补充只是占位状态");
    expect(profile.body).toContain("已知内容：应当保留");
    expect(profile.body.split("\n")).not.toContain("原文未说明");
    expect(profile.body).not.toContain("- 名称：原文未说明");
    expect(profile.body).not.toContain("- 别名：待补充");
    expect(profile.body).not.toContain("- 描述：{{描述}}");
    expect(profile.body).not.toContain("待补充：{{人物名称}}");
  });
});
