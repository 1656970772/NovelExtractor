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
}

type FallbackProvider = Pick<
  ProviderViewDto,
  "id" | "displayName" | "enabled" | "hasApiKey" | "models"
>;

function toCandidates(provider: FallbackProvider): ModelFallbackCandidate[] {
  if (!provider.enabled || !provider.hasApiKey) {
    return [];
  }

  const enabledModels = provider.models.filter((model) => model.enabled);
  const defaultModel = enabledModels.find((model) => model.isDefault);
  const orderedModels = defaultModel
    ? [defaultModel, ...enabledModels.filter((model) => model !== defaultModel)]
    : enabledModels;

  return orderedModels.map((model) => ({
    providerConfigId: provider.id,
    providerDisplayName: provider.displayName,
    modelId: model.id,
    modelDisplayName: model.displayName
  }));
}

export function createModelFallbackPlan(
  providers: readonly FallbackProvider[],
  initialProviderConfigId: string,
  initialModelId?: string
): ModelFallbackPlan {
  const candidates = providers.flatMap(toCandidates);
  const exactInitialIndex = candidates.findIndex(
    (candidate) =>
      candidate.providerConfigId === initialProviderConfigId &&
      (initialModelId === undefined || candidate.modelId === initialModelId)
  );
  const initialProviderIndex = candidates.findIndex(
    (candidate) => candidate.providerConfigId === initialProviderConfigId
  );
  let index = Math.max(0, exactInitialIndex >= 0 ? exactInitialIndex : initialProviderIndex);

  return {
    candidateCount: () => candidates.length,
    current: () => candidates[index],
    advance: () => {
      if (candidates.length === 0) {
        return undefined;
      }

      index = (index + 1) % candidates.length;
      return candidates[index];
    }
  };
}
