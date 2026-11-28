import type {
  ProviderKind as ConfigProviderKind,
  ProviderPresetId as ConfigProviderPresetId,
  TaskAction as ConfigTaskAction
} from "@novel-extractor/config";
import type { JobStatus as DomainJobStatus } from "@novel-extractor/domain";
import type {
  CharacterGraphDto,
  GetCharacterGraphDto,
  GetGraphSourceDto,
  GraphSourcePreviewDto
} from "./graphTypes";

export type ProviderKind = ConfigProviderKind;
export type ProviderPresetId = ConfigProviderPresetId;
export type JobStatus = DomainJobStatus;

export const DESKTOP_IPC_CHANNELS = [
  "project:create",
  "project:list",
  "settings:get",
  "settings:save",
  "settings:chooseProjectDirectory",
  "providers:save",
  "providers:list",
  "providers:fetchModels",
  "books:uploadTxt",
  "books:listReports",
  "books:delete",
  "books:deleteReports",
  "projectRuntime:get",
  "templates:list",
  "templates:save",
  "templates:delete",
  "templateSelection:get",
  "templateSelection:save",
  "jobs:create",
  "jobs:start",
  "jobs:pause",
  "jobs:resume",
  "jobs:restart",
  "jobs:updateRetryPolicy",
  "jobs:delete",
  "jobs:readLog",
  "jobs:openLog",
  "jobs:openOutputDirectory",
  "logs:clearCompletedDetailed",
  "window:minimize",
  "window:toggleMaximize",
  "window:close",
  "reports:preview",
  "graph:get",
  "graph:source"
] as const;

export type DesktopIpcChannel = (typeof DESKTOP_IPC_CHANNELS)[number];

export const DESKTOP_IPC_EVENT_CHANNELS = ["jobs:updated"] as const;

export type DesktopIpcEventChannel = (typeof DESKTOP_IPC_EVENT_CHANNELS)[number];

export interface ProjectDto {
  id: string;
  displayName: string;
  slug: string;
  createdAt: string;
}

export interface DesktopSettingsDto {
  defaultProjectStorageDirectory: string;
  effectiveProjectStorageDirectory: string;
  projectStorageDirectory?: string;
  detailedRuntimeLogsEnabled: boolean;
  maxConcurrentJobs: number;
  retryModels: RetryModelRefDto[];
  retryModelsConfigured: boolean;
  stagedBatching: StagedBatchingSettingsDto;
}

export interface SaveDesktopSettingsDto {
  projectStorageDirectory?: string;
  detailedRuntimeLogsEnabled?: boolean;
  maxConcurrentJobs?: number;
  retryModels?: RetryModelRefDto[];
  stagedBatching?: StagedBatchingSettingsDto;
}

export interface StagedBatchingSettingsDto {
  candidateScreeningBatchSize: number;
  mergeBatchSize: number;
}

export interface RetryModelRefDto {
  providerConfigId: string;
  modelId: string;
}

export interface SaveProviderDto {
  providerId?: string;
  presetId: ProviderPresetId;
  displayName: string;
  kind: ProviderKind;
  baseUrl?: string;
  apiKey?: string;
  modelName: string;
  defaultModel: boolean;
  enabled: boolean;
  models?: ProviderModelDto[];
}

export interface ProviderModelDto {
  id: string;
  displayName: string;
  enabled: boolean;
  isDefault: boolean;
  contextWindow?: number;
}

export interface FetchProviderModelsDto {
  providerId?: string;
  presetId: ProviderPresetId;
  baseUrl: string;
  apiKey?: string;
  modelsUrl?: string;
  isFullUrl?: boolean;
  userAgent?: string;
}

export interface FetchedProviderModelDto {
  id: string;
  ownedBy?: string;
}

export interface ProviderViewDto {
  id: string;
  presetId: ProviderPresetId;
  displayName: string;
  kind: ProviderKind;
  baseUrl?: string;
  models: ProviderModelDto[];
  hasApiKey: boolean;
  enabled: boolean;
}

export interface UploadTxtDto {
  projectId: string;
  filePath: string;
  displayName?: string;
}

export interface BookUploadResultDto {
  bookId: string;
  displayName: string;
  sourceAssetId: string;
  sourceTextPath: string;
  fileName: string;
  byteSize: number;
  encoding: "utf-8" | "utf-8-bom" | "gbk" | "cp936";
  chapterCount: number;
}

export interface ReportDto {
  id: string;
  bookId: string;
  fileName: string;
  displayName: string;
  reportKind?: "raw-window" | "template-output";
  byteSize: number;
  createdAt: string;
  updatedAt: string;
}

export interface SafeMarkdownPreviewDto {
  reportId: string;
  html: string;
  headings: Array<{ id: string; depth: number; text: string }>;
  generatedAt: string;
}

export type TemplateScope = "global" | "project";

export interface TemplateDto {
  id: string;
  scope: TemplateScope;
  projectId?: string;
  name: string;
  fileName: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface ListTemplatesDto {
  projectId: string;
}

export interface SaveTemplateDto {
  templateId?: string;
  projectId: string;
  scope: TemplateScope;
  name: string;
  fileName: string;
  body: string;
}

export interface DeleteTemplateDto {
  templateId: string;
}

export interface TemplateSelectionDto {
  projectId: string;
  templateIds: string[];
}

export interface TemplateListDto {
  templates: TemplateDto[];
}

export type JobModelSelectionMode = "explicit" | "auto";

export interface CreateJobDto {
  bookId: string;
  templateIds: string[];
  providerConfigId: string;
  modelId: string;
  modelSelectionMode?: JobModelSelectionMode;
  singleRunChapterCount: number;
  extractionChapterCount: number;
  overlapChapterCount: number;
  templateBatchSize: number;
  skipAlreadyExtracted: boolean;
  autoRetryOnFailure?: boolean;
}

export interface JobProgressDto {
  completedWindowCount: number;
  totalWindowCount: number;
  percent: number;
}

export interface JobTimingDto {
  startedAt?: string;
  completedAt?: string;
  elapsedMs?: number;
  elapsedUpdatedAt?: string;
  elapsedTimerState?: "running" | "waiting_token_plan";
  estimatedTotalMs?: number;
  estimatedRemainingMs?: number;
  estimateState: "unknown" | "calculating" | "available" | "frozen";
}

export interface JobOutputDto {
  outputDirectoryLabel?: string;
  canOpenOutputDirectory: boolean;
}

export interface JobTokenUsageDto {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
}

export interface InputSummaryDto {
  bookDisplayName: string;
  templateNames: string[];
  modelId: string;
  modelSelectionMode?: JobModelSelectionMode;
}

export interface JobDto {
  id: string;
  bookId: string;
  status: JobStatus;
  isQueued?: boolean;
  modelSelectionMode?: JobModelSelectionMode;
  autoRetryOnFailure?: boolean;
  progressText: string;
  progress?: JobProgressDto;
  timing?: JobTimingDto;
  output?: JobOutputDto;
  inputSummary?: InputSummaryDto;
  usage?: JobTokenUsageDto;
  tokenText?: string;
  failureReason?: string;
  logFilePath?: string;
  allowedActions: ConfigTaskAction[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRuntimeDto {
  books: BookUploadResultDto[];
  jobs: JobDto[];
  extractedTemplateCountByBookId?: Record<string, number>;
}

export interface JobLogDto {
  jobId: string;
  logFilePath?: string;
  content: string;
}

export interface OpenJobLogDto {
  jobId: string;
}

export interface OpenJobOutputDirectoryDto {
  jobId: string;
}

export interface ClearCompletedDetailedLogsDto {
  projectId: string;
  confirm: true;
}

export interface ClearCompletedDetailedLogsResultDto {
  completedJobCount: number;
  clearedFileCount: number;
  freedBytes: number;
}

export interface DeleteJobDto {
  jobId: string;
  confirm: true;
}

export interface DeleteBookReportsDto {
  bookId: string;
  confirm: true;
}

export interface DeleteBookDto {
  bookId: string;
  confirm: true;
}

export interface DeleteBookResultDto {
  deletedJobCount: number;
  deletedReportCount: number;
}

export interface DeleteBookReportsResultDto {
  deletedReportCount: number;
  deletedFileCount: number;
}

export interface UpdateJobRetryPolicyDto {
  jobId: string;
  autoRetryOnFailure: boolean;
}

export interface DesktopIpcRequestMap {
  "project:create": { displayName: string };
  "project:list": undefined;
  "settings:get": undefined;
  "settings:save": SaveDesktopSettingsDto;
  "settings:chooseProjectDirectory": undefined;
  "providers:save": SaveProviderDto;
  "providers:list": undefined;
  "providers:fetchModels": FetchProviderModelsDto;
  "books:uploadTxt": UploadTxtDto;
  "books:listReports": { bookId: string };
  "books:delete": DeleteBookDto;
  "books:deleteReports": DeleteBookReportsDto;
  "projectRuntime:get": { projectId: string };
  "templates:list": ListTemplatesDto;
  "templates:save": SaveTemplateDto;
  "templates:delete": DeleteTemplateDto;
  "templateSelection:get": { projectId: string };
  "templateSelection:save": TemplateSelectionDto;
  "jobs:create": CreateJobDto;
  "jobs:start": { jobId: string };
  "jobs:pause": { jobId: string };
  "jobs:resume": { jobId: string };
  "jobs:restart": { jobId: string };
  "jobs:updateRetryPolicy": UpdateJobRetryPolicyDto;
  "jobs:delete": DeleteJobDto;
  "jobs:readLog": { jobId: string };
  "jobs:openLog": OpenJobLogDto;
  "jobs:openOutputDirectory": OpenJobOutputDirectoryDto;
  "logs:clearCompletedDetailed": ClearCompletedDetailedLogsDto;
  "window:minimize": undefined;
  "window:toggleMaximize": undefined;
  "window:close": undefined;
  "reports:preview": { reportId: string };
  "graph:get": GetCharacterGraphDto;
  "graph:source": GetGraphSourceDto;
}

export interface DesktopIpcResponseMap {
  "project:create": ProjectDto;
  "project:list": ProjectDto[];
  "settings:get": DesktopSettingsDto;
  "settings:save": DesktopSettingsDto;
  "settings:chooseProjectDirectory": string | undefined;
  "providers:save": void;
  "providers:list": ProviderViewDto[];
  "providers:fetchModels": FetchedProviderModelDto[];
  "books:uploadTxt": BookUploadResultDto;
  "books:listReports": ReportDto[];
  "books:delete": DeleteBookResultDto;
  "books:deleteReports": DeleteBookReportsResultDto;
  "projectRuntime:get": ProjectRuntimeDto;
  "templates:list": TemplateListDto;
  "templates:save": TemplateDto;
  "templates:delete": void;
  "templateSelection:get": TemplateSelectionDto;
  "templateSelection:save": TemplateSelectionDto;
  "jobs:create": JobDto;
  "jobs:start": JobDto | void;
  "jobs:pause": JobDto | void;
  "jobs:resume": JobDto | void;
  "jobs:restart": JobDto | void;
  "jobs:updateRetryPolicy": JobDto;
  "jobs:delete": void;
  "jobs:readLog": JobLogDto;
  "jobs:openLog": void;
  "jobs:openOutputDirectory": void;
  "logs:clearCompletedDetailed": ClearCompletedDetailedLogsResultDto;
  "window:minimize": void;
  "window:toggleMaximize": void;
  "window:close": void;
  "reports:preview": SafeMarkdownPreviewDto;
  "graph:get": CharacterGraphDto;
  "graph:source": GraphSourcePreviewDto;
}

export interface DesktopIpcEventMap {
  "jobs:updated": JobDto;
}

export type DesktopIpcRequest<TChannel extends DesktopIpcChannel> =
  DesktopIpcRequestMap[TChannel];

export type DesktopIpcResponse<TChannel extends DesktopIpcChannel> =
  DesktopIpcResponseMap[TChannel];

export type DesktopIpcEvent<TChannel extends DesktopIpcEventChannel> =
  DesktopIpcEventMap[TChannel];
