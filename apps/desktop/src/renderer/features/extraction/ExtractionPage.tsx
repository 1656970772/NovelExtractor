import { useEffect, useMemo, useState } from "react";
import {
  getExtractionParameterDefaults,
  type TaskAction
} from "@novel-extractor/config";
import type { CreateJobDto, SaveTemplateDto, TemplateDto } from "../../../shared/ipcTypes";
import type { ResourceState } from "../assets/AssetsPage";
import { ExtractionParameters, type CreateJobState } from "./ExtractionParameters";
import { JobList } from "./JobList";
import { NovelBookList, UploadNovelPanel, type UploadState } from "./UploadNovelPanel";
import type { ExtractionProviderOption } from "../providers/providerViewModel";
import {
  buildCreateJobDto,
  createExtractionFormState,
  reconcileExtractionFormState,
  selectExtractionBook,
  type ExtractionBook,
  type ExtractionFormState,
  type ExtractionJob
} from "./extractionViewModel";
import { getDefaultTemplateViews, type TemplateView } from "../templates/templateViewModel";
import { TemplateUploadPanel } from "../templates/TemplateUploadPanel";

export type { ExtractionBook, ExtractionJob } from "./extractionViewModel";

export interface ExtractionPageProps {
  projectId?: string;
  providerOptions: ExtractionProviderOption[];
  books: ExtractionBook[];
  jobs: ExtractionJob[];
  state: ResourceState;
  errorMessage?: string;
  uploadState?: UploadState;
  uploadError?: string;
  createState?: CreateJobState;
  createError?: string;
  templates?: TemplateView[];
  selectedTemplateIds?: string[];
  onUploadTxt?: (file: File) => Promise<void>;
  onCreateJob?: (input: CreateJobDto) => Promise<void>;
  onCreateJobsAndStart?: (inputs: CreateJobDto[]) => Promise<void>;
  onJobAction?: (jobId: string, action: TaskAction) => Promise<void>;
  onDeleteJob?: (jobId: string) => Promise<void>;
  onOpenJobLog?: (jobId: string) => Promise<void>;
  onReadJobLog?: (jobId: string) => Promise<string>;
  onOpenOutputDirectory?: (jobId: string) => Promise<void>;
  onRetryPolicyChange?: (jobId: string, autoRetryOnFailure: boolean) => Promise<void>;
  onOpenProviderConfig?: () => void;
  onOpenTemplateManager?: () => void;
  onSaveTemplate?: (input: SaveTemplateDto) => Promise<TemplateDto | void>;
  onTemplateSelectionChange?: (templateIds: string[]) => void;
}

function toErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function ExtractionPage({
  projectId,
  providerOptions,
  books,
  jobs,
  state,
  errorMessage,
  uploadState,
  uploadError,
  createState,
  createError,
  templates: templatesProp,
  selectedTemplateIds,
  onUploadTxt,
  onCreateJob,
  onCreateJobsAndStart,
  onJobAction,
  onDeleteJob,
  onReadJobLog,
  onOpenJobLog,
  onOpenOutputDirectory,
  onRetryPolicyChange,
  onOpenProviderConfig,
  onOpenTemplateManager,
  onSaveTemplate,
  onTemplateSelectionChange
}: ExtractionPageProps) {
  const templates = useMemo(() => templatesProp ?? getDefaultTemplateViews(), [templatesProp]);
  const defaults = useMemo(() => getExtractionParameterDefaults(), []);
  const modelCount = useMemo(
    () =>
      providerOptions.reduce(
        (totalCount, providerOption) =>
          providerOption.kind === "provider"
            ? totalCount + providerOption.models.length
            : totalCount,
        0
      ),
    [providerOptions]
  );
  const [formState, setFormState] = useState<ExtractionFormState>(() =>
    createExtractionFormState({ books, providerOptions, templates, defaults, selectedTemplateIds })
  );
  const [localCreateError, setLocalCreateError] = useState<string | undefined>();
  const [isBulkCreating, setIsBulkCreating] = useState(false);
  const unfinishedBookIds = useMemo(
    () =>
      new Set(
        jobs
          .filter((job) =>
            ["pending", "running", "pause_requested", "paused"].includes(job.status)
          )
          .map((job) => job.bookId)
          .filter((bookId): bookId is string => Boolean(bookId))
      ),
    [jobs]
  );
  const bulkCandidateBooks = useMemo(
    () =>
      books.filter(
        (book) => (book.extractedTemplateCount ?? 0) === 0 && !unfinishedBookIds.has(book.id)
      ),
    [books, unfinishedBookIds]
  );

  useEffect(() => {
    setFormState((currentState) =>
      reconcileExtractionFormState(currentState, {
        books,
        providerOptions,
        templates,
        defaults,
        selectedTemplateIds
      })
    );
  }, [books, defaults, providerOptions, selectedTemplateIds, templates]);

  function updateFormState(nextState: ExtractionFormState): void {
    const templateSelectionChanged =
      nextState.templateIds.length !== formState.templateIds.length ||
      nextState.templateIds.some((templateId, index) => templateId !== formState.templateIds[index]);

    setFormState(nextState);

    if (templateSelectionChanged) {
      onTemplateSelectionChange?.(nextState.templateIds);
    }
  }

  async function handleCreateJob(): Promise<void> {
    setLocalCreateError(undefined);

    if (!onCreateJob) {
      setLocalCreateError("创建任务入口尚未就绪");
      return;
    }

    try {
      await onCreateJob(buildCreateJobDto(formState, { providerOptions }));
    } catch (error) {
      setLocalCreateError(toErrorMessage(error, "创建任务失败"));
    }
  }

  function handleBookSelection(bookId: string): void {
    updateFormState(selectExtractionBook(formState, books, bookId));
  }

  async function handleBulkExtract(): Promise<void> {
    if (isBulkCreating || bulkCandidateBooks.length === 0) {
      return;
    }

    setLocalCreateError(undefined);
    if (!onCreateJobsAndStart) {
      setLocalCreateError("批量提取入口尚未就绪");
      return;
    }

    setIsBulkCreating(true);
    try {
      const inputs = bulkCandidateBooks.map((book) =>
        buildCreateJobDto(selectExtractionBook(formState, books, book.id), { providerOptions })
      );
      await onCreateJobsAndStart(inputs);
    } catch (error) {
      setLocalCreateError(toErrorMessage(error, "批量创建任务失败"));
    } finally {
      setIsBulkCreating(false);
    }
  }

  return (
    <section className="page-surface extraction-page" aria-labelledby="extraction-title">
      <div className="extraction-page__chrome">
        <div className="page-heading">
          <div>
            <p className="section-kicker">Extraction</p>
            <h1 id="extraction-title">小说提取</h1>
          </div>
          <span className="status-chip">{modelCount > 0 ? `${modelCount} 个模型` : "模型状态待确认"}</span>
        </div>

        {state === "error" ? (
          <div className="state-banner state-banner--danger" role="alert">
            {errorMessage ?? "读取任务失败"}
          </div>
        ) : null}

        {state === "loading" ? (
          <div className="state-banner" aria-label="上传和任务加载中">
            正在加载上传信息和任务列表
          </div>
        ) : null}
      </div>

      <div className="extraction-layout">
        <div className="extraction-layout__stack">
          <UploadNovelPanel
            uploadError={uploadError}
            uploadState={uploadState}
            onUploadTxt={onUploadTxt}
          />
          {projectId && onSaveTemplate ? (
            <section
              aria-labelledby="template-upload-title"
              className="tool-panel template-upload-panel"
            >
              <div className="panel-heading">
                <h2 id="template-upload-title">上传模板</h2>
              </div>
              <TemplateUploadPanel
                compact
                projectId={projectId}
                showScopeOption={false}
                templates={templates}
                onSaveTemplate={onSaveTemplate}
              />
            </section>
          ) : null}
          <NovelBookList
            books={books}
            bulkCandidateCount={bulkCandidateBooks.length}
            bulkDisabled={formState.templateIds.length === 0 || modelCount === 0}
            disabled={createState === "creating" || isBulkCreating}
            isBulkCreating={isBulkCreating}
            selectedBookId={formState.bookId}
            templateCount={templates.length}
            onBulkExtract={() => {
              void handleBulkExtract();
            }}
            onSelectBook={handleBookSelection}
          />
        </div>
        <ExtractionParameters
          books={books}
          createError={createError ?? localCreateError}
          createState={createState}
          formState={formState}
          providerOptions={providerOptions}
          templates={templates}
          onCreateJob={() => {
            void handleCreateJob();
          }}
          onFormChange={updateFormState}
          onOpenProviderConfig={onOpenProviderConfig}
          onOpenTemplateManager={onOpenTemplateManager}
        />
        <JobList
          jobs={jobs}
          onDeleteJob={onDeleteJob}
          onJobAction={onJobAction}
          onOpenJobLog={onOpenJobLog}
          onOpenOutputDirectory={onOpenOutputDirectory}
          onReadJobLog={onReadJobLog}
          onRetryPolicyChange={onRetryPolicyChange}
        />
      </div>
    </section>
  );
}
