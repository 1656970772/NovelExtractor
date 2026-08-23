import { describe, expect, it } from "vitest";
import {
  DEFAULT_STAGED_PROMPT_CONTRACT_VERSION,
  STAGED_PROMPT_CONFIGURATION_VERSION,
  STAGED_PROMPT_CONTRACT_VERSIONS,
  STAGED_PROMPT_KINDS,
  STAGED_PROMPT_TEMPLATE_MODES,
  STAGED_TEMPLATE_FREE_SYSTEMS_V2,
  buildExtractSystemV2,
  buildFieldBatchMergeSystemV2,
  buildScopeReviewSystemV2,
  buildWholeCardMergeSystemV2,
  isStagedPromptContractVersion
} from "./stagedPromptContract";
import { assertStagedPromptContractInvariants } from "./configInvariants";

const TEMPLATE_TEXT = "  模板首部\n<<<TEMPLATE_FULL_TEXT_END>>>\n中文模板正文\n  ";
const TEMPLATE_START_MARKER = "<<<TEMPLATE_FULL_TEXT_START>>>";
const TEMPLATE_END_MARKER = "<<<TEMPLATE_FULL_TEXT_END>>>";

function countOccurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

function staticPart(system: string): string {
  return system.replace(TEMPLATE_TEXT, "");
}

describe("staged prompt contract", () => {
  it("registers both contract versions and defaults to v2", () => {
    expect(STAGED_PROMPT_CONTRACT_VERSIONS).toEqual([
      "staged-prompt-v1",
      "staged-prompt-v2"
    ]);
    expect(DEFAULT_STAGED_PROMPT_CONTRACT_VERSION).toBe("staged-prompt-v2");
    expect(STAGED_PROMPT_CONFIGURATION_VERSION).toBe("staged-prompt-v2-config-5");
    expect(isStagedPromptContractVersion("staged-prompt-v1")).toBe(true);
    expect(isStagedPromptContractVersion("staged-prompt-v2")).toBe(true);
    expect(isStagedPromptContractVersion("staged-prompt-v3")).toBe(false);
  });

  it("registers exactly eight prompt kinds with four full-template modes", () => {
    expect(STAGED_PROMPT_KINDS).toEqual([
      "extract",
      "scope_review",
      "index_bootstrap",
      "index_summary_reevaluation",
      "match",
      "merge_whole_card",
      "merge_field_batch",
      "repair"
    ]);
    expect(STAGED_PROMPT_TEMPLATE_MODES).toEqual({
      extract: "full",
      scope_review: "full",
      index_bootstrap: "none",
      index_summary_reevaluation: "none",
      match: "none",
      merge_whole_card: "full",
      merge_field_batch: "full",
      repair: "none"
    });
  });

  it("keeps each complete System independent", () => {
    const templateSystems = [
      buildExtractSystemV2(TEMPLATE_TEXT),
      buildScopeReviewSystemV2(TEMPLATE_TEXT),
      buildWholeCardMergeSystemV2(TEMPLATE_TEXT),
      buildFieldBatchMergeSystemV2(TEMPLATE_TEXT)
    ];
    const allSystems = [...templateSystems, ...Object.values(STAGED_TEMPLATE_FREE_SYSTEMS_V2)];

    expect(new Set(allSystems).size).toBe(8);
    expect(new Set(templateSystems.map(staticPart)).size).toBe(4);
    for (const system of Object.values(STAGED_TEMPLATE_FREE_SYSTEMS_V2)) {
      expect(system).not.toContain(TEMPLATE_START_MARKER);
      expect(system).not.toContain(TEMPLATE_END_MARKER);
    }
  });

  it("inserts template text exactly once without changing its bytes", () => {
    const systems = [
      buildExtractSystemV2(TEMPLATE_TEXT),
      buildScopeReviewSystemV2(TEMPLATE_TEXT),
      buildWholeCardMergeSystemV2(TEMPLATE_TEXT),
      buildFieldBatchMergeSystemV2(TEMPLATE_TEXT)
    ];

    for (const system of systems) {
      expect(system).toContain(TEMPLATE_TEXT);
      expect(countOccurrences(system, TEMPLATE_TEXT)).toBe(1);
      expect(system).toContain(TEMPLATE_START_MARKER);
      expect(system).toContain(TEMPLATE_END_MARKER);
    }
  });

  it("judges semantic changes before conditionally summarizing template-bearing content", () => {
    const extractSystem = buildExtractSystemV2(TEMPLATE_TEXT);
    const scopeReviewSystem = buildScopeReviewSystemV2(TEMPLATE_TEXT);
    const wholeCardSystem = buildWholeCardMergeSystemV2(TEMPLATE_TEXT);
    const fieldBatchSystem = buildFieldBatchMergeSystemV2(TEMPLATE_TEXT);

    expect(extractSystem).toContain("只有确实存在这些情况时才归纳整合");
    expect(extractSystem).toContain("若同一含义已有清楚、完整的表达，不重复记录");
    expect(extractSystem).toContain("需要归纳时输出去重后的内容");
    expect(extractSystem).toContain("不得按原文顺序重复摘抄、叠加或堆砌同一含义");
    expect(extractSystem).toContain(
      "总结不得省略模板要求的独立事实、数量或范围、时间演变、条件、关系、例外与不确定性"
    );
    expect(extractSystem).toContain("不同对象、不同阶段或不同条件下的事实不得混为一项");
    expect(extractSystem).toContain("只把明确符合当前模板要求的对象或事项作为候选卡片");
    expect(extractSystem).toContain("排除、禁止收录和转入其他模板规则优先于正向收录规则");
    expect(extractSystem).toContain("返回空候选是正常且必须采用的结果");
    expect(extractSystem).toContain("不得为满足输出形式而虚构、扩大范围或生成占位卡片");

    expect(scopeReviewSystem).toContain("独立的模板准入复审");
    expect(scopeReviewSystem).toContain("排除、禁止收录和转入其他模板规则");
    expect(scopeReviewSystem).toContain("不得修改、改写、删减或补充候选内容来使其符合模板");
    expect(scopeReviewSystem).toContain("accept");
    expect(scopeReviewSystem).toContain("reject_out_of_scope");
    expect(scopeReviewSystem).toContain("uncertain");

    for (const mergeSystem of [wholeCardSystem, fieldBatchSystem]) {
      expect(mergeSystem).toContain("而不是默认改写");
      expect(mergeSystem).toContain("若候选表达的含义已被");
      expect(mergeSystem).toContain("只有存在上述实质变化时，才");
      expect(mergeSystem).toContain("重新组织并总结");
      expect(mergeSystem).toContain("合并重复、近义或相互包含的表述");
      expect(mergeSystem).toContain("总结不得造成事实丢失");
      expect(mergeSystem).toContain("无法消解的差异应准确并列");
      expect(mergeSystem).toContain(
        "候选中由当前证据支持、符合模板要求且未被既有内容覆盖的独立事实也必须保留"
      );
      expect(mergeSystem).toContain("不得因总结遗漏新增事实");
      expect(mergeSystem).toContain("同一对象、同一字段且处于同一时间与条件范围");
      expect(mergeSystem).toContain("新旧状态构成时间演变时，旧状态不是重复项，不得删除");
      expect(mergeSystem).toContain("数量或范围、例外与不确定性必须保留");
    }
    expect(wholeCardSystem).toContain("则保持正式卡片不变");
    expect(fieldBatchSystem).toContain("则保持当前字段不变");
    expect(wholeCardSystem).toContain("不得把候选内容直接追加到旧卡片");
    expect(fieldBatchSystem).toContain("不得把候选内容直接追加到字段末尾");
    expect(wholeCardSystem).not.toContain("合并必须基于");
    expect(fieldBatchSystem).not.toContain("合并必须基于");
  });

  it("does not put tool, output, protocol, or host fields in static System rules", () => {
    const forbiddenFragments = [
      "submit_match_result",
      "apply_whole_card_changes",
      "apply_field_batch_changes",
      "skip_report_card_changes",
      "toolChoice",
      "summaryTargetChars",
      "outputContract",
      "cardMarkdown",
      "evidence",
      "candidateId",
      "cardId",
      "fieldId",
      "ordinal",
      "Hash",
      "instruction",
      "data",
      "path"
    ];
    const systems = [
      buildExtractSystemV2(TEMPLATE_TEXT),
      buildScopeReviewSystemV2(TEMPLATE_TEXT),
      buildWholeCardMergeSystemV2(TEMPLATE_TEXT),
      buildFieldBatchMergeSystemV2(TEMPLATE_TEXT),
      ...Object.values(STAGED_TEMPLATE_FREE_SYSTEMS_V2)
    ];

    for (const system of systems) {
      const staticSystem = system.replace(TEMPLATE_TEXT, "");
      for (const fragment of forbiddenFragments) {
        expect(staticSystem).not.toContain(fragment);
      }
    }
  });

  it("passes the exported configuration invariant check", () => {
    expect(() => assertStagedPromptContractInvariants()).not.toThrow();
  });
});
