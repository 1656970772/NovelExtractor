import type { ProviderViewDto } from "../shared/ipcTypes";

export interface ModelFallbackCandidate {
  providerConfigId: string;
  providerDisplayName: string;
  modelId: string;
  modelDisplayName: string;
}

export interface ModelFallbackPlan {
  current(): ModelFallbackCandidate | undefined;
  advance(): ModelFallbackCandidate | undefined;
  candidateCount(): number;
  reset(): void;
}

type FallbackModel = ProviderViewDto["models"][number] & {
  fallbackPriority?: number;
};

type FallbackProvider = Pick<
  ProviderViewDto,
  "id" | "displayName" | "enabled" | "hasApiKey"
> & {
  models: readonly FallbackModel[];
};

interface PrioritizedModelFallbackCandidate {
  candidate: ModelFallbackCandidate;
  fallbackPriority: number;
}

function toCandidates(provider: FallbackProvider): PrioritizedModelFallbackCandidate[] {
  if (!provider.enabled || !provider.hasApiKey) {
    return [];
  }

  const enabledModels = provider.models.filter((model) => model.enabled);
  const defaultModel = enabledModels.find((model) => model.isDefault);
  const orderedModels = defaultModel
    ? [defaultModel, ...enabledModels.filter((model) => model !== defaultModel)]
    : enabledModels;

  return orderedModels.map((model) => ({
    candidate: {
      providerConfigId: provider.id,
      providerDisplayName: provider.displayName,
      modelId: model.id,
      modelDisplayName: model.displayName
    },
    fallbackPriority: model.fallbackPriority ?? 0
  }));
}

function rotateFrom<T>(values: readonly T[], startIndex: number): T[] {
  return [...values.slice(startIndex), ...values.slice(0, startIndex)];
}

export function createModelFallbackPlan(
  providers: readonly FallbackProvider[],
  initialProviderConfigId: string,
  initialModelId?: string
): ModelFallbackPlan {
  const candidates = providers.flatMap(toCandidates);
  const exactInitialIndex = candidates.findIndex(
    ({ candidate }) =>
      candidate.providerConfigId === initialProviderConfigId &&
      (initialModelId === undefined || candidate.modelId === initialModelId)
  );
  const initialProviderIndex = candidates.findIndex(
    ({ candidate }) => candidate.providerConfigId === initialProviderConfigId
  );
  const initialIndex = Math.max(
    0,
    exactInitialIndex >= 0 ? exactInitialIndex : initialProviderIndex
  );
  const rotatedCandidates = rotateFrom(candidates, initialIndex);
  const initialCandidate = rotatedCandidates[0];
  const remainingCandidates = rotatedCandidates
    .slice(1)
    .sort((left, right) => right.fallbackPriority - left.fallbackPriority);
  const orderedCandidates = initialCandidate
    ? [initialCandidate, ...remainingCandidates]
    : remainingCandidates;
  let index = 0;

  return {
    candidateCount: () => orderedCandidates.length,
    current: () => orderedCandidates[index]?.candidate,
    advance: () => {
      if (orderedCandidates.length === 0) {
        return undefined;
      }

      index = (index + 1) % orderedCandidates.length;
      return orderedCandidates[index]?.candidate;
    },
    reset: () => {
      index = 0;
    }
  };
}
