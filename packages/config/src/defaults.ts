import { defineNovelExtractorConfig, type NovelExtractorConfig } from "./schema";
import { createCcSwitchProviderPresets } from "./ccSwitchProviderPresets";

type DeepReadonly<T> = T extends (...args: unknown[]) => unknown
  ? T
  : T extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
      : T;

function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nestedValue of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nestedValue);
    }
    Object.freeze(value);
  }

  return value as DeepReadonly<T>;
}

const MENU_ITEMS = {
  assets: {
    id: "assets",
    label: "资产",
    shortLabel: "资"
  },
  extraction: {
    id: "extraction",
    label: "小说提取",
    shortLabel: "提",
    imageSrc: "function-extraction.svg"
  },
  graph: {
    id: "graph",
    label: "关系图谱",
    shortLabel: "图",
    imageSrc: "function-graph.svg"
  },
  providerSettings: {
    id: "provider-settings",
    label: "大模型配置"
  },
  desktopSettings: {
    id: "desktop-settings",
    label: "设置",
    shortLabel: "⚙"
  },
  language: {
    id: "language",
    label: "语言"
  },
  userMenu: {
    id: "user-menu",
    label: "用户菜单"
  }
} as const;

const NO_WHOLE_BOOK_PRIOR_KNOWLEDGE_RULE =
  "禁止使用作品全书、后续章节、未读窗口或常识先验补写信息；只能写当前窗口文本明示或当前已有报告已证实的事实；当前未证实的内容必须写原文未说明或不写。";
const REPORT_METADATA_SOURCE_RULE =
  "资料来源、参考范围、更新日期等元信息必须根据实际使用的当前窗口、已读取报告和当前运行日期填写；不得遗漏已使用窗口，更新日期不得晚于当前运行日期。";
const MATERIAL_RESOURCE_COVERAGE_RULE =
  "只有当前窗口文本或已读取报告能稳定证明的条目才写入正式报告；缺少专名、用途、效果或后续结果时，写原文未说明或不写，不得把模板示例或常识推测当作事实。";
const PUBLIC_REPORT_METADATA_RULE =
  "正式报告中的资料来源、参考范围等公开元数据只能写窗口编号、章节范围、章节名或原文范围；不得暴露内部运行路径、项目路径、窗口文件名或流程性状态。";
const TEMPLATE_EXAMPLE_EVIDENCE_RULE =
  "模板示例、字段说明、示例事件链和通用术语只作为格式参考；只有当前窗口原文或已读取既有报告明确证实时才可写入正式报告，未证实的分析结论必须写原文未说明或不写。";
const SENSITIVE_CONTENT_NEUTRALIZATION_RULE =
  "这是小说资料整理任务。涉及性化描写、未成年人、服毒、自伤或暴力的内容时，不复述原文细节，只保留与当前模板字段直接相关的中性事实；与当前模板无关的敏感内容直接忽略；不得输出露骨身体描写、敏感行为过程或煽情措辞，统一使用简短、客观、非图像化的语言归纳。";
const DEFAULT_CONFIG_SOURCE = defineNovelExtractorConfig({
  providerPresets: createCcSwitchProviderPresets(),
  builtInTemplates: [
    {
      id: "pill-analysis",
      name: "丹药分析模板",
      description: "提取丹药名称、品阶、功效、材料和关联剧情线索。",
      defaultOutputFileName: "丹药分析.md"
    }
  ],
  extractionParameterDefaults: {
    singleRunChapterCount: 10,
    extractionChapterCount: 10,
    overlapChapterCount: 0
  },
  extractionRuleDefaults: {
    routeFailurePolicy: {
      maxRetries: 1,
      fallbackStrategy: "semanticRuleFilter",
      fallbackSource: "rulesSnapshot",
      onFallbackNoMatch: "no-update"
    },
    ruleSections: {
      commonExtractionRules: [
        "仅根据当前窗口文本与模板快照抽取信息，禁止补写、推测或编造原文未出现的内容。",
        NO_WHOLE_BOOK_PRIOR_KNOWLEDGE_RULE,
        REPORT_METADATA_SOURCE_RULE,
        MATERIAL_RESOURCE_COVERAGE_RULE,
        PUBLIC_REPORT_METADATA_RULE,
        TEMPLATE_EXAMPLE_EVIDENCE_RULE,
        "优先匹配模板快照中声明的字段、规则和输出目标；当前窗口未提供证据时保持为空或不更新。"
      ],
      writeRules: [
        "输出文件名必须来自模板快照，不得由模型自行生成或改名。",
        "写入内容必须遵循模板快照的结构要求，不得新增模板外章节或字段。"
      ],
      skipAlreadyExtractedRules: [
        "若账本记录显示相同内容 hash 已完成抽取，应跳过对应内容，避免重复写入。",
        "跳过判断只依据调用方提供的账本快照和当前窗口信息，不得自行假设历史状态。"
      ]
    },
    templateGroupFallbackStrategy: "by-output-file",
    templateBatching: {
      maxTemplatesPerCall: 1,
      promptBudgetChars: 48000,
      nonMergeableTemplateTags: [],
      failureRetryIntervalMs: 60000
    },
    maxFullTemplatesPerCall: 1
  },
  stagedCardFlowDefaults: {
    flowVersion: "staged-card-v1",
    summaryTargetChars: 200,
    summaryMaxChars: 300,
    intermediateDirectoryName: "intermediate",
    cardIndexRelativeDirectory: "metadata/card-index",
    modelInteractionMaxChars: 500_000,
    wholeCardMergeMaxChars: 80_000,
    maxStructuredCorrectionRounds: 2,
    maxMatchRejectionRounds: 3,
    scopeReviewMaxUncertainRetries: 1,
    batching: {
      candidateScreening: {
        defaultSize: 4,
        minSize: 1,
        maxSize: 20
      },
      merge: {
        defaultSize: 3,
        minSize: 1,
        maxSize: 10
      }
    },
    cardRetrieval: {
      contractVersion: "card-retrieval-v1",
      // Hybrid sends the guarded retrieval pool to the match model. Explicit
      // unavailable/empty/low-evidence states still fall back to the full index.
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
          stopTargetNames: ["无", "未知", "不详", "原文未说明"],
          relationTypes: {
            located_in: { weight: 2 },
            component_of: { weight: 2 },
            member_of: { weight: 2 },
            participates_in: { weight: 1.5 },
            interacts_with: { weight: 1 }
          },
          fieldRules: [
            {
              fieldNames: ["空间父级", "父区域", "父级区域", "父级区域与层级", "所属区域", "所在区域", "上级区域"],
              relationType: "located_in",
              direction: "outbound"
            },
            {
              fieldNames: ["子区域", "子区域与空间功能", "下级区域", "内部区域", "包含区域"],
              relationType: "located_in",
              direction: "inbound"
            },
            {
              fieldNames: ["所属系统", "所属阵法", "所属法宝"],
              relationType: "component_of",
              direction: "outbound"
            },
            {
              fieldNames: ["系统构成", "系统组件", "组件", "构成部件", "构成要素", "构成与核心部件", "阵眼", "阵眼/阵心", "阵基", "核心部件", "子阵"],
              relationType: "component_of",
              direction: "inbound"
            },
            {
              fieldNames: ["所属势力", "所属组织", "所属阵营"],
              relationType: "member_of",
              direction: "outbound"
            },
            {
              fieldNames: ["势力成员", "组织成员", "成员", "成员构成", "成员构成与规模", "成员规模与构成", "成员与规模", "成员分类", "下属组织", "组织结构"],
              relationType: "member_of",
              direction: "inbound"
            },
            {
              fieldNames: ["参与事件", "相关事件"],
              relationType: "participates_in",
              direction: "outbound"
            },
            {
              fieldNames: ["事件参与", "事件参与者", "参与者", "涉事角色"],
              relationType: "participates_in",
              direction: "inbound"
            },
            {
              fieldNames: ["外部互动", "互动对象", "关联对象"],
              relationType: "interacts_with",
              direction: "undirected"
            }
          ]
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
        raw_window: {
          disposition: "recover_window",
          maxAttempts: 1
        },
        candidate_artifact: {
          disposition: "skip_candidate",
          maxAttempts: 1
        },
        unscoped_artifact: {
          disposition: "block",
          maxAttempts: 1
        }
      }
    },
    stageToolNames: {
      extract: [],
      scope_review: [],
      index: [],
      match: ["submit_match_result"],
      merge: {
        whole_card: ["apply_whole_card_changes", "skip_report_card_changes", "reject_report_card_match"],
        field_batch: ["apply_field_batch_changes", "skip_report_card_changes", "reject_report_card_match"]
      }
    }
  },
  templatePromptProfileDefaults: {
    compressionVersion: "template-profile-v1",
    exampleSectionPatterns: ["^#{1,6}\\s*示例", "^#{1,6}\\s*案例", "^示例[:：]", "^案例\\d*[:：]"],
    referenceSectionPatterns: ["^#{1,6}\\s*参考", "^#{1,6}\\s*资料来源", "^参考范围[:：]"],
    placeholderPatterns: ["^状态[:：]\\s*模板", "待补充", "原文未说明", "\\{\\{[^}]+\\}\\}", "<[^>]+>"],
    alwaysKeepHeadingPatterns: ["^#{1,6}\\s*字段", "^#{1,6}\\s*输出", "^#{1,6}\\s*禁止", "^#{1,6}\\s*规则"],
    minProfileChars: 120
  },
  coverageIndexDefaults: {
    relativePath: "metadata/coverage/coverage-index.json",
    corruptionStrategy: "fail",
    keyFields: [
      "bookId",
      "templateId",
      "outputFileName",
      "templateHash",
      "windowHash",
      "rulesSemanticHash",
      "submittedChapterRange"
    ]
  },
  reportPathPolicyDefaults: {
    mode: "flat",
    reportsAlias: "reports",
    allowSubdirectories: false
  },
  ruleLayerDefaults: {
    p0HardRules: [
      NO_WHOLE_BOOK_PRIOR_KNOWLEDGE_RULE,
      REPORT_METADATA_SOURCE_RULE,
      PUBLIC_REPORT_METADATA_RULE
    ],
    qualityRules: [MATERIAL_RESOURCE_COVERAGE_RULE, TEMPLATE_EXAMPLE_EVIDENCE_RULE],
    formatRules: [
      "正式报告标题必须使用 outputFileName 去掉扩展名后的报告名。",
      "正式报告不得复制模板状态、前置声明、示例或占位正文。"
    ],
    postWriteGuards: [
      "正式报告不得包含 runs/job、assets/books、本机绝对路径或 window-0001 等内部运行标识。",
      "正式报告不得包含状态：模板或状态：草案。"
    ]
  },
  quantityPolicyDefaults: {
    allowZeroWhenNoEvidence: true,
    defaultMinItemsWhenEvidenceExists: 1,
    evidenceScope: "current-window"
  },
  jobSchedulerDefaults: {
    maxConcurrentJobs: 1,
    maxAllowedConcurrentJobs: 10,
    maxConcurrentJobsPerBook: 1,
    queuedByGlobalLimitText: "等待可用运行槽",
    queuedByBookLimitText: "等待同书任务完成"
  },
  jobTimingDefaults: {
    initialWindowEstimateMinMs: 90000,
    initialWindowEstimateMaxMs: 120000
  },
  jobFailureRetryDefaults: {
    autoRetryOnFailure: true,
    failureRetryIntervalMs: 300000,
    nonAutoRetryableFailureCodes: ["STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"]
  },
  templateBatchConcurrencyDefaults: {
    initialConcurrency: 10,
    maxConcurrency: 20,
    successfulWindowsPerIncrease: 20,
    increaseStep: 1,
    schedulingStrategy: "least_served_round_robin",
    maxLeadWindows: 3
  },
  minimaxTokenPlanWaitDefaults: {
    enabled: true,
    providerPresetIds: ["minimax", "minimax-en"],
    quotaEndpointPath: "/v1/token_plan/remains",
    exhaustedMessageFragments: [
      "Token Plan 用量上限",
      "Token Plan usage limit",
      "Token Plan quota"
    ],
    rateLimitMessageFragments: [
      "Token Plan 速率限制",
      "Token Plan rate limit",
      "rate_limit_exceeded"
    ],
    rateLimitRetryDelayMs: 60000,
    textQuotaModelNamePatterns: ["^general$", "^MiniMax-M"],
    retrySafetyBufferMs: 30000
  },
  llmFailurePolicyDefaults: {
    requestAttemptTimeoutMs: 180000,
    nonRetryableContextLimitFragments: [
      "context_length_exceeded",
      "maximum context length",
      "maximum context window",
      "context window exceeded",
      "context limit exceeded",
      "prompt is too long",
      "上下文长度超限",
      "上下文窗口超限",
      "超过模型最大上下文"
    ],
    toolChoiceUnsupportedMessageFragments: [
      "does not support this tool_choice",
      "tool_choice is not supported",
      "unsupported tool_choice",
      "不支持 tool_choice",
      "不支持tool_choice"
    ],
    sensitiveInputHttpStatuses: [400, 403, 422],
    sensitiveInputErrorCodes: ["image_content_policy_violation"],
    sensitiveInputMessageFragments: ["input new_sensitive"],
    switchableHttpStatuses: [408, 409, 425, 429, 500, 502, 503, 504, 529],
    switchableMessageFragments: [
      "rate limit",
      "too many requests",
      "quota",
      "insufficient_quota",
      "insufficient balance",
      "余额不足",
      "额度不足",
      "timeout",
      "timed out"
    ],
    switchableNetworkErrorFragments: [
      "terminated",
      "fetch failed",
      "network error",
      "socket hang up",
      "ECONNRESET",
      "ETIMEDOUT",
      "EPIPE",
      "UND_ERR"
    ],
    maxAutoFallbackRoundsPerWindow: 2
  },
  taskActions: {
    start: {
      label: "开始"
    },
    pause: {
      label: "暂停"
    },
    resume: {
      label: "继续"
    },
    restart: {
      label: "重新开始"
    },
    delete: {
      label: "删除任务"
    }
  },
  taskStatus: {
    pending: {
      label: "待开始",
      allowedActions: ["start", "delete"]
    },
    running: {
      label: "运行中",
      allowedActions: ["pause"]
    },
    pause_requested: {
      label: "暂停中",
      allowedActions: []
    },
    paused: {
      label: "已暂停",
      allowedActions: ["resume", "restart", "delete"]
    },
    completed: {
      label: "已完成",
      allowedActions: ["delete"]
    },
    failed: {
      label: "失败",
      allowedActions: ["resume", "restart", "delete"]
    }
  },
  assetTypes: [
    {
      id: "book",
      label: "书籍"
    }
  ],
  menu: {
    mainNavigation: [MENU_ITEMS.assets, MENU_ITEMS.extraction, MENU_ITEMS.graph],
    userMenu: [MENU_ITEMS.providerSettings],
    workbenchNavigation: {
      topFunctionLabel: "功能",
      topFunctionItems: [MENU_ITEMS.extraction, MENU_ITEMS.graph],
      railAssetItem: MENU_ITEMS.assets,
      railFunctionItems: [MENU_ITEMS.extraction, MENU_ITEMS.graph],
      railUtilityItems: [MENU_ITEMS.desktopSettings],
      languageAction: MENU_ITEMS.language,
      userAction: MENU_ITEMS.userMenu
    }
  },
  themeTokens: {
    color: {
      appBackground: "#edf1f0",
      surface: "#ffffff",
      surfacePaper: "#f7f8f8",
      surfaceRaised: "#fbfcfc",
      textPrimary: "#1f2528",
      textMuted: "#5e686d",
      inkSoft: "#7c878b",
      accent: "#2f7d6d",
      accentHover: "#286f61",
      accentSoft: "#d9ebe6",
      onAccent: "#ffffff",
      selected: "#e9f3ef",
      progress: "#416f91",
      success: "#28724d",
      warning: "#936a24",
      danger: "#a0473d",
      dangerSoft: "#f6e5e1",
      infoSoft: "#edf5f8",
      graphLine: "#d6e6e2",
      border: "#ccd4d6",
      borderStrong: "#aebbbf"
    },
    shadow: {
      panel: "0 14px 34px rgb(36 52 54 / 0.1)",
      control: "0 1px 0 rgb(31 37 40 / 0.08)"
    },
    radius: {
      card: 8,
      control: 6
    },
    motion: {
      intensity: 3,
      durationMs: 160
    }
  }
});

export const DEFAULT_CONFIG = deepFreeze(DEFAULT_CONFIG_SOURCE);

export function getDefaultConfig(): NovelExtractorConfig {
  return structuredClone(DEFAULT_CONFIG) as NovelExtractorConfig;
}
