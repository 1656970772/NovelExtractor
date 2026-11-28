import { describe, expect, it } from "vitest";
import { getDefaultConfig } from "./defaults";
import { ConfigInvariantError, assertValidConfigInvariants } from "./configInvariants";
import type { NovelExtractorConfig } from "./schema";

interface JobFailureRetryDefaultsTestShape {
  autoRetryOnFailure: boolean;
  failureRetryIntervalMs: number;
  nonAutoRetryableFailureCodes: string[];
}

interface LlmFailurePolicyDefaultsTestShape {
  requestAttemptTimeoutMs: number;
  nonRetryableContextLimitFragments: string[];
  sensitiveInputHttpStatuses: number[];
  sensitiveInputErrorCodes: string[];
  sensitiveInputMessageFragments: string[];
  toolChoiceUnsupportedMessageFragments: string[];
  switchableHttpStatuses: number[];
  switchableMessageFragments: string[];
  switchableNetworkErrorFragments: string[];
  maxAutoFallbackRoundsPerWindow: number;
}

function expectInvariantViolation(config: NovelExtractorConfig, messagePattern: RegExp): void {
  expect(() => assertValidConfigInvariants(config)).toThrow(ConfigInvariantError);
  expect(() => assertValidConfigInvariants(config)).toThrow(messagePattern);
}

describe("config invariants", () => {
  it("accepts the default config", () => {
    expect(() => assertValidConfigInvariants(getDefaultConfig())).not.toThrow();
  });

  it("requires provider ids to be unique", () => {
    const config = getDefaultConfig();
    config.providerPresets.push({ ...config.providerPresets[0] });

    expectInvariantViolation(config, /provider preset id/i);
  });

  it("requires model ids to be non-empty", () => {
    const config = getDefaultConfig();
    config.providerPresets[0].models[0].id = " ";

    expectInvariantViolation(config, /model id/i);
  });

  it("requires model fallback priorities to be non-negative integers", () => {
    const config = getDefaultConfig();
    config.providerPresets[0].models[0].fallbackPriority = -1;

    expectInvariantViolation(config, /model fallback priority/i);
  });

  it("requires official provider presets to keep cc-switch protocol metadata", () => {
    const missingFormat = getDefaultConfig();
    delete (missingFormat.providerPresets[0] as unknown as Record<string, unknown>).apiFormat;
    expectInvariantViolation(missingFormat, /provider api format/i);

    const missingBaseCandidate = getDefaultConfig();
    missingBaseCandidate.providerPresets[0].endpointCandidates = ["https://mirror.example.com/v1"];
    expectInvariantViolation(missingBaseCandidate, /endpoint candidates/i);

    const invalidToolChoicePolicy = getDefaultConfig();
    (invalidToolChoicePolicy.providerPresets[0] as unknown as Record<string, unknown>)
      .toolChoicePolicy = "unsupported";
    expectInvariantViolation(invalidToolChoicePolicy, /provider tool choice policy/i);

    const invalidReasoning = getDefaultConfig();
    (invalidReasoning.providerPresets[0] as unknown as Record<string, unknown>).reasoning = {
      supportsThinking: true,
      supportsEffort: true,
      thinkingParam: "",
      effortParam: "reasoning_effort",
      outputFormat: "reasoning_content"
    };
    expectInvariantViolation(invalidReasoning, /provider reasoning/i);
  });

  it.each([
    {
      label: "Anthropic Native",
      apiFormat: "anthropic_messages" as const,
      authScheme: "anthropic-api-key" as const,
      baseUrl: "https://api.anthropic.com/v1"
    },
    {
      label: "Gemini Native",
      apiFormat: "gemini_generate_content" as const,
      authScheme: "google-api-key" as const,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta"
    },
    {
      label: "Bedrock Converse",
      apiFormat: "bedrock_converse" as const,
      authScheme: "aws-sigv4" as const,
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com"
    }
  ])("accepts native LLM protocol api format $apiFormat", ({ label, apiFormat, authScheme, baseUrl }) => {
    const config = getDefaultConfig();
    config.providerPresets[0] = {
      ...config.providerPresets[0],
      displayName: label,
      apiFormat,
      authScheme,
      baseUrl,
      endpointCandidates: [baseUrl]
    };

    expect(() => assertValidConfigInvariants(config)).not.toThrow();
  });

  it("rejects provider auth schemes that do not match the api format", () => {
    const config = getDefaultConfig();
    config.providerPresets[0] = {
      ...config.providerPresets[0],
      apiFormat: "anthropic_messages",
      authScheme: "bearer"
    };

    expectInvariantViolation(config, /provider auth scheme.*anthropic_messages/i);
  });

  it("requires template names and default output file names to be non-empty", () => {
    const missingName = getDefaultConfig();
    missingName.builtInTemplates[0].name = "";
    expectInvariantViolation(missingName, /template name/i);

    const missingOutputFile = getDefaultConfig();
    missingOutputFile.builtInTemplates[0].defaultOutputFileName = " ";
    expectInvariantViolation(missingOutputFile, /default output file name/i);
  });

  it("requires extraction chapter defaults to be valid integers and ordered", () => {
    const zeroSingleRun = getDefaultConfig();
    zeroSingleRun.extractionParameterDefaults.singleRunChapterCount = 0;
    expectInvariantViolation(zeroSingleRun, /single run chapter count/i);

    const tooSmallExtractionWindow = getDefaultConfig();
    tooSmallExtractionWindow.extractionParameterDefaults.singleRunChapterCount = 3;
    tooSmallExtractionWindow.extractionParameterDefaults.extractionChapterCount = 2;
    expectInvariantViolation(tooSmallExtractionWindow, /greater than or equal/i);
  });

  it("requires overlap chapter count to be a non-negative integer smaller than single-run count", () => {
    const negativeOverlap = getDefaultConfig();
    negativeOverlap.extractionParameterDefaults.overlapChapterCount = -1;
    expectInvariantViolation(negativeOverlap, /overlap chapter count/i);

    const fractionalOverlap = getDefaultConfig();
    fractionalOverlap.extractionParameterDefaults.overlapChapterCount = 0.5;
    expectInvariantViolation(fractionalOverlap, /overlap chapter count/i);

    const overlapMatchesSingleRun = getDefaultConfig();
    overlapMatchesSingleRun.extractionParameterDefaults.singleRunChapterCount = 2;
    overlapMatchesSingleRun.extractionParameterDefaults.overlapChapterCount = 2;
    expectInvariantViolation(overlapMatchesSingleRun, /less than single run chapter count/i);
  });

  it("requires menu item ids to be unique across menus", () => {
    const config = getDefaultConfig();
    config.menu.userMenu.push({ ...config.menu.mainNavigation[0] });

    expectInvariantViolation(config, /menu item id/i);
  });

  it("requires task actions to be allowed by schema", () => {
    const config = getDefaultConfig();
    (config.taskStatus.pending.allowedActions as string[]).push("archive");

    expectInvariantViolation(config, /task action/i);
  });

  it("requires route failure max retries to be a non-negative integer", () => {
    const negativeRetries = getDefaultConfig();
    negativeRetries.extractionRuleDefaults.routeFailurePolicy.maxRetries = -1;
    expectInvariantViolation(negativeRetries, /route failure max retries/i);

    const fractionalRetries = getDefaultConfig();
    fractionalRetries.extractionRuleDefaults.routeFailurePolicy.maxRetries = 1.5;
    expectInvariantViolation(fractionalRetries, /route failure max retries/i);
  });

  it("requires route failure policy enum values to be allowed", () => {
    const invalidStrategy = getDefaultConfig();
    invalidStrategy.extractionRuleDefaults.routeFailurePolicy.fallbackStrategy = "alwaysRetry" as never;
    expectInvariantViolation(invalidStrategy, /fallback strategy/i);

    const invalidSource = getDefaultConfig();
    invalidSource.extractionRuleDefaults.routeFailurePolicy.fallbackSource = "handler" as never;
    expectInvariantViolation(invalidSource, /fallback source/i);

    const invalidNoMatch = getDefaultConfig();
    invalidNoMatch.extractionRuleDefaults.routeFailurePolicy.onFallbackNoMatch = "throw" as never;
    expectInvariantViolation(invalidNoMatch, /fallback no match/i);
  });

  it("requires each extraction rule section to contain non-empty rules", () => {
    const cases: Array<{
      name: "commonExtractionRules" | "writeRules" | "skipAlreadyExtractedRules";
      invalidRules: string[];
      messagePattern: RegExp;
    }> = [
      { name: "commonExtractionRules", invalidRules: [], messagePattern: /common extraction rules/i },
      { name: "commonExtractionRules", invalidRules: [" "], messagePattern: /common extraction rules/i },
      { name: "writeRules", invalidRules: [], messagePattern: /write rules/i },
      { name: "writeRules", invalidRules: [" "], messagePattern: /write rules/i },
      { name: "skipAlreadyExtractedRules", invalidRules: [], messagePattern: /skip already extracted rules/i },
      { name: "skipAlreadyExtractedRules", invalidRules: [" "], messagePattern: /skip already extracted rules/i },
    ];

    for (const testCase of cases) {
      const config = getDefaultConfig();
      config.extractionRuleDefaults.ruleSections[testCase.name] = testCase.invalidRules;
      expectInvariantViolation(config, testCase.messagePattern);
    }
  });

  it("requires template group fallback strategy to be allowed", () => {
    const config = getDefaultConfig();
    config.extractionRuleDefaults.templateGroupFallbackStrategy = "first-template" as never;

    expectInvariantViolation(config, /template group fallback strategy/i);
  });

  it("requires max full templates per call to be a positive integer", () => {
    for (const invalidValue of [0, 1.5]) {
      const config = getDefaultConfig();
      config.extractionRuleDefaults.maxFullTemplatesPerCall = invalidValue;
      expectInvariantViolation(config, /max full templates per call/i);
    }
  });

  it("requires template batching defaults to be configured and synced with the compatibility field", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults.extractionRuleDefaults as unknown as Record<string, unknown>)
      .templateBatching;
    expectInvariantViolation(missingDefaults, /template batching defaults/i);

    const invalidBatchSize = getDefaultConfig();
    invalidBatchSize.extractionRuleDefaults.templateBatching.maxTemplatesPerCall = 0;
    expectInvariantViolation(invalidBatchSize, /template batching max templates per call/i);

    const invalidBudget = getDefaultConfig();
    invalidBudget.extractionRuleDefaults.templateBatching.promptBudgetChars = 0;
    expectInvariantViolation(invalidBudget, /template batching prompt budget chars/i);

    const duplicateTags = getDefaultConfig();
    duplicateTags.extractionRuleDefaults.templateBatching.nonMergeableTemplateTags = [
      "high-risk",
      "high-risk"
    ];
    expectInvariantViolation(duplicateTags, /non-mergeable template tags/i);

    const divergedCompatibilityField = getDefaultConfig();
    divergedCompatibilityField.extractionRuleDefaults.maxFullTemplatesPerCall = 2;
    expectInvariantViolation(divergedCompatibilityField, /must match template batching/i);
  });

  it.each([0, -1])(
    "requires template batch failure retry interval to be positive: %s",
    (failureRetryIntervalMs) => {
      const config = getDefaultConfig();
      config.extractionRuleDefaults.templateBatching.failureRetryIntervalMs = failureRetryIntervalMs;

      expectInvariantViolation(config, /template batching failure retry interval/i);
    }
  );

  it("requires template prompt profile defaults to be configured", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).templatePromptProfileDefaults;
    expectInvariantViolation(missingDefaults, /template prompt profile defaults/i);

    const missingPatterns = getDefaultConfig();
    missingPatterns.templatePromptProfileDefaults.exampleSectionPatterns = [];
    expectInvariantViolation(missingPatterns, /example section patterns/i);

    const invalidMinChars = getDefaultConfig();
    invalidMinChars.templatePromptProfileDefaults.minProfileChars = 0;
    expectInvariantViolation(invalidMinChars, /template prompt profile min chars/i);
  });

  it("requires coverage index defaults to be outside model-readable reports paths", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).coverageIndexDefaults;
    expectInvariantViolation(missingDefaults, /coverage index defaults/i);

    const reportsPath = getDefaultConfig();
    reportsPath.coverageIndexDefaults.relativePath = "reports/.index/coverage.json";
    expectInvariantViolation(reportsPath, /must not be under reports/i);

    const absolutePath = getDefaultConfig();
    absolutePath.coverageIndexDefaults.relativePath = "C:/tmp/coverage.json";
    expectInvariantViolation(absolutePath, /coverage index relative path/i);

    const invalidStrategy = getDefaultConfig();
    invalidStrategy.coverageIndexDefaults.corruptionStrategy = "ignore" as never;
    expectInvariantViolation(invalidStrategy, /coverage index corruption strategy/i);

    const duplicateFields = getDefaultConfig();
    duplicateFields.coverageIndexDefaults.keyFields = ["bookId", "bookId"];
    expectInvariantViolation(duplicateFields, /coverage index key fields/i);
  });

  it("requires staged-card flow defaults to preserve the staged protocol boundaries", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).stagedCardFlowDefaults;
    expectInvariantViolation(missingDefaults, /staged card flow defaults/i);

    const invalidSummaryLimit = getDefaultConfig();
    invalidSummaryLimit.stagedCardFlowDefaults.summaryMaxChars = 0;
    expectInvariantViolation(invalidSummaryLimit, /staged card summary max chars/i);

    const invalidSummaryTarget = getDefaultConfig();
    invalidSummaryTarget.stagedCardFlowDefaults.summaryTargetChars =
      invalidSummaryTarget.stagedCardFlowDefaults.summaryMaxChars;
    expectInvariantViolation(invalidSummaryTarget, /summary target chars must be lower/i);

    const invalidInteractionLimit = getDefaultConfig();
    invalidInteractionLimit.stagedCardFlowDefaults.modelInteractionMaxChars = 0;
    expectInvariantViolation(invalidInteractionLimit, /model interaction max chars/i);

    const invalidWholeCardMergeLimit = getDefaultConfig();
    invalidWholeCardMergeLimit.stagedCardFlowDefaults.wholeCardMergeMaxChars =
      invalidWholeCardMergeLimit.stagedCardFlowDefaults.modelInteractionMaxChars + 1;
    expectInvariantViolation(invalidWholeCardMergeLimit, /whole-card merge max chars/i);

    const invalidMatchRejectionLimit = getDefaultConfig();
    invalidMatchRejectionLimit.stagedCardFlowDefaults.maxMatchRejectionRounds = 0;
    expectInvariantViolation(invalidMatchRejectionLimit, /max match rejection rounds/i);

    for (const invalidValue of [-1, 1.5, 4]) {
      const invalidScopeReviewRetries = getDefaultConfig();
      invalidScopeReviewRetries.stagedCardFlowDefaults.scopeReviewMaxUncertainRetries = invalidValue;
      expectInvariantViolation(
        invalidScopeReviewRetries,
        /scope review max uncertain retries/i
      );
    }
    for (const validBoundary of [0, 3]) {
      const validScopeReviewRetries = getDefaultConfig();
      validScopeReviewRetries.stagedCardFlowDefaults.scopeReviewMaxUncertainRetries = validBoundary;
      expect(() => assertValidConfigInvariants(validScopeReviewRetries)).not.toThrow();
    }

    const invalidCandidateBatching = getDefaultConfig();
    invalidCandidateBatching.stagedCardFlowDefaults.batching.candidateScreening.defaultSize =
      invalidCandidateBatching.stagedCardFlowDefaults.batching.candidateScreening.maxSize + 1;
    expectInvariantViolation(invalidCandidateBatching, /candidate screening batch sizes/i);

    const invalidMergeBatching = getDefaultConfig();
    invalidMergeBatching.stagedCardFlowDefaults.batching.merge.minSize = 0;
    expectInvariantViolation(invalidMergeBatching, /merge minimum batch size/i);

    const invalidTools = getDefaultConfig();
    (invalidTools.stagedCardFlowDefaults.stageToolNames as {
      merge: { whole_card: string[] };
    }).merge.whole_card = ["apply_whole_card_changes", "write_file"];
    expectInvariantViolation(invalidTools, /staged card merge tool names/i);

    const invalidBoundaryProfile = getDefaultConfig();
    invalidBoundaryProfile.stagedCardFlowDefaults.defaultCardBoundaryProfile.cardHeadingLevel = 4 as never;
    expectInvariantViolation(invalidBoundaryProfile, /staged card default boundary profile heading level/i);

    const unsafeSensitiveDisposition = getDefaultConfig();
    unsafeSensitiveDisposition.stagedCardFlowDefaults.sensitiveInputPolicy.scopes.unscoped_artifact
      .disposition = "recover_window" as never;
    expectInvariantViolation(unsafeSensitiveDisposition, /unscoped_artifact disposition/i);

    const invalidSensitiveAttemptLimit = getDefaultConfig();
    invalidSensitiveAttemptLimit.stagedCardFlowDefaults.sensitiveInputPolicy.scopes.raw_window.maxAttempts = 0;
    expectInvariantViolation(invalidSensitiveAttemptLimit, /raw_window max attempts/i);
  });

  it("requires a versioned staged-card retrieval mode and safe cache path", () => {
    const missingRetrieval = getDefaultConfig();
    delete (missingRetrieval.stagedCardFlowDefaults as unknown as Record<string, unknown>)
      .cardRetrieval;
    expectInvariantViolation(missingRetrieval, /staged card retrieval defaults/i);

    const invalidVersion = getDefaultConfig();
    invalidVersion.stagedCardFlowDefaults.cardRetrieval.contractVersion = "card-retrieval-v2" as never;
    expectInvariantViolation(invalidVersion, /retrieval contract version/i);

    const invalidMode = getDefaultConfig();
    invalidMode.stagedCardFlowDefaults.cardRetrieval.mode = "vector_only" as never;
    expectInvariantViolation(invalidMode, /retrieval mode/i);

    for (const unsafePath of [
      "C:/tmp/card-retrieval",
      "../card-retrieval",
      "reports",
      "reports/.retrieval"
    ]) {
      const config = getDefaultConfig();
      config.stagedCardFlowDefaults.cardRetrieval.cacheRelativeDirectory = unsafePath;
      expectInvariantViolation(config, /retrieval cache relative directory/i);
    }
  });

  it("requires staged-card retrieval fallback and pool values to be safe", () => {
    const invalidFallback = getDefaultConfig();
    invalidFallback.stagedCardFlowDefaults.cardRetrieval.fallback.onUnavailable = "ignore" as never;
    expectInvariantViolation(invalidFallback, /retrieval unavailable fallback/i);

    const reversedPool = getDefaultConfig();
    reversedPool.stagedCardFlowDefaults.cardRetrieval.pool.minCandidates = 31;
    expectInvariantViolation(reversedPool, /min candidates must not exceed max candidates/i);

    const invalidBudget = getDefaultConfig();
    invalidBudget.stagedCardFlowDefaults.cardRetrieval.pool.maxSerializedChars = 0;
    expectInvariantViolation(invalidBudget, /pool max serialized chars/i);

    const invalidAdditionalCandidates = getDefaultConfig();
    invalidAdditionalCandidates.stagedCardFlowDefaults.cardRetrieval.pool.maxAdditionalCandidates = -1;
    expectInvariantViolation(invalidAdditionalCandidates, /pool max additional candidates/i);

    const invalidFloor = getDefaultConfig();
    invalidFloor.stagedCardFlowDefaults.cardRetrieval.pool.relativeScoreFloor = 1.1;
    expectInvariantViolation(invalidFloor, /relative score floor/i);

    const invalidRrfK = getDefaultConfig();
    invalidRrfK.stagedCardFlowDefaults.cardRetrieval.pool.rrfK = Number.POSITIVE_INFINITY;
    expectInvariantViolation(invalidRrfK, /pool RRF K/i);
  });

  it("requires valid local staged-card retrieval channels", () => {
    const noLocalChannel = getDefaultConfig();
    const channels = noLocalChannel.stagedCardFlowDefaults.cardRetrieval.channels;
    channels.exactName.enabled = false;
    channels.alias.enabled = false;
    channels.mention.enabled = false;
    channels.lexical.enabled = false;
    channels.relationship.enabled = false;
    expectInvariantViolation(noLocalChannel, /at least one local retrieval channel/i);

    const invalidWeight = getDefaultConfig();
    invalidWeight.stagedCardFlowDefaults.cardRetrieval.channels.exactName.weight = 0;
    expectInvariantViolation(invalidWeight, /exact-name channel weight/i);

    const duplicateStopNames = getDefaultConfig();
    duplicateStopNames.stagedCardFlowDefaults.cardRetrieval.channels.mention.stopNames = ["其", "其"];
    expectInvariantViolation(duplicateStopNames, /mention channel stop names/i);

    const invalidNgrams = getDefaultConfig();
    invalidNgrams.stagedCardFlowDefaults.cardRetrieval.channels.lexical.chineseNgrams = [2, 0];
    expectInvariantViolation(invalidNgrams, /Chinese n-gram/i);

    const invalidK1 = getDefaultConfig();
    invalidK1.stagedCardFlowDefaults.cardRetrieval.channels.lexical.k1 = 0;
    expectInvariantViolation(invalidK1, /BM25 k1/i);

    const duplicateQueryView = getDefaultConfig();
    duplicateQueryView.stagedCardFlowDefaults.cardRetrieval.channels.lexical.queryViews.push({
      sources: ["card_name"],
      weight: 1
    });
    expectInvariantViolation(duplicateQueryView, /query views must be unique/i);
  });

  it("requires relationship retrieval limits, thresholds and relation policies to be valid", () => {
    const invalidLimit = getDefaultConfig();
    invalidLimit.stagedCardFlowDefaults.cardRetrieval.channels.relationship.limit = 0;
    expectInvariantViolation(invalidLimit, /relationship channel limit/i);

    const invalidThreshold = getDefaultConfig();
    invalidThreshold.stagedCardFlowDefaults.cardRetrieval.channels.relationship.minScore = -0.1;
    expectInvariantViolation(invalidThreshold, /relationship channel min score/i);

    const invalidMaxHops = getDefaultConfig();
    invalidMaxHops.stagedCardFlowDefaults.cardRetrieval.channels.relationship.maxHops = 0;
    expectInvariantViolation(invalidMaxHops, /relationship channel max hops/i);

    const invalidHopDecay = getDefaultConfig();
    invalidHopDecay.stagedCardFlowDefaults.cardRetrieval.channels.relationship.hopDecay = 1.1;
    expectInvariantViolation(invalidHopDecay, /relationship channel hop decay/i);

    const invalidInfiniteThreshold = getDefaultConfig();
    invalidInfiniteThreshold.stagedCardFlowDefaults.cardRetrieval.channels.relationship.minScore =
      Number.POSITIVE_INFINITY;
    expectInvariantViolation(invalidInfiniteThreshold, /relationship channel min score/i);

    const invalidMinTargetNameChars = getDefaultConfig();
    invalidMinTargetNameChars.stagedCardFlowDefaults.cardRetrieval.channels.relationship.minTargetNameChars = 0;
    expectInvariantViolation(invalidMinTargetNameChars, /min target name chars/i);

    const duplicateStopTargetNames = getDefaultConfig();
    duplicateStopTargetNames.stagedCardFlowDefaults.cardRetrieval.channels.relationship.stopTargetNames = [
      "未知",
      " 未知 "
    ];
    expectInvariantViolation(duplicateStopTargetNames, /stop target names must be unique/i);

    const blankStopTargetName = getDefaultConfig();
    blankStopTargetName.stagedCardFlowDefaults.cardRetrieval.channels.relationship.stopTargetNames = [
      " "
    ];
    expectInvariantViolation(blankStopTargetName, /stop target names 1/i);

    const invalidWeight = getDefaultConfig();
    invalidWeight.stagedCardFlowDefaults.cardRetrieval.channels.relationship.relationTypes = {
      parent: { weight: 0 }
    };
    expectInvariantViolation(invalidWeight, /relation type parent weight/i);

    const missingPolicies = getDefaultConfig();
    missingPolicies.stagedCardFlowDefaults.cardRetrieval.channels.relationship = {
      ...missingPolicies.stagedCardFlowDefaults.cardRetrieval.channels.relationship,
      enabled: true,
      relationTypes: {},
      fieldRules: []
    };
    expectInvariantViolation(missingPolicies, /must configure relation types and field rules/i);

    const duplicateFieldName = getDefaultConfig();
    duplicateFieldName.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0] = {
      ...duplicateFieldName.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0],
      fieldNames: ["空间父级", " 空间父级 "]
    };
    expectInvariantViolation(duplicateFieldName, /field rule 1 field names must be unique/i);

    const emptyFieldNames = getDefaultConfig();
    emptyFieldNames.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0] = {
      ...emptyFieldNames.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0],
      fieldNames: []
    };
    expectInvariantViolation(emptyFieldNames, /field rule 1 field names must contain/i);

    const blankFieldName = getDefaultConfig();
    blankFieldName.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0] = {
      ...blankFieldName.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0],
      fieldNames: [" "]
    };
    expectInvariantViolation(blankFieldName, /field rule 1 field names 1/i);

    const unknownRelationType = getDefaultConfig();
    unknownRelationType.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0] = {
      ...unknownRelationType.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0],
      relationType: "missing_relation"
    };
    expectInvariantViolation(unknownRelationType, /field rule 1 relation type must exist/i);

    const invalidDirection = getDefaultConfig();
    invalidDirection.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0] = {
      ...invalidDirection.stagedCardFlowDefaults.cardRetrieval.channels.relationship.fieldRules[0],
      direction: "sideways" as never
    };
    expectInvariantViolation(invalidDirection, /field rule 1 direction/i);

    const validRelationship = getDefaultConfig();
    validRelationship.stagedCardFlowDefaults.cardRetrieval.channels.relationship = {
      enabled: true,
      weight: 2,
      limit: 40,
      minScore: 2.5,
      maxHops: 2,
      hopDecay: 0.5,
      minTargetNameChars: 2,
      stopTargetNames: [],
      relationTypes: {
        parent: { weight: 2 },
        component: { weight: 1.5 }
      },
      fieldRules: [
        {
          fieldNames: ["父级"],
          relationType: "parent",
          direction: "outbound"
        },
        {
          fieldNames: ["组件"],
          relationType: "component",
          direction: "inbound"
        }
      ]
    };
    validRelationship.stagedCardFlowDefaults.cardRetrieval.channels.exactName.enabled = false;
    validRelationship.stagedCardFlowDefaults.cardRetrieval.channels.alias.enabled = false;
    validRelationship.stagedCardFlowDefaults.cardRetrieval.channels.mention.enabled = false;
    validRelationship.stagedCardFlowDefaults.cardRetrieval.channels.lexical.enabled = false;
    expect(() => assertValidConfigInvariants(validRelationship)).not.toThrow();
  });

  it("requires enabled semantic retrieval to resolve provider, model and dimensions", () => {
    const missingProviderFields = getDefaultConfig();
    missingProviderFields.stagedCardFlowDefaults.cardRetrieval.channels.semantic.enabled = true;
    expectInvariantViolation(missingProviderFields, /enabled semantic channel provider id/i);

    const blankProvider = getDefaultConfig();
    blankProvider.stagedCardFlowDefaults.cardRetrieval.channels.semantic.providerId = " ";
    expectInvariantViolation(blankProvider, /semantic channel provider id/i);

    const invalidDimensions = getDefaultConfig();
    invalidDimensions.stagedCardFlowDefaults.cardRetrieval.channels.semantic.dimensions = 0;
    expectInvariantViolation(invalidDimensions, /semantic channel dimensions/i);

    const invalidNormalized = getDefaultConfig();
    (invalidNormalized.stagedCardFlowDefaults.cardRetrieval.channels.semantic as unknown as Record<string, unknown>)
      .normalized = "false";
    expectInvariantViolation(invalidNormalized, /semantic channel normalized/i);

    const invalidTimeout = getDefaultConfig();
    invalidTimeout.stagedCardFlowDefaults.cardRetrieval.channels.semantic.timeoutMs = 0;
    expectInvariantViolation(invalidTimeout, /semantic channel timeout/i);

    const invalidSendDimensions = getDefaultConfig();
    (invalidSendDimensions.stagedCardFlowDefaults.cardRetrieval.channels.semantic as unknown as Record<string, unknown>)
      .sendDimensions = "yes";
    expectInvariantViolation(invalidSendDimensions, /semantic channel send dimensions/i);

    const validSemantic = getDefaultConfig();
    validSemantic.stagedCardFlowDefaults.cardRetrieval.channels.semantic = {
      ...validSemantic.stagedCardFlowDefaults.cardRetrieval.channels.semantic,
      enabled: true,
      // Runtime provider configs have instance IDs that intentionally differ
      // from the static preset catalog IDs.
      providerId: "provider-config-instance-1",
      model: "embedding-test-model",
      dimensions: 768
    };
    expect(() => assertValidConfigInvariants(validSemantic)).not.toThrow();
  });

  it("validates staged-card retrieval profile overrides after merging with base defaults", () => {
    const reversedPool = getDefaultConfig();
    reversedPool.stagedCardFlowDefaults.cardRetrieval.profileOverrides["template:test"] = {
      pool: { minCandidates: 40 }
    };
    expectInvariantViolation(reversedPool, /profile template:test pool min candidates/i);

    const malformedChannel = getDefaultConfig();
    malformedChannel.stagedCardFlowDefaults.cardRetrieval.profileOverrides["report:test"] = {
      channels: { lexical: 1 as never }
    };
    expectInvariantViolation(malformedChannel, /lexical channel override/i);

    const noLocalChannel = getDefaultConfig();
    noLocalChannel.stagedCardFlowDefaults.cardRetrieval.profileOverrides["template:no-local"] = {
      channels: {
        exactName: { enabled: false },
        alias: { enabled: false },
        mention: { enabled: false },
        lexical: { enabled: false },
        relationship: { enabled: false }
      }
    };
    expectInvariantViolation(noLocalChannel, /at least one local retrieval channel/i);

    const validOverride = getDefaultConfig();
    validOverride.stagedCardFlowDefaults.cardRetrieval.profileOverrides["template:large-system"] = {
      pool: { minCandidates: 20, maxCandidates: 40 },
      channels: {
        mention: { weight: 3, minNameChars: 1 },
        lexical: { limit: 40 },
        relationship: {
          enabled: true,
          limit: 40,
          stopTargetNames: ["无结果"],
          relationTypes: {
            component: { weight: 2 }
          },
          fieldRules: [
            {
              fieldNames: ["自定义组件"],
              relationType: "component",
              direction: "inbound"
            }
          ]
        }
      }
    };
    expect(() => assertValidConfigInvariants(validOverride)).not.toThrow();

    const invalidRelationshipOverride = getDefaultConfig();
    invalidRelationshipOverride.stagedCardFlowDefaults.cardRetrieval.profileOverrides[
      "template:invalid-relationship"
    ] = {
      channels: {
        relationship: {
          enabled: true,
          relationTypes: { parent: { weight: 0 } }
        }
      }
    };
    expectInvariantViolation(invalidRelationshipOverride, /relation type parent weight/i);
  });

  it("requires report path policy, rule layers and quantity policy defaults", () => {
    const missingPathPolicy = getDefaultConfig();
    delete (missingPathPolicy as unknown as Record<string, unknown>).reportPathPolicyDefaults;
    expectInvariantViolation(missingPathPolicy, /report path policy defaults/i);

    const nestedReports = getDefaultConfig();
    nestedReports.reportPathPolicyDefaults.allowSubdirectories = true;
    expectInvariantViolation(nestedReports, /flat report path policy/i);

    const missingRuleLayers = getDefaultConfig();
    missingRuleLayers.ruleLayerDefaults.p0HardRules = [];
    expectInvariantViolation(missingRuleLayers, /p0 hard rules/i);

    const invalidQuantityPolicy = getDefaultConfig();
    invalidQuantityPolicy.quantityPolicyDefaults.defaultMinItemsWhenEvidenceExists = -1;
    expectInvariantViolation(invalidQuantityPolicy, /quantity policy default minimum/i);
  });

  it("requires valid job scheduler concurrency limits", () => {
    expectInvariantViolation(withJobSchedulerDefaults({ maxConcurrentJobs: 0 }), /job scheduler max concurrent jobs/i);
    expectInvariantViolation(withJobSchedulerDefaults({ maxAllowedConcurrentJobs: 0 }), /job scheduler max allowed concurrent jobs/i);
    expectInvariantViolation(
      withJobSchedulerDefaults({ maxConcurrentJobs: 4, maxAllowedConcurrentJobs: 3 }),
      /job scheduler max concurrent jobs/i
    );
    expectInvariantViolation(withJobSchedulerDefaults({ maxConcurrentJobsPerBook: 2 }), /job scheduler per book/i);
  });

  it("requires job scheduler queue labels to be configured", () => {
    expectInvariantViolation(withJobSchedulerDefaults({ queuedByGlobalLimitText: " " }), /global limit queue text/i);
    expectInvariantViolation(withJobSchedulerDefaults({ queuedByBookLimitText: "" }), /book limit queue text/i);
  });

  it("requires MiniMax Token Plan quota matching rules to be valid", () => {
    const duplicateProvider = getDefaultConfig();
    duplicateProvider.minimaxTokenPlanWaitDefaults.providerPresetIds.push("minimax");
    expectInvariantViolation(duplicateProvider, /MiniMax Token Plan provider preset ids/i);

    const invalidModelPattern = getDefaultConfig();
    invalidModelPattern.minimaxTokenPlanWaitDefaults.textQuotaModelNamePatterns = ["["];
    expectInvariantViolation(invalidModelPattern, /text quota model name pattern is invalid/i);

    const duplicateRateLimitFragment = getDefaultConfig();
    duplicateRateLimitFragment.minimaxTokenPlanWaitDefaults.rateLimitMessageFragments = [
      "rate_limit_exceeded",
      "rate_limit_exceeded"
    ];
    expectInvariantViolation(duplicateRateLimitFragment, /rate limit message fragments/i);

    const invalidRateLimitDelay = getDefaultConfig();
    invalidRateLimitDelay.minimaxTokenPlanWaitDefaults.rateLimitRetryDelayMs = 0;
    expectInvariantViolation(invalidRateLimitDelay, /rate limit retry delay/i);
  });

  it("requires valid initial window timing estimate bounds", () => {
    const zeroMinimum = getDefaultConfig();
    zeroMinimum.jobTimingDefaults.initialWindowEstimateMinMs = 0;
    expectInvariantViolation(zeroMinimum, /initial window estimate minimum/i);

    const fractionalMaximum = getDefaultConfig();
    fractionalMaximum.jobTimingDefaults.initialWindowEstimateMaxMs = 120000.5;
    expectInvariantViolation(fractionalMaximum, /initial window estimate maximum/i);

    const reversedBounds = getDefaultConfig();
    reversedBounds.jobTimingDefaults.initialWindowEstimateMinMs = 120001;
    expectInvariantViolation(reversedBounds, /must not exceed/i);
  });

  it("requires failed job retry defaults to be configured with a positive interval", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).jobFailureRetryDefaults;
    expectInvariantViolation(missingDefaults, /job failure retry defaults/i);

    expectInvariantViolation(
      withJobFailureRetryDefaults({ failureRetryIntervalMs: 0 }),
      /failure retry interval/i
    );
    expectInvariantViolation(
      withJobFailureRetryDefaults({ failureRetryIntervalMs: 1.5 }),
      /failure retry interval/i
    );
    expectInvariantViolation(
      withJobFailureRetryDefaults({ autoRetryOnFailure: "yes" as unknown as boolean }),
      /automatic failed job retry default/i
    );

    expect(() =>
      assertValidConfigInvariants(
        withJobFailureRetryDefaults({ nonAutoRetryableFailureCodes: [] })
      )
    ).not.toThrow();
    expectInvariantViolation(
      withJobFailureRetryDefaults({ nonAutoRetryableFailureCodes: [" "] }),
      /non-auto-retryable failure codes/i
    );
    expectInvariantViolation(
      withJobFailureRetryDefaults({
        nonAutoRetryableFailureCodes: [
          "STAGED_MATCH_REJECTION_LIMIT_EXCEEDED",
          " staged_match_rejection_limit_exceeded "
        ]
      }),
      /non-auto-retryable failure codes.*unique/i
    );
  });

  it("requires valid adaptive template batch concurrency defaults", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>)
      .templateBatchConcurrencyDefaults;
    expectInvariantViolation(missingDefaults, /template batch concurrency defaults/i);

    const zeroInitial = getDefaultConfig();
    zeroInitial.templateBatchConcurrencyDefaults.initialConcurrency = 0;
    expectInvariantViolation(zeroInitial, /initial concurrency/i);

    const reversedBounds = getDefaultConfig();
    reversedBounds.templateBatchConcurrencyDefaults.initialConcurrency =
      reversedBounds.templateBatchConcurrencyDefaults.maxConcurrency + 1;
    expectInvariantViolation(reversedBounds, /must not exceed/i);

    const batchAffinity = getDefaultConfig();
    batchAffinity.templateBatchConcurrencyDefaults.schedulingStrategy = "batch_affinity";
    expect(() => assertValidConfigInvariants(batchAffinity)).not.toThrow();

    const missingStrategy = getDefaultConfig();
    delete (missingStrategy.templateBatchConcurrencyDefaults as unknown as Record<string, unknown>)
      .schedulingStrategy;
    expectInvariantViolation(missingStrategy, /template batch scheduling strategy/i);

    const invalidStrategy = getDefaultConfig();
    (
      invalidStrategy.templateBatchConcurrencyDefaults as unknown as Record<string, unknown>
    ).schedulingStrategy = "fastest_first";
    expectInvariantViolation(invalidStrategy, /template batch scheduling strategy/i);

    const zeroMaximumLead = getDefaultConfig();
    zeroMaximumLead.templateBatchConcurrencyDefaults.maxLeadWindows = 0;
    expect(() => assertValidConfigInvariants(zeroMaximumLead)).not.toThrow();

    const negativeMaximumLead = getDefaultConfig();
    negativeMaximumLead.templateBatchConcurrencyDefaults.maxLeadWindows = -1;
    expectInvariantViolation(negativeMaximumLead, /maximum lead windows/i);

    const fractionalMaximumLead = getDefaultConfig();
    fractionalMaximumLead.templateBatchConcurrencyDefaults.maxLeadWindows = 1.5;
    expectInvariantViolation(fractionalMaximumLead, /maximum lead windows/i);

    const missingMaximumLead = getDefaultConfig();
    delete (
      missingMaximumLead.templateBatchConcurrencyDefaults as unknown as Record<string, unknown>
    ).maxLeadWindows;
    expectInvariantViolation(missingMaximumLead, /maximum lead windows/i);
  });

  it("requires LLM failure policy defaults to contain switchable error rules", () => {
    const missingDefaults = getDefaultConfig();
    delete (missingDefaults as unknown as Record<string, unknown>).llmFailurePolicyDefaults;
    expectInvariantViolation(missingDefaults, /llm failure policy defaults/i);

    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ nonRetryableContextLimitFragments: [] }),
      /non-retryable context limit fragments/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ sensitiveInputHttpStatuses: [] }),
      /sensitive input http statuses/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ sensitiveInputErrorCodes: [] }),
      /sensitive input error codes/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ sensitiveInputMessageFragments: [] }),
      /sensitive input message fragments/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ toolChoiceUnsupportedMessageFragments: [] }),
      /tool choice unsupported message fragments/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableHttpStatuses: [] }),
      /switchable http statuses/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableHttpStatuses: [429, 429] }),
      /switchable http statuses/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableHttpStatuses: [99] }),
      /switchable http statuses/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableMessageFragments: ["rate limit", " "] }),
      /switchable message fragments/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ switchableNetworkErrorFragments: [] }),
      /switchable network error fragments/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ maxAutoFallbackRoundsPerWindow: 0 }),
      /max auto fallback rounds/i
    );
    expectInvariantViolation(
      withLlmFailurePolicyDefaults({ requestAttemptTimeoutMs: 0 }),
      /request attempt timeout/i
    );
  });
});

function withJobSchedulerDefaults(
  overrides: Partial<NovelExtractorConfig["jobSchedulerDefaults"]>
): NovelExtractorConfig {
  const config = getDefaultConfig();
  config.jobSchedulerDefaults = {
    maxConcurrentJobs: 2,
    maxAllowedConcurrentJobs: 3,
    maxConcurrentJobsPerBook: 1,
    queuedByGlobalLimitText: "等待可用运行槽",
    queuedByBookLimitText: "等待同书任务完成",
    ...overrides
  };
  return config;
}

function withJobFailureRetryDefaults(
  overrides: Partial<JobFailureRetryDefaultsTestShape>
): NovelExtractorConfig {
  const config = getDefaultConfig();
  (config as unknown as { jobFailureRetryDefaults: JobFailureRetryDefaultsTestShape })
    .jobFailureRetryDefaults = {
      autoRetryOnFailure: true,
      failureRetryIntervalMs: 300000,
      nonAutoRetryableFailureCodes: ["STAGED_MATCH_REJECTION_LIMIT_EXCEEDED"],
      ...overrides
    };
  return config;
}

function withLlmFailurePolicyDefaults(
  overrides: Partial<LlmFailurePolicyDefaultsTestShape>
): NovelExtractorConfig {
  const config = getDefaultConfig();
  (config as unknown as { llmFailurePolicyDefaults: LlmFailurePolicyDefaultsTestShape })
    .llmFailurePolicyDefaults = {
      requestAttemptTimeoutMs: 180000,
      nonRetryableContextLimitFragments: ["context_length_exceeded", "maximum context length"],
      sensitiveInputHttpStatuses: [400, 403],
      sensitiveInputErrorCodes: ["image_content_policy_violation"],
      sensitiveInputMessageFragments: ["input new_sensitive"],
      toolChoiceUnsupportedMessageFragments: ["does not support this tool_choice"],
      switchableHttpStatuses: [408, 429, 500],
      switchableMessageFragments: ["rate limit", "quota"],
      switchableNetworkErrorFragments: ["fetch failed", "ECONNRESET"],
      maxAutoFallbackRoundsPerWindow: 2,
      ...overrides
    };
  return config;
}
