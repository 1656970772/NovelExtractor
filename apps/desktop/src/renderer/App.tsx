import { useEffect, useMemo, useState } from "react";
import type { TaskAction } from "@novel-extractor/config";
import type { GetCharacterGraphDto, GetGraphSourceDto } from "../shared/graphTypes";
import type {
  ClearCompletedDetailedLogsResultDto,
  CreateJobDto,
  DesktopSettingsDto,
  FetchedProviderModelDto,
  FetchProviderModelsDto,
  JobDto,
  ProjectDto,
  ProviderViewDto,
  ReportDto,
  SafeMarkdownPreviewDto,
  SaveDesktopSettingsDto,
  SaveProviderDto,
  SaveTemplateDto,
  TemplateDto
} from "../shared/ipcTypes";
import { AssetsPage } from "./features/assets/AssetsPage";
import type { ResourceState } from "./features/assets/AssetsPage";
import { ExtractionPage } from "./features/extraction/ExtractionPage";
import type { CreateJobState } from "./features/extraction/ExtractionParameters";
import type { UploadState } from "./features/extraction/UploadNovelPanel";
import {
  getNextTaskStatusForAction,
  mapJobDtoToExtractionJob,
  mapUploadResultToBook,
  type ExtractionBook,
  type ExtractionJob
} from "./features/extraction/extractionViewModel";
import { GraphPage } from "./features/graph/GraphPage";
import { WorkbenchNav, type WorkbenchPage } from "./features/navigation/WorkbenchNav";
import { WorkbenchStatusBar } from "./features/navigation/WorkbenchStatusBar";
import { WindowTitleBar } from "./features/navigation/WindowTitleBar";
import { ProviderConfigModal } from "./features/providers/ProviderConfigModal";
import {
  StorageSettingsModal,
  type SettingsLoadState,
  type SettingsSaveState
} from "./features/settings/StorageSettingsModal";
import {
  getExtractionProviderOptionsFromProviders,
  type ProviderSaveState
} from "./features/providers/providerViewModel";
import { ProjectGate, type ProjectSummary } from "./features/project/ProjectGate";
import { TemplateManagementModal } from "./features/templates/TemplateManagementModal";
import type { TemplateSaveState } from "./features/templates/TemplateManagementModal";
import { getDefaultTemplateViews } from "./features/templates/templateViewModel";

export interface AppState {
  project: ProjectSummary | null;
}

export interface AppProps {
  initialState?: AppState;
}

const DEFAULT_STATE: AppState = {
  project: null
};

function createLocalProject(displayName: string): ProjectSummary {
  return {
    id: `local-${displayName.trim().toLowerCase().replace(/\s+/g, "-") || "project"}`,
    displayName
  };
}

function mapProjectDtoToSummary(project: ProjectDto): ProjectSummary {
  return {
    id: project.id,
    displayName: project.displayName
  };
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

async function loadCharacterGraph(input: GetCharacterGraphDto) {
  const api = window.novelExtractor;
  if (!api?.getCharacterGraph) throw new Error("图谱读取入口尚未就绪，请重新启动最新版本。");
  return api.getCharacterGraph(input);
}

async function loadGraphSource(input: GetGraphSourceDto) {
  const api = window.novelExtractor;
  if (!api?.getGraphSource) throw new Error("来源读取入口尚未就绪，请重新启动最新版本。");
  return api.getGraphSource(input);
}

export function App({ initialState = DEFAULT_STATE }: AppProps) {
  const [project, setProject] = useState<ProjectSummary | null>(initialState.project);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectState, setProjectState] = useState<ResourceState>("ready");
  const [projectError, setProjectError] = useState<string | undefined>();
  const [activePage, setActivePage] = useState<WorkbenchPage>("assets");
  const [isProviderModalOpen, setProviderModalOpen] = useState(false);
  const [providers, setProviders] = useState<ProviderViewDto[]>([]);
  const [providerState, setProviderState] = useState<ResourceState>("ready");
  const [providerError, setProviderError] = useState<string | undefined>();
  const [saveState, setSaveState] = useState<ProviderSaveState>("idle");
  const [saveError, setSaveError] = useState<string | undefined>();
  const [isSettingsModalOpen, setSettingsModalOpen] = useState(false);
  const [desktopSettings, setDesktopSettings] = useState<DesktopSettingsDto | undefined>();
  const [settingsLoadState, setSettingsLoadState] = useState<SettingsLoadState>("idle");
  const [settingsSaveState, setSettingsSaveState] = useState<SettingsSaveState>("idle");
  const [settingsError, setSettingsError] = useState<string | undefined>();
  const [books, setBooks] = useState<ExtractionBook[]>([]);
  const [assetReports, setAssetReports] = useState<ReportDto[]>([]);
  const [selectedAssetBookId, setSelectedAssetBookId] = useState<string | null>(null);
  const [reportState, setReportState] = useState<ResourceState>("ready");
  const [reportError, setReportError] = useState<string | undefined>();
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [reportPreview, setReportPreview] = useState<SafeMarkdownPreviewDto | null>(null);
  const [previewState, setPreviewState] = useState<ResourceState>("ready");
  const [previewError, setPreviewError] = useState<string | undefined>();
  const [jobs, setJobs] = useState<ExtractionJob[]>([]);
  const [extractionError, setExtractionError] = useState<string | undefined>();
  const [uploadState, setUploadState] = useState<UploadState>("idle");
  const [uploadError, setUploadError] = useState<string | undefined>();
  const [createState, setCreateState] = useState<CreateJobState>("idle");
  const [createError, setCreateError] = useState<string | undefined>();
  const [templates, setTemplates] = useState<TemplateDto[]>(() => getDefaultTemplateViews());
  const [selectedTemplateIds, setSelectedTemplateIds] = useState<string[]>(() =>
    getDefaultTemplateViews().map((template) => template.id)
  );
  const [isTemplateModalOpen, setTemplateModalOpen] = useState(false);
  const [templateSaveState, setTemplateSaveState] = useState<TemplateSaveState>("idle");
  const [templateSaveError, setTemplateSaveError] = useState<string | undefined>();

  const extractionProviderOptions = useMemo(
    () => getExtractionProviderOptionsFromProviders(providers),
    [providers]
  );

  async function refreshProjects(): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.listProjects) {
      setProjectState("ready");
      return;
    }

    setProjectState("loading");
    setProjectError(undefined);

    try {
      const nextProjects = await api.listProjects();
      setProjects(nextProjects.map(mapProjectDtoToSummary));
      setProjectState("ready");
    } catch (error) {
      setProjectError(getErrorMessage(error, "读取项目失败"));
      setProjectState("error");
    }
  }

  async function refreshProviders(): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.listProviders) {
      setProviderState("ready");
      return;
    }

    setProviderState("loading");
    setProviderError(undefined);

    try {
      const nextProviders = await api.listProviders();
      setProviders(nextProviders);
      setProviderState("ready");
    } catch (error) {
      setProviderError(error instanceof Error ? error.message : "读取大模型配置失败");
      setProviderState("error");
    }
  }

  async function refreshSettings(): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.getSettings) {
      setSettingsLoadState("idle");
      return;
    }

    setSettingsLoadState("loading");
    setSettingsError(undefined);

    try {
      setDesktopSettings(await api.getSettings());
      setSettingsLoadState("idle");
    } catch (error) {
      setSettingsError(getErrorMessage(error, "读取设置失败"));
      setSettingsLoadState("error");
    }
  }

  function openSettings(): void {
    setSettingsModalOpen(true);
    void refreshSettings();
  }

  function minimizeWindow(): void {
    void window.novelExtractor?.minimizeWindow?.();
  }

  function toggleMaximizeWindow(): void {
    void window.novelExtractor?.toggleMaximizeWindow?.();
  }

  function closeWindow(): void {
    void window.novelExtractor?.closeWindow?.();
  }

  async function chooseProjectDirectory(): Promise<string | undefined> {
    const api = window.novelExtractor;
    if (!api?.chooseProjectDirectory) {
      setSettingsError("选择路径失败");
      return undefined;
    }

    setSettingsError(undefined);

    try {
      return await api.chooseProjectDirectory();
    } catch (error) {
      setSettingsError(getErrorMessage(error, "选择路径失败"));
      return undefined;
    }
  }

  async function saveDesktopSettings(input: SaveDesktopSettingsDto): Promise<DesktopSettingsDto | void> {
    const api = window.novelExtractor;
    if (!api?.saveSettings) {
      throw new Error("保存设置失败");
    }

    setSettingsSaveState("saving");
    setSettingsError(undefined);

    try {
      const savedSettings = await api.saveSettings(input);
      setDesktopSettings(savedSettings);
      await refreshProjects();
      setSettingsSaveState("idle");
      return savedSettings;
    } catch (error) {
      setSettingsError(getErrorMessage(error, "保存设置失败"));
      setSettingsSaveState("error");
      throw error;
    }
  }

  async function refreshTemplates(projectId = project?.id): Promise<void> {
    const api = window.novelExtractor;
    if (!projectId || !api?.listTemplates || !api?.getTemplateSelection) {
      return;
    }

    try {
      const [templateList, selection] = await Promise.all([
        api.listTemplates({ projectId }),
        api.getTemplateSelection({ projectId })
      ]);
      const nextTemplates = templateList.templates;
      const availableTemplateIds = new Set(nextTemplates.map((template) => template.id));
      setTemplates(nextTemplates);
      setSelectedTemplateIds(
        selection.templateIds.filter((templateId) => availableTemplateIds.has(templateId))
      );
    } catch (error) {
      setExtractionError(getErrorMessage(error, "读取模板失败"));
    }
  }

  async function refreshProjectRuntime(projectId = project?.id): Promise<void> {
    const api = window.novelExtractor;
    if (!projectId || !api?.getProjectRuntime) {
      return;
    }

    try {
      const runtime = await api.getProjectRuntime({ projectId });
      setBooks(
        runtime.books.map((book) => ({
          ...mapUploadResultToBook(book),
          extractedTemplateCount: runtime.extractedTemplateCountByBookId?.[book.bookId] ?? 0
        }))
      );
      setJobs(
        runtime.jobs
          .map(mapJobDtoToExtractionJob)
          .filter((job): job is ExtractionJob => Boolean(job))
      );
    } catch (error) {
      setExtractionError(getErrorMessage(error, "读取项目运行状态失败"));
    }
  }

  useEffect(() => {
    if (!project) {
      return;
    }

    void refreshProviders();
    void refreshTemplates(project.id);
    void refreshProjectRuntime(project.id);
  }, [project]);

  useEffect(() => {
    if (project) {
      return;
    }

    void refreshProjects();
  }, []);

  useEffect(() => {
    const unsubscribe = window.novelExtractor?.onJobUpdated?.((jobDto) => {
      const updatedJob = mapJobDtoToExtractionJob(jobDto);

      if (!updatedJob) {
        return;
      }

      setJobs((currentJobs) =>
        currentJobs.some((job) => job.id === updatedJob.id)
          ? currentJobs.map((job) => (job.id === updatedJob.id ? updatedJob : job))
          : currentJobs
      );
      if (jobDto.status === "completed" && project?.id) {
        void refreshProjectRuntime(project.id);
      }
    });

    return () => {
      unsubscribe?.();
    };
  }, [project?.id]);

  async function createProject(displayName: string): Promise<ProjectSummary> {
    const api = window.novelExtractor;

    if (!api?.createProject) {
      const localProject = createLocalProject(displayName);
      setProjects((currentProjects) => [
        localProject,
        ...currentProjects.filter((currentProject) => currentProject.id !== localProject.id)
      ]);
      setProject(localProject);
      return localProject;
    }

    const createdProject = mapProjectDtoToSummary(
      await api.createProject({
        displayName
      })
    );
    setProjects((currentProjects) => [
      createdProject,
      ...currentProjects.filter((currentProject) => currentProject.id !== createdProject.id)
    ]);
    setProject(createdProject);
    return createdProject;
  }

  async function saveProvider(input: SaveProviderDto): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.saveProvider) {
      throw new Error("保存大模型配置失败");
    }

    setSaveState("saving");
    setSaveError(undefined);

    try {
      await api.saveProvider(input);
      await refreshProviders();
      setSaveState("idle");
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "保存大模型配置失败");
      setSaveState("error");
      throw error;
    }
  }

  async function fetchProviderModels(
    input: FetchProviderModelsDto
  ): Promise<FetchedProviderModelDto[]> {
    const api = window.novelExtractor;
    if (!api?.fetchProviderModels) {
      throw new Error("获取模型列表入口尚未就绪");
    }

    return api.fetchProviderModels(input);
  }

  async function saveTemplateSelection(templateIds: string[]): Promise<void> {
    const api = window.novelExtractor;
    if (!project || !api?.saveTemplateSelection) {
      setSelectedTemplateIds(templateIds);
      return;
    }

    setSelectedTemplateIds(templateIds);
    setExtractionError(undefined);

    try {
      const selection = await api.saveTemplateSelection({
        projectId: project.id,
        templateIds
      });
      setSelectedTemplateIds(selection.templateIds);
    } catch (error) {
      setExtractionError(getErrorMessage(error, "保存模板选择失败"));
    }
  }

  async function saveTemplate(input: SaveTemplateDto): Promise<TemplateDto> {
    const api = window.novelExtractor;
    if (!api?.saveTemplate) {
      throw new Error("保存模板失败");
    }

    setTemplateSaveState("saving");
    setTemplateSaveError(undefined);

    try {
      const savedTemplate = await api.saveTemplate(input);
      await refreshTemplates(input.projectId);
      setTemplateSaveState("idle");
      return savedTemplate;
    } catch (error) {
      setTemplateSaveError(getErrorMessage(error, "保存模板失败"));
      setTemplateSaveState("error");
      throw error;
    }
  }

  async function deleteTemplate(templateId: string): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.deleteTemplate || !project) {
      throw new Error("删除模板失败");
    }

    setTemplateSaveError(undefined);

    try {
      await api.deleteTemplate({ templateId });
      await refreshTemplates(project.id);
    } catch (error) {
      setTemplateSaveError(getErrorMessage(error, "删除模板失败"));
      setTemplateSaveState("error");
      throw error;
    }
  }

  async function uploadTxt(file: File): Promise<void> {
    const api = window.novelExtractor;
    if (!project || !api?.uploadTxt) {
      setUploadError("上传小说失败");
      setUploadState("error");
      return;
    }

    const filePath = (file as File & { path?: string }).path?.trim() || file.name;

    setUploadState("uploading");
    setUploadError(undefined);

    try {
      const result = await api.uploadTxt({
        projectId: project.id,
        filePath,
        displayName: file.name
      });
      const nextBook = {
        ...mapUploadResultToBook(result),
        extractedTemplateCount: 0
      };
      setBooks((currentBooks) => [
        nextBook,
        ...currentBooks.filter((book) => book.id !== nextBook.id)
      ]);
      setUploadState("idle");
    } catch (error) {
      setUploadError(getErrorMessage(error, "上传小说失败"));
      setUploadState("error");
    }
  }

  async function selectAssetBook(bookId: string): Promise<void> {
    const api = window.novelExtractor;
    setSelectedAssetBookId(bookId);
    setAssetReports([]);
    setSelectedReportId(null);
    setReportPreview(null);
    setPreviewState("ready");
    setPreviewError(undefined);

    if (!api?.listReports) {
      setAssetReports([]);
      setReportError("读取报告失败");
      setReportState("error");
      return;
    }

    setReportState("loading");
    setReportError(undefined);

    try {
      const nextReports = await api.listReports({ bookId });
      setAssetReports(nextReports);
      setReportState("ready");
    } catch (error) {
      setAssetReports([]);
      setReportError(getErrorMessage(error, "读取报告失败"));
      setReportState("error");
    }
  }

  async function selectReport(reportId: string): Promise<void> {
    const api = window.novelExtractor;
    setSelectedReportId(reportId);
    setReportPreview(null);

    if (!api?.previewReport) {
      setPreviewError("读取预览失败");
      setPreviewState("error");
      return;
    }

    setPreviewState("loading");
    setPreviewError(undefined);

    try {
      const preview = await api.previewReport({ reportId });
      setReportPreview(preview);
      setPreviewState("ready");
    } catch (error) {
      setPreviewError(getErrorMessage(error, "读取预览失败"));
      setPreviewState("error");
    }
  }

  async function createJob(input: CreateJobDto): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.createJob) {
      setCreateError("创建任务失败");
      setCreateState("error");
      return;
    }

    setCreateState("creating");
    setCreateError(undefined);

    try {
      const createdJob = mapJobDtoToExtractionJob(await api.createJob(input));
      if (createdJob) {
        setJobs((currentJobs) => [
          createdJob,
          ...currentJobs.filter((job) => job.id !== createdJob.id)
        ]);
      }
      setCreateState("idle");
    } catch (error) {
      setCreateError(getErrorMessage(error, "创建任务失败"));
      setCreateState("error");
    }
  }

  async function runJobAction(jobId: string, action: TaskAction): Promise<void> {
    const api = window.novelExtractor;
    if (!api) {
      setExtractionError("任务操作失败");
      return;
    }

    setExtractionError(undefined);

    let updatedJob: JobDto | void = undefined;
    const previousJob = jobs.find((job) => job.id === jobId);
    const nextStatus = getNextTaskStatusForAction(action);

    if (nextStatus) {
      setJobs((currentJobs) =>
        currentJobs.map((job) =>
          job.id === jobId ? { ...job, status: nextStatus, failureReason: undefined } : job
        )
      );
    }

    try {
      switch (action) {
        case "start":
          updatedJob = await api.startJob({ jobId });
          break;
        case "pause":
          updatedJob = await api.pauseJob({ jobId });
          break;
        case "resume":
          updatedJob = await api.resumeJob({ jobId });
          break;
        case "restart":
          updatedJob = await api.restartJob({ jobId });
          break;
        case "delete":
          await api.deleteJob({ jobId, confirm: true });
          break;
        default:
          return;
      }

      if (updatedJob) {
        const mappedJob = mapJobDtoToExtractionJob(updatedJob);
        if (mappedJob) {
          setJobs((currentJobs) =>
            currentJobs.map((job) => (job.id === jobId ? mappedJob : job))
          );
        }
        return;
      }

      if (!nextStatus) {
        setJobs((currentJobs) => currentJobs.filter((job) => job.id !== jobId));
        return;
      }

      setJobs((currentJobs) =>
        currentJobs.map((job) =>
          job.id === jobId ? { ...job, status: nextStatus } : job
        )
      );
    } catch (error) {
      if (previousJob && nextStatus) {
        setJobs((currentJobs) =>
          currentJobs.map((job) => (job.id === jobId ? previousJob : job))
        );
      }
      setExtractionError(getErrorMessage(error, "任务操作失败"));
      throw error;
    }
  }

  async function clearCompletedDetailedLogs(): Promise<ClearCompletedDetailedLogsResultDto> {
    const api = window.novelExtractor;
    if (!api?.clearCompletedDetailedLogs) {
      throw new Error("详细日志清理入口尚未就绪，请重新启动最新版本。");
    }
    if (!project?.id) {
      throw new Error("请先选择项目再清理详细日志。");
    }

    setSettingsError(undefined);
    try {
      return await api.clearCompletedDetailedLogs({ projectId: project.id, confirm: true });
    } catch (error) {
      setSettingsError(getErrorMessage(error, "清理详细日志失败"));
      throw error;
    }
  }

  async function createJobsAndStart(inputs: CreateJobDto[]): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.createJob || !api.startJob) {
      const message = "批量提取入口尚未就绪";
      setCreateError(message);
      setCreateState("error");
      throw new Error(message);
    }

    setCreateState("creating");
    setCreateError(undefined);

    for (const [index, input] of inputs.entries()) {
      const bookDisplayName = books.find((book) => book.id === input.bookId)?.displayName.trim();
      const bookLabel = bookDisplayName ? `“${bookDisplayName}”` : `第 ${index + 1} 本小说`;
      let createdJob: ExtractionJob;
      try {
        const mappedJob = mapJobDtoToExtractionJob(await api.createJob(input));
        if (!mappedJob) {
          throw new Error("创建任务返回了无法识别的状态");
        }
        createdJob = mappedJob;
        setJobs((currentJobs) => [
          createdJob,
          ...currentJobs.filter((job) => job.id !== createdJob.id)
        ]);
      } catch (error) {
        const message = `批量提取${bookLabel}创建任务失败：${getErrorMessage(error, "未知错误")}`;
        setCreateError(message);
        setCreateState("error");
        throw new Error(message, { cause: error });
      }

      try {
        const startedJobDto = await api.startJob({ jobId: createdJob.id });
        const startedJob = startedJobDto
          ? mapJobDtoToExtractionJob(startedJobDto)
          : null;
        if (startedJob) {
          setJobs((currentJobs) =>
            currentJobs.map((job) => (job.id === startedJob.id ? startedJob : job))
          );
        }
      } catch (error) {
        const message = `批量提取${bookLabel}启动任务失败：${getErrorMessage(error, "未知错误")}`;
        setCreateError(message);
        setCreateState("error");
        throw new Error(message, { cause: error });
      }
    }

    setCreateState("idle");
  }

  async function deleteAssetBookReports(bookId: string): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.deleteBookReports) {
      throw new Error("删除全部报告失败");
    }

    setReportState("loading");
    setReportError(undefined);
    setSelectedReportId(null);
    setReportPreview(null);
    setPreviewState("ready");
    setPreviewError(undefined);

    try {
      await api.deleteBookReports({ bookId, confirm: true });
      setAssetReports([]);
      setBooks((currentBooks) =>
        currentBooks.map((book) =>
          book.id === bookId ? { ...book, extractedTemplateCount: 0 } : book
        )
      );
      setReportState("ready");
    } catch (error) {
      const message = getErrorMessage(error, "删除全部报告失败");
      setReportError(message);
      setReportState("error");
      throw error;
    }
  }

  async function deleteAssetBook(bookId: string): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.deleteBook) {
      throw new Error("删除小说失败");
    }

    try {
      await api.deleteBook({ bookId, confirm: true });
      setBooks((currentBooks) => currentBooks.filter((book) => book.id !== bookId));
      setJobs((currentJobs) => currentJobs.filter((job) => job.bookId !== bookId));
      if (selectedAssetBookId === bookId) {
        setSelectedAssetBookId(null);
        setAssetReports([]);
        setReportState("ready");
        setReportError(undefined);
        setSelectedReportId(null);
        setReportPreview(null);
        setPreviewState("ready");
        setPreviewError(undefined);
      }
    } catch (error) {
      throw new Error(getErrorMessage(error, "删除小说失败"));
    }
  }

  async function updateJobRetryPolicy(
    jobId: string,
    autoRetryOnFailure: boolean
  ): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.updateJobRetryPolicy) {
      setExtractionError("自动续跑设置失败");
      return;
    }

    setExtractionError(undefined);

    try {
      const mappedJob = mapJobDtoToExtractionJob(
        await api.updateJobRetryPolicy({ jobId, autoRetryOnFailure })
      );
      if (!mappedJob) {
        return;
      }
      setJobs((currentJobs) =>
        currentJobs.map((job) => (job.id === jobId ? mappedJob : job))
      );
    } catch (error) {
      setExtractionError(getErrorMessage(error, "自动续跑设置失败"));
    }
  }

  async function readJobLog(jobId: string): Promise<string> {
    const api = window.novelExtractor;
    if (!api?.readJobLog) {
      return "运行流程读取入口尚未就绪。";
    }

    const result = await api.readJobLog({ jobId });
    return result.content || "运行流程暂无内容。";
  }

  async function openJobLog(jobId: string): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.openJobLog) {
      setExtractionError("完整日志打开入口尚未就绪。");
      return;
    }

    try {
      await api.openJobLog({ jobId });
    } catch (error) {
      setExtractionError(getErrorMessage(error, "完整日志打开失败"));
    }
  }

  async function openJobOutputDirectory(jobId: string): Promise<void> {
    const api = window.novelExtractor;
    if (!api?.openJobOutputDirectory) {
      setExtractionError("输出目录打开入口尚未就绪。");
      return;
    }

    setExtractionError(undefined);

    try {
      await api.openJobOutputDirectory({ jobId });
    } catch (error) {
      setExtractionError(getErrorMessage(error, "打开输出目录失败"));
    }
  }

  async function deleteJob(jobId: string): Promise<void> {
    await runJobAction(jobId, "delete");
  }

  function openTemplateManager(): void {
    setTemplateModalOpen(true);
  }

  function closeTemplateManager(): void {
    setTemplateModalOpen(false);
  }

  if (!project) {
    return (
      <div className="project-gate-shell" data-testid="desktop-shell">
        <WindowTitleBar
          onClose={closeWindow}
          onMinimize={minimizeWindow}
          onToggleMaximize={toggleMaximizeWindow}
        />
        <main className="project-gate-main">
          <ProjectGate
            errorMessage={projectError}
            projects={projects}
            state={projectState}
            onCreateProject={createProject}
            onSelectProject={setProject}
          />
        </main>
      </div>
    );
  }

  return (
    <div className="workbench-shell" data-testid="desktop-shell">
      <WindowTitleBar
        onClose={closeWindow}
        onMinimize={minimizeWindow}
        onToggleMaximize={toggleMaximizeWindow}
      />
      <WorkbenchNav
        activePage={activePage}
        onPageChange={setActivePage}
        onOpenProviderConfig={() => setProviderModalOpen(true)}
        onOpenSettings={openSettings}
      />
      <main className={`workbench-main workbench-main--${activePage}`} aria-label="工作台内容">
        {activePage === "assets" ? (
          <AssetsPage
            books={books}
            preview={reportPreview}
            previewErrorMessage={previewError}
            previewState={previewState}
            reportErrorMessage={reportError}
            reportState={reportState}
            reports={assetReports}
            selectedBookId={selectedAssetBookId}
            selectedReportId={selectedReportId}
            state="ready"
            onDeleteBook={deleteAssetBook}
            onDeleteBookReports={deleteAssetBookReports}
            onSelectBook={selectAssetBook}
            onSelectReport={selectReport}
          />
        ) : null}
        {activePage === "extraction" ? (
          <ExtractionPage
            books={books}
            createError={createError}
            createState={createState}
            errorMessage={extractionError}
            jobs={jobs}
            providerOptions={extractionProviderOptions}
            projectId={project.id}
            onSaveTemplate={saveTemplate}
            onOpenProviderConfig={() => setProviderModalOpen(true)}
            onOpenTemplateManager={openTemplateManager}
            onCreateJob={createJob}
            onCreateJobsAndStart={createJobsAndStart}
            onDeleteJob={deleteJob}
            onJobAction={runJobAction}
            onOpenJobLog={openJobLog}
            onOpenOutputDirectory={openJobOutputDirectory}
            onReadJobLog={readJobLog}
            onRetryPolicyChange={updateJobRetryPolicy}
            onTemplateSelectionChange={(templateIds) => {
              void saveTemplateSelection(templateIds);
            }}
            onUploadTxt={uploadTxt}
            state={extractionError ? "error" : "ready"}
            selectedTemplateIds={selectedTemplateIds}
            templates={templates}
            uploadError={uploadError}
            uploadState={uploadState}
          />
        ) : null}
        {activePage === "graph" ? (
          <GraphPage
            key={project.id}
            projectId={project.id}
            books={books}
            initialBookId={selectedAssetBookId}
            loadGraph={loadCharacterGraph}
            loadSource={loadGraphSource}
          />
        ) : null}
      </main>
      <WorkbenchStatusBar />
      <ProviderConfigModal
        open={isProviderModalOpen}
        providerError={providerError}
        providers={providers}
        providerState={providerState}
        saveError={saveError}
        saveState={saveState}
        onClose={() => setProviderModalOpen(false)}
        onFetchProviderModels={fetchProviderModels}
        onSaveProvider={saveProvider}
      />
      <StorageSettingsModal
        errorMessage={settingsError}
        loadState={settingsLoadState}
        open={isSettingsModalOpen}
        providers={providers}
        saveState={settingsSaveState}
        settings={desktopSettings}
        onClose={() => setSettingsModalOpen(false)}
        onChooseProjectDirectory={chooseProjectDirectory}
        onClearCompletedDetailedLogs={clearCompletedDetailedLogs}
        onSaveSettings={saveDesktopSettings}
      />
      <TemplateManagementModal
        open={isTemplateModalOpen}
        projectId={project.id}
        saveError={templateSaveError}
        saveState={templateSaveState}
        selectedTemplateIds={selectedTemplateIds}
        templates={templates}
        onClose={closeTemplateManager}
        onDeleteTemplate={deleteTemplate}
        onSelectionChange={saveTemplateSelection}
        onSaveTemplate={saveTemplate}
      />
    </div>
  );
}
