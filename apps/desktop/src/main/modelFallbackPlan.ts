import type { ProviderViewDto } from "../shared/ipcTypes";

export interface ModelFallbackCandidate {
  providerConfigId: string;
  providerDisplayName: string;
  modelId: string;
  modelDisplayName: string;
}

export interface ModelFallbackPreference {
  providerConfigId: string;
  modelId: string;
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

function candidateKey(candidate: ModelFallbackCandidate): string {
  return `${candidate.providerConfigId}/${candidate.modelId}`;
}

export function createModelFallbackPlan(
  providers: readonly FallbackProvider[],
  initialProviderConfigId: string,
  initialModelId?: string,
  fallbackPreferences?: readonly ModelFallbackPreference[]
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
  const initialCandidateKey = initialCandidate
    ? candidateKey(initialCandidate.candidate)
    : undefined;
  const candidatesByKey = new Map(
    candidates.map((candidate) => [candidateKey(candidate.candidate), candidate])
  );
  const preferredCandidateKeys = new Set<string>();
  const preferredCandidates = (fallbackPreferences ?? []).flatMap((preference) => {
    const key = `${preference.providerConfigId}/${preference.modelId}`;
    if (key === initialCandidateKey || preferredCandidateKeys.has(key)) return [];
    const candidate = candidatesByKey.get(key);
    if (!candidate) return [];
    preferredCandidateKeys.add(key);
    return [candidate];
  });
  const remainingCandidates = rotatedCandidates
    .slice(1)
    .filter(({ candidate }) => !preferredCandidateKeys.has(candidateKey(candidate)))
    .sort((left, right) => right.fallbackPriority - left.fallbackPriority);
  const retryCandidates = fallbackPreferences === undefined
    ? remainingCandidates
    : preferredCandidates;
  const orderedCandidates = initialCandidate
    ? [initialCandidate, ...retryCandidates]
    : retryCandidates;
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
