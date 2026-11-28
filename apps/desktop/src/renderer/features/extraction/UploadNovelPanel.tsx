import { useState } from "react";
import type { ChangeEvent, DragEvent } from "react";
import type { ExtractionBook } from "./extractionViewModel";
import { useTransientScrollbar } from "./useTransientScrollbar";

const NOVEL_FILE_ACCEPT = ".txt,.md,text/plain,text/markdown";
const SUPPORTED_NOVEL_FILE_EXTENSIONS = [".txt", ".md"] as const;
const UNSUPPORTED_NOVEL_FILE_MESSAGE = "仅支持 .txt 或 .md 小说文件";

export type UploadState = "idle" | "uploading" | "error";

export interface UploadNovelPanelProps {
  uploadState?: UploadState;
  uploadError?: string;
  onUploadTxt?: (file: File) => Promise<void>;
}

export interface NovelBookListProps {
  books: readonly ExtractionBook[];
  bulkCandidateCount?: number;
  bulkDisabled?: boolean;
  disabled?: boolean;
  isBulkCreating?: boolean;
  selectedBookId?: string;
  templateCount?: number;
  onBulkExtract?: () => void;
  onSelectBook?: (bookId: string) => void;
}

export function UploadNovelPanel({
  uploadState = "idle",
  uploadError,
  onUploadTxt
}: UploadNovelPanelProps) {
  const [localError, setLocalError] = useState<string | undefined>();
  const [isNovelDragActive, setNovelDragActive] = useState(false);
  const isUploading = uploadState === "uploading";

  async function uploadFile(file: File): Promise<void> {
    if (!isSupportedNovelFile(file)) {
      setLocalError(UNSUPPORTED_NOVEL_FILE_MESSAGE);
      return;
    }

    if (!onUploadTxt) {
      setLocalError("上传入口尚未就绪");
      return;
    }

    setLocalError(undefined);

    try {
      await onUploadTxt(file);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : "上传小说失败");
    }
  }

  async function handleSelectedFiles(fileList: FileList | readonly File[] | null): Promise<void> {
    const files = Array.from(fileList ?? []);

    if (files.length === 0) {
      return;
    }

    if (files.length > 1) {
      setLocalError("每次只能上传一本小说");
      return;
    }

    await uploadFile(files[0]);
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.currentTarget;
    await handleSelectedFiles(input.files);
    input.value = "";
  }

  function handleNovelDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setNovelDragActive(false);
    void handleSelectedFiles(event.dataTransfer.files);
  }

  function handleNovelDragEnter(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    if (!isUploading) {
      setNovelDragActive(true);
    }
  }

  return (
    <section className="tool-panel upload-panel" aria-labelledby="upload-title">
      <div className="panel-heading">
        <h2 id="upload-title">上传小说</h2>
      </div>

      <div
        aria-label="拖拽上传小说原文"
        className={`template-modal__upload-zone novel-upload__zone${
          isNovelDragActive ? " template-modal__upload-zone--active" : ""
        }`}
        onDragEnter={handleNovelDragEnter}
        onDragLeave={() => setNovelDragActive(false)}
        onDragOver={(event) => event.preventDefault()}
        onDrop={handleNovelDrop}
        role="button"
        tabIndex={0}
      >
        <span className="novel-upload__copy">
          <strong>拖拽小说原文</strong>
          <span>支持 .txt / .md，单次上传一本</span>
        </span>
        <label className="button button--secondary button--compact template-modal__upload-picker">
          <span>选择小说文件</span>
          <input
            accept={NOVEL_FILE_ACCEPT}
            aria-label="选择小说文件"
            disabled={isUploading}
            onChange={(event) => {
              void handleFileChange(event);
            }}
            type="file"
          />
        </label>
      </div>

      {uploadError || localError ? (
        <p className="form-error" role="alert">
          {uploadError ?? localError}
        </p>
      ) : null}
    </section>
  );
}

export function NovelBookList({
  books,
  bulkCandidateCount = 0,
  bulkDisabled = false,
  disabled = false,
  isBulkCreating = false,
  selectedBookId,
  templateCount = 0,
  onBulkExtract,
  onSelectBook
}: NovelBookListProps) {
  const listScrollbar = useTransientScrollbar();

  return (
    <section className="tool-panel novel-library-panel" aria-labelledby="novel-library-title">
      <div className="panel-heading">
        <h2 id="novel-library-title">小说</h2>
        <div className="panel-heading__actions">
          <span>{books.length} 本</span>
          <button
            className="button button--secondary button--compact novel-library-panel__bulk-button"
            disabled={
              disabled ||
              bulkDisabled ||
              isBulkCreating ||
              bulkCandidateCount === 0 ||
              !onBulkExtract
            }
            onClick={onBulkExtract}
            type="button"
          >
            {isBulkCreating ? "正在加入队列…" : `提取未处理小说（${bulkCandidateCount}）`}
          </button>
        </div>
      </div>

      {books.length === 0 ? (
        <p className="empty-text">暂无书籍可提取</p>
      ) : (
        <ul
          className={[
            "entity-list",
            "novel-book-list",
            "transient-scrollbar",
            listScrollbar.isScrollbarActive ? "transient-scrollbar--active" : undefined
          ]
            .filter(Boolean)
            .join(" ")}
          onScroll={listScrollbar.onScroll}
        >
          {books.map((book) => {
            const isSelected = book.id === selectedBookId;
            return (
              <li
                className={`entity-row novel-book-list__item${
                  isSelected ? " novel-book-list__item--selected" : ""
                }`}
                key={book.id}
              >
                <strong title={book.displayName}>{book.displayName}</strong>
                <span className="novel-book-list__template-progress">
                  已提取 {Math.min(Math.max(0, book.extractedTemplateCount ?? 0), templateCount)}/{templateCount}
                </span>
                <button
                  aria-label={`提取 ${book.displayName}`}
                  aria-pressed={isSelected}
                  className={`button button--compact novel-book-list__extract${
                    isSelected ? " button--primary" : " button--secondary"
                  }`}
                  disabled={disabled || !onSelectBook}
                  onClick={() => onSelectBook?.(book.id)}
                  type="button"
                >
                  提取
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function isSupportedNovelFile(file: File): boolean {
  const lowerName = file.name.toLowerCase();
  return SUPPORTED_NOVEL_FILE_EXTENSIONS.some((extension) => lowerName.endsWith(extension));
}
