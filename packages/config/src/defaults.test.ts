import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, getDefaultConfig } from "./defaults";

describe("default config", () => {
  it("does not let DEFAULT_CONFIG mutation leak into getDefaultConfig copies", () => {
    const originalAccent = getDefaultConfig().themeTokens.color.accent;
    const attemptedAccent = "#ff00ff";

    const mutationResult = Reflect.set(DEFAULT_CONFIG.themeTokens.color, "accent", attemptedAccent);
    const copiedAccentAfterMutation = getDefaultConfig().themeTokens.color.accent;
    Reflect.set(DEFAULT_CONFIG.themeTokens.color, "accent", originalAccent);

    expect(mutationResult).toBe(false);
    expect(copiedAccentAfterMutation).toBe(originalAccent);
  });

  it("returns caller-owned mutable copies", () => {
    const config = getDefaultConfig();

    config.themeTokens.color.accent = "#118877";

    expect(getDefaultConfig().themeTokens.color.accent).not.toBe("#118877");
  });

  it("provides extraction parameter defaults for window overlap", () => {
    const config = getDefaultConfig();

    expect(config.extractionParameterDefaults).toEqual({
      singleRunChapterCount: 10,
      extractionChapterCount: 10,
      overlapChapterCount: 0
    });
  });

  it("provides extraction rule defaults for routing and prompt rule sections", () => {
    const config = getDefaultConfig();

    expect(config.extractionRuleDefaults.routeFailurePolicy).toEqual({
      maxRetries: 1,
      fallbackStrategy: "semanticRuleFilter",
      fallbackSource: "rulesSnapshot",
      onFallbackNoMatch: "no-update"
    });
    expect(config.extractionRuleDefaults.templateGroupFallbackStrategy).toBe("by-output-file");
    expect(config.extractionRuleDefaults.maxFullTemplatesPerCall).toBe(1);
    expect(config.extractionRuleDefaults.ruleSections.commonExtractionRules).toEqual(
      expect.arrayContaining([
        "仅根据当前窗口文本与模板快照抽取信息，禁止补写、推测或编造原文未出现的内容。"
      ])
    );
    expect(config.extractionRuleDefaults.ruleSections.writeRules).toEqual(
      expect.arrayContaining(["输出文件名必须来自模板快照，不得由模型自行生成或改名。"])
    );
    expect(config.extractionRuleDefaults.ruleSections.skipAlreadyExtractedRules).toEqual(
      expect.arrayContaining([
        "若账本记录显示相同内容 hash 已完成抽取，应跳过对应内容，避免重复写入。"
      ])
    );
  });

  it("forbids using whole-book or future-chapter prior knowledge in extraction rules", () => {
    const config = getDefaultConfig();
    const antiPriorKnowledgeRule =
      "禁止使用作品全书、后续章节、未读窗口或常识先验补写信息；只能写当前窗口文本明示或当前已有报告已证实的事实；当前未证实的内容必须写原文未说明或不写。";
    const metadataSourceRule =
      "资料来源、参考范围、更新日期等元信息必须根据实际使用的当前窗口、已读取报告和当前运行日期填写；不得遗漏已使用窗口，更新日期不得晚于当前运行日期。";

    expect(config.extractionRuleDefaults.ruleSections.commonExtractionRules).toEqual(
      expect.arrayContaining([antiPriorKnowledgeRule])
    );
    expect(config.extractionRuleDefaults.ruleSections.commonExtractionRules).toEqual(
      expect.arrayContaining([metadataSourceRule])
    );
  });

  it("keeps evidence and public source metadata rules in common extraction rules", () => {
    const config = getDefaultConfig();
    const evidenceRule =
      "只有当前窗口文本或已读取报告能稳定证明的条目才写入正式报告；缺少专名、用途、效果或后续结果时，写原文未说明或不写，不得把模板示例或常识推测当作事实。";
    const publicMetadataRule =
      "正式报告中的资料来源、参考范围等公开元数据只能写窗口编号、章节范围、章节名或原文范围；不得暴露内部运行路径、项目路径、窗口文件名或流程性状态。";

    expect(config.extractionRuleDefaults.ruleSections.commonExtractionRules).toEqual(
      expect.arrayContaining([evidenceRule, publicMetadataRule])
    );
  });

  it("forbids unsupported template examples and common system terms in final reports", () => {
    const config = getDefaultConfig();
    const templateEvidenceRule =
      "模板示例、字段说明、示例事件链和通用术语只作为格式参考；只有当前窗口原文或已读取既有报告明确证实时才可写入正式报告，未证实的分析结论必须写原文未说明或不写。";

    expect(config.extractionRuleDefaults.ruleSections.commonExtractionRules).toEqual(
      expect.arrayContaining([templateEvidenceRule])
    );
  });

  it("provides staged-card flow defaults for the isolated card pipeline", () => {
    const defaults = getDefaultConfig().stagedCardFlowDefaults;

    expect(defaults).toMatchObject({
      flowVersion: "staged-card-v1",
      summaryTargetChars: 200,
      summaryMaxChars: 300,
      intermediateDirectoryName: "intermediate",
      cardIndexRelativeDirectory: "metadata/card-index",
      modelInteractionMaxChars: 500_000,
      scopeReviewMaxUncertainRetries: 1,
      cardRetrieval: {
        contractVersion: "card-retrieval-v1",
        mode: "hybrid",
        cacheRelativeDirectory: "metadata/card-retrieval",
        fallback: {
          onUnavailable: "full_index",
          onEmptyPool: "full_index",
          onLowEvidence: "full_index"
        },
        pool: {
          minCandidates: 12,
          maxCandidates: 30,
          maxAdditionalCandidates: 12,
          maxSerializedChars: 30_000,
          relativeScoreFloor: 0.15,
          rankGapStop: 0.03,
          rrfK: 60
        },
        channels: {
          exactName: { enabled: true, weight: 3 },
          alias: { enabled: true, weight: 3 },
          mention: {
            enabled: true,
            weight: 2,
            minNameChars: 2,
            stopNames: []
          },
          lexical: {
            enabled: true,
            weight: 1,
            limit: 30,
            chineseNgrams: [2, 3],
            k1: 1.2,
            b: 0.75,
            fieldWeights: { cardName: 3, summary: 2, lexicalText: 1 },
            queryViews: [
              { sources: ["card_name"], weight: 1 },
              { sources: ["summary"], weight: 1 },
              { sources: ["card_markdown"], weight: 1 }
            ]
          },
          semantic: {
            enabled: false,
            weight: 1,
            limit: 20,
            minSimilarity: 0,
            normalized: false,
            batchSize: 32,
            timeoutMs: 30_000,
            sendDimensions: true,
            documentMaxChars: 2_000
          },
          relationship: {
            enabled: true,
            weight: 1,
            limit: 30,
            minScore: 0,
            maxHops: 1,
            hopDecay: 0.5,
            minTargetNameChars: 2,
            stopTargetNames: expect.arrayContaining(["无", "未知", "不详", "原文未说明"]),
            relationTypes: {
              located_in: { weight: 2 },
              component_of: { weight: 2 },
              member_of: { weight: 2 },
              participates_in: { weight: 1.5 },
              interacts_with: { weight: 1 }
            },
            fieldRules: expect.any(Array)
          }
        },
        profileOverrides: {}
      },
      defaultCardBoundaryProfile: {
        cardHeadingLevel: 3,
        fieldStrategy: "markdown-fields"
      },
      cardBoundaryProfileOverrides: {
        "[报告]角色修炼历程.md": {
          cardHeadingLevel: 3,
          fieldStrategy: "level-four-sections"
        }
      },
      sensitiveInputPolicy: {
        scopes: {
          raw_window: { disposition: "recover_window", maxAttempts: 1 },
          candidate_artifact: { disposition: "skip_candidate", maxAttempts: 1 },
          unscoped_artifact: { disposition: "block", maxAttempts: 1 }
        }
      },
      stageToolNames: {
        extract: [],
        index: [],
        match: ["submit_match_result"],
        merge: {
          whole_card: ["apply_whole_card_changes", "skip_report_card_changes", "reject_report_card_match"],
          field_batch: ["apply_field_batch_changes", "skip_report_card_changes", "reject_report_card_match"]
        }
      }
    });
    expect(defaults.wholeCardMergeMaxChars).toBe(80_000);
    expect(defaults.maxStructuredCorrectionRounds).toBe(2);
    expect(defaults.maxMatchRejectionRounds).toBe(3);
    expect(
      defaults.cardRetrieval.channels.relationship.fieldRules.flatMap((rule) => rule.fieldNames)
    ).toEqual(
      expect.arrayContaining([
        "空间父级",
        "子区域",
        "系统构成",
        "组件",
        "势力成员",
        "组织结构",
        "事件参与",
        "外部互动"
      ])
    );
  });

  it("provides bounded staged candidate-screening and merge batch defaults", () => {
    expect(getDefaultConfig().stagedCardFlowDefaults.batching).toEqual({
      candidateScreening: { defaultSize: 4, minSize: 1, maxSize: 20 },
      merge: { defaultSize: 3, minSize: 1, maxSize: 10 }
    });
  });

  it("provides configurable extraction batching defaults", () => {
    const config = getDefaultConfig();

    expect(config.extractionRuleDefaults.templateBatching).toEqual({
      maxTemplatesPerCall: 1,
      promptBudgetChars: 48000,
      nonMergeableTemplateTags: [],
      failureRetryIntervalMs: 60000
    });
    expect(config.extractionRuleDefaults.templateBatching.maxTemplatesPerCall).toBe(
      config.extractionRuleDefaults.maxFullTemplatesPerCall
    );
  });

  it("provides template profile, coverage, path and quantity policy defaults", () => {
    const config = getDefaultConfig();

    expect(config.templatePromptProfileDefaults).toMatchObject({
      compressionVersion: "template-profile-v1",
      exampleSectionPatterns: expect.arrayContaining([expect.stringContaining("示例")]),
      referenceSectionPatterns: expect.arrayContaining([expect.stringContaining("参考")]),
      placeholderPatterns: expect.arrayContaining([expect.stringContaining("待补充")]),
      alwaysKeepHeadingPatterns: expect.arrayContaining([expect.stringContaining("字段")]),
      minProfileChars: expect.any(Number)
    });
    expect(config.coverageIndexDefaults).toEqual({
      relativePath: "metadata/coverage/coverage-index.json",
      corruptionStrategy: "fail",
      keyFields: expect.arrayContaining([
        "bookId",
        "templateId",
        "outputFileName",
        "templateHash",
        "windowHash",
        "rulesSemanticHash",
        "submittedChapterRange"
      ])
    });
    expect(config.coverageIndexDefaults.relativePath).not.toMatch(/^reports[\\/]/i);
    expect(config.reportPathPolicyDefaults).toEqual({
      mode: "flat",
      reportsAlias: "reports",
      allowSubdirectories: false
    });
    expect(config.ruleLayerDefaults.p0HardRules.length).toBeGreaterThan(0);
    expect(config.quantityPolicyDefaults).toEqual({
      allowZeroWhenNoEvidence: true,
      defaultMinItemsWhenEvidenceExists: 1,
      evidenceScope: "current-window"
    });
  });

  it("returns mutable copies of nested extraction rule defaults", () => {
    const config = getDefaultConfig();

    config.extractionRuleDefaults.routeFailurePolicy.maxRetries = 3;
    config.extractionRuleDefaults.ruleSections.commonExtractionRules.push("调用方可追加运行期规则。");
    config.extractionRuleDefaults.templateBatching.nonMergeableTemplateTags.push("solo");
    config.templatePromptProfileDefaults.exampleSectionPatterns.push("custom-example");
    config.coverageIndexDefaults.keyFields.push("customKey");

    expect(getDefaultConfig().extractionRuleDefaults.routeFailurePolicy.maxRetries).toBe(1);
    expect(getDefaultConfig().extractionRuleDefaults.ruleSections.commonExtractionRules).not.toContain(
      "调用方可追加运行期规则。"
    );
    expect(
      getDefaultConfig().extractionRuleDefaults.templateBatching.nonMergeableTemplateTags
    ).not.toContain("solo");
    expect(getDefaultConfig().templatePromptProfileDefaults.exampleSectionPatterns).not.toContain(
      "custom-example"
    );
    expect(getDefaultConfig().coverageIndexDefaults.keyFields).not.toContain("customKey");
  });

  it("provides job scheduler defaults for multi-book concurrency", () => {
    expect(getDefaultConfig().jobSchedulerDefaults).toEqual({
      maxConcurrentJobs: 1,
      maxAllowedConcurrentJobs: 10,
      maxConcurrentJobsPerBook: 1,
      queuedByGlobalLimitText: "等待可用运行槽",
      queuedByBookLimitText: "等待同书任务完成"
    });
  });

  it("provides initial window timing estimate bounds", () => {
    expect(getDefaultConfig().jobTimingDefaults).toEqual({
      initialWindowEstimateMinMs: 90000,
      initialWindowEstimateMaxMs: 120000
    });
  });

  it("provides retry policy defaults for failed jobs and LLM fallback switching", () => {
    expect(getDefaultConfig().jobFailureRetryDefaults).toEqual({
      autoRetryOnFailure: true,
      failureRetryIntervalMs: 300000,
      nonAutoRetryableFailureCodes: ["STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"]
    });
    expect(getDefaultConfig().llmFailurePolicyDefaults).toEqual({
      requestAttemptTimeoutMs: 180000,
      nonRetryableContextLimitFragments: expect.arrayContaining([
        "context_length_exceeded",
        "maximum context length",
        "上下文长度超限"
      ]),
      toolChoiceUnsupportedMessageFragments: expect.arrayContaining([
        "does not support this tool_choice"
      ]),
      sensitiveInputHttpStatuses: [400, 403, 422],
      sensitiveInputErrorCodes: expect.arrayContaining(["image_content_policy_violation"]),
      sensitiveInputMessageFragments: expect.arrayContaining(["input new_sensitive"]),
      switchableHttpStatuses: [408, 409, 425, 429, 500, 502, 503, 504, 529],
      switchableMessageFragments: expect.arrayContaining([
        "rate limit",
        "too many requests",
        "quota",
        "insufficient_quota",
        "insufficient balance",
        "余额不足",
        "额度不足",
        "timeout",
        "timed out"
      ]),
      switchableNetworkErrorFragments: expect.arrayContaining([
        "terminated",
        "fetch failed",
        "network error",
        "socket hang up",
        "ECONNRESET",
        "ETIMEDOUT",
        "EPIPE",
        "UND_ERR"
      ]),
      maxAutoFallbackRoundsPerWindow: 2
    });
  });

  it("starts template batches at ten-way concurrency and ramps up gradually", () => {
    expect(getDefaultConfig().templateBatchConcurrencyDefaults).toEqual({
      initialConcurrency: 10,
      maxConcurrency: 20,
      successfulWindowsPerIncrease: 20,
      increaseStep: 1,
      schedulingStrategy: "least_served_round_robin",
      maxLeadWindows: 3
    });
  });
});
