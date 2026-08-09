import {
  getDefaultConfig,
  type StagedSensitiveInputDisposition,
  type StagedSensitiveInputPolicy,
  type StagedSensitiveInputScope
} from "@novel-extractor/config";
import type { StagedContextManifest } from "./stagedCardPrompts";

export type {
  StagedSensitiveInputDisposition,
  StagedSensitiveInputPolicy,
  StagedSensitiveInputScope
} from "@novel-extractor/config";

export const DEFAULT_STAGED_SENSITIVE_INPUT_POLICY: StagedSensitiveInputPolicy =
  getDefaultConfig().stagedCardFlowDefaults.sensitiveInputPolicy;

export interface StagedSensitiveInputDiagnosticContext {
  stage: StagedContextManifest["stage"];
  windowId?: string;
  templateId?: string;
  candidateId?: string;
  mergeMode?: StagedContextManifest["mergeMode"];
  batchId?: string;
  containsRawNovelText: boolean;
  scope: StagedSensitiveInputScope;
  disposition: StagedSensitiveInputDisposition;
  attempt: number;
  maxAttempts: number;
}

export type StagedSensitiveFailureResolution =
  | { kind: "not_sensitive" }
  | {
      kind: "sensitive";
      action: StagedSensitiveInputDisposition;
      context: StagedSensitiveInputDiagnosticContext;
    };

export type StagedSensitiveInputErrorCode =
  | "STAGED_SENSITIVE_WINDOW_RECOVERY_REQUIRED"
  | "STAGED_SENSITIVE_CANDIDATE_SKIPPED"
  | "STAGED_SENSITIVE_INPUT_BLOCKED"
  | "STAGED_SENSITIVE_RECOVERY_EXHAUSTED";

export class StagedSensitiveInputError extends Error {
  readonly retryable = false;

  constructor(
    readonly code: StagedSensitiveInputErrorCode,
    message: string,
    readonly context: StagedSensitiveInputDiagnosticContext,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "StagedSensitiveInputError";
  }
}

export class StagedSensitiveWindowRecoveryRequiredError extends StagedSensitiveInputError {
  constructor(context: StagedSensitiveInputDiagnosticContext, options?: ErrorOptions) {
    super(
      "STAGED_SENSITIVE_WINDOW_RECOVERY_REQUIRED",
      `staged-card ${context.stage} request contains raw novel text and requires window recovery`,
      context,
      options
    );
    this.name = "StagedSensitiveWindowRecoveryRequiredError";
  }
}

export class StagedSensitiveCandidateSkipError extends StagedSensitiveInputError {
  constructor(context: StagedSensitiveInputDiagnosticContext, options?: ErrorOptions) {
    super(
      "STAGED_SENSITIVE_CANDIDATE_SKIPPED",
      `staged-card ${context.stage} request for candidate ${context.candidateId ?? "unknown"} was skipped after a sensitive-input rejection`,
      context,
      options
    );
    this.name = "StagedSensitiveCandidateSkipError";
  }
}

export class StagedSensitiveInputBlockedError extends StagedSensitiveInputError {
  constructor(
    code: Extract<
      StagedSensitiveInputErrorCode,
      "STAGED_SENSITIVE_INPUT_BLOCKED" | "STAGED_SENSITIVE_RECOVERY_EXHAUSTED"
    >,
    context: StagedSensitiveInputDiagnosticContext,
    options?: ErrorOptions
  ) {
    const suffix = code === "STAGED_SENSITIVE_RECOVERY_EXHAUSTED"
      ? `exceeded its configured ${context.maxAttempts} sensitive-input handling attempt(s)`
      : "cannot be safely attributed to raw novel text or a single candidate";
    super(code, `staged-card ${context.stage} request ${suffix}`, context, options);
    this.name = "StagedSensitiveInputBlockedError";
  }
}

function assertPolicy(policy: StagedSensitiveInputPolicy): void {
  for (const [scope, rule] of Object.entries(policy.scopes)) {
    if (!Number.isSafeInteger(rule.maxAttempts) || rule.maxAttempts < 1) {
      throw new Error(`staged sensitive-input policy ${scope}.maxAttempts must be a positive integer`);
    }
  }
}

export function resolveStagedSensitiveInputScope(
  manifest: Pick<StagedContextManifest, "containsRawNovelText" | "candidateId">
): StagedSensitiveInputScope {
  if (manifest.containsRawNovelText) {
    return "raw_window";
  }
  if (manifest.candidateId !== undefined && manifest.candidateId.trim() !== "") {
    return "candidate_artifact";
  }
  return "unscoped_artifact";
}

export function resolveStagedSensitiveFailure(input: {
  error: unknown;
  manifest: StagedContextManifest;
  isSensitiveFailure(error: unknown): boolean;
  attempt?: number;
  policy?: StagedSensitiveInputPolicy;
}): StagedSensitiveFailureResolution {
  if (!input.isSensitiveFailure(input.error)) {
    return { kind: "not_sensitive" };
  }

  const policy = input.policy ?? DEFAULT_STAGED_SENSITIVE_INPUT_POLICY;
  assertPolicy(policy);
  const scope = resolveStagedSensitiveInputScope(input.manifest);
  const rule = policy.scopes[scope];
  const attempt = input.attempt ?? 1;
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error("staged sensitive-input recovery attempt must be a positive integer");
  }

  let disposition = rule.disposition;
  if (attempt > rule.maxAttempts) {
    disposition = "block";
  } else if (scope !== "raw_window" && disposition === "recover_window") {
    // Chapter probing is only safe when the rejected request actually carried
    // the raw window.  A bad configuration must fail closed rather than probe
    // unrelated source chapters for an index/match/merge rejection.
    disposition = "block";
  } else if (scope !== "candidate_artifact" && disposition === "skip_candidate") {
    disposition = "block";
  }

  return {
    kind: "sensitive",
    action: disposition,
    context: {
      stage: input.manifest.stage,
      ...(input.manifest.windowId === undefined ? {} : { windowId: input.manifest.windowId }),
      ...(input.manifest.templateId === undefined ? {} : { templateId: input.manifest.templateId }),
      ...(input.manifest.candidateId === undefined ? {} : { candidateId: input.manifest.candidateId }),
      ...(input.manifest.mergeMode === undefined ? {} : { mergeMode: input.manifest.mergeMode }),
      ...(input.manifest.batchId === undefined ? {} : { batchId: input.manifest.batchId }),
      containsRawNovelText: input.manifest.containsRawNovelText,
      scope,
      disposition,
      attempt,
      maxAttempts: rule.maxAttempts
    }
  };
}

export function createStagedSensitiveInputError(
  resolution: Extract<StagedSensitiveFailureResolution, { kind: "sensitive" }>,
  cause?: unknown
): StagedSensitiveInputError {
  const options = cause === undefined ? undefined : { cause };
  if (resolution.action === "recover_window") {
    return new StagedSensitiveWindowRecoveryRequiredError(resolution.context, options);
  }
  if (resolution.action === "skip_candidate") {
    return new StagedSensitiveCandidateSkipError(resolution.context, options);
  }
  const code = resolution.context.attempt > resolution.context.maxAttempts
    ? "STAGED_SENSITIVE_RECOVERY_EXHAUSTED"
    : "STAGED_SENSITIVE_INPUT_BLOCKED";
  return new StagedSensitiveInputBlockedError(code, resolution.context, options);
}

export async function applyStagedSensitiveWindowRecovery<Recovery>(input: {
  resolution: StagedSensitiveFailureResolution;
  recoverWindow(): Promise<Recovery>;
}): Promise<{ kind: "not_sensitive" } | { kind: "recovered_window"; recovery: Recovery }> {
  if (input.resolution.kind === "not_sensitive") {
    return input.resolution;
  }
  if (input.resolution.action !== "recover_window") {
    throw createStagedSensitiveInputError(input.resolution);
  }
  return {
    kind: "recovered_window",
    recovery: await input.recoverWindow()
  };
}

export function isStagedSensitiveInputError(error: unknown): error is StagedSensitiveInputError {
  return error instanceof StagedSensitiveInputError;
}
