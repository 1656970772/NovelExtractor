import type { StagedCardStage, StagedMergeMode } from "./stagedCardPrompts";

export type StagedModelRequestFailureKind = "context_limit" | "sensitive_input";

export interface StagedModelRequestErrorInput {
  cause: unknown;
  failureKind: StagedModelRequestFailureKind;
  stage: StagedCardStage;
  providerConfigId: string;
  providerDisplayName: string;
  modelId: string;
  candidateId?: string;
  mergeMode?: StagedMergeMode;
  batchId?: string;
}

/**
 * Preserves staged request scope when a provider failure needs stage-specific
 * recovery instead of being handled as a generic batch failure.
 */
export class StagedModelRequestError extends Error {
  readonly failureKind: StagedModelRequestFailureKind;
  readonly stage: StagedCardStage;
  readonly providerConfigId: string;
  readonly providerDisplayName: string;
  readonly modelId: string;
  readonly candidateId?: string;
  readonly mergeMode?: StagedMergeMode;
  readonly batchId?: string;

  constructor(input: StagedModelRequestErrorInput) {
    super(
      input.failureKind === "context_limit"
        ? `staged ${input.stage} 模型请求上下文超限`
        : `staged ${input.stage} 模型请求触发输入敏感策略`,
      { cause: input.cause }
    );
    this.name = "StagedModelRequestError";
    this.failureKind = input.failureKind;
    this.stage = input.stage;
    this.providerConfigId = input.providerConfigId;
    this.providerDisplayName = input.providerDisplayName;
    this.modelId = input.modelId;
    this.candidateId = input.candidateId;
    this.mergeMode = input.mergeMode;
    this.batchId = input.batchId;
  }
}
