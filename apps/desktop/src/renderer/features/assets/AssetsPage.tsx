import { useState } from "react";
import { Trash2 } from "lucide-react";
import type { ReportDto, SafeMarkdownPreviewDto } from "../../../shared/ipcTypes";
import { MarkdownPreview } from "./MarkdownPreview";
import { ReportList } from "./ReportList";
import {
  getBookAssetTypeLabel,
  getBookSummary,
  type AssetTypeLike,
  type BookAsset,
  type ResourceState
} from "./assetsViewModel";

export type { BookAsset, ResourceState } from "./assetsViewModel";

export interface AssetsPageProps {
  books: BookAsset[];
  reports: ReportDto[];
  state: ResourceState;
  reportState?: ResourceState;
  previewState?: ResourceState;
  assetTypes?: AssetTypeLike[];
  errorMessage?: string;
  reportErrorMessage?: string;
  previewErrorMessage?: string;
  preview?: SafeMarkdownPreviewDto | null;
  selectedBookId?: string | null;
  selectedReportId?: string | null;
  onSelectBook?: (bookId: string) => Promise<void> | void;
  onSelectReport?: (reportId: string) => Promise<void> | void;
  onDeleteBook?: (bookId: string) => Promise<void>;
  onDeleteBookReports?: (bookId: string) => Promise<void>;
}

export function AssetsPage({
  books,
  reports,
  state,
  reportState = "ready",
  previewState = "ready",
  assetTypes,
  errorMessage,
  reportErrorMessage,
  previewErrorMessage,
  preview = null,
  selectedBookId = null,
  selectedReportId = null,
  onSelectBook,
  onSelectReport,
  onDeleteBook,
  onDeleteBookReports
}: AssetsPageProps) {
  const [isDeleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [isDeletingReports, setDeletingReports] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>();
  const [bookDeleteTargetId, setBookDeleteTargetId] = useState<string | null>(null);
  const [isDeletingBook, setDeletingBook] = useState(false);
  const [bookDeleteError, setBookDeleteError] = useState<string | undefined>();
  const bookAssetLabel = getBookAssetTypeLabel(assetTypes);
  const reportsEmptyMessage =
    books.length === 0
      ? "暂无 Markdown 报告"
      : selectedBookId
        ? "该书暂无 Markdown 报告"
        : "选择书籍后显示报告";
  const selectedBook = books.find((book) => book.id === selectedBookId);
  const bookDeleteTarget = books.find((book) => book.id === bookDeleteTargetId);

  async function confirmDeleteReports(): Promise<void> {
    if (!selectedBookId || !onDeleteBookReports || isDeletingReports) {
      return;
    }
    setDeletingReports(true);
    setDeleteError(undefined);
    try {
      await onDeleteBookReports(selectedBookId);
      setDeleteDialogOpen(false);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "删除全部报告失败");
    } finally {
      setDeletingReports(false);
    }
  }

  async function confirmDeleteBook(): Promise<void> {
    if (!bookDeleteTargetId || !onDeleteBook || isDeletingBook) {
      return;
    }
    setDeletingBook(true);
    setBookDeleteError(undefined);
    try {
      await onDeleteBook(bookDeleteTargetId);
      setBookDeleteTargetId(null);
    } catch (error) {
      setBookDeleteError(error instanceof Error ? error.message : "删除小说失败");
    } finally {
      setDeletingBook(false);
    }
  }

  return (
    <section className="page-surface assets-page" aria-labelledby="assets-title">
      <div className="assets-page__chrome">
        <div className="page-heading">
          <div>
            <p className="section-kicker">资产库</p>
            <h1 id="assets-title">资产</h1>
          </div>
          <span className="status-chip">
            {books.length} 本 / {reports.length} 份报告
          </span>
        </div>

        {state === "error" ? (
          <div className="state-banner state-banner--danger" role="alert">
            {errorMessage ?? "读取资产失败"}
          </div>
        ) : null}
      </div>

      <div className="asset-layout">
        <section className="tool-panel" aria-labelledby="books-title">
          <div className="panel-heading">
            <h2 id="books-title">{bookAssetLabel}资产</h2>
            <span>{books.length} 项</span>
          </div>
          {state === "loading" ? (
            <div className="skeleton-list" aria-label="资产列表加载中">
              <span />
              <span />
              <span />
            </div>
          ) : books.length === 0 ? (
            <p className="empty-text">暂无书籍资产</p>
          ) : (
            <ul className="entity-list asset-scroll-region">
              {books.map((book) => {
                const titleId = `asset-book-title-${book.id}`;
                return (
                  <li
                    className={`entity-row asset-book-row${
                      selectedBookId === book.id ? " asset-book-row--selected" : ""
                    }`}
                    key={book.id}
                  >
                    <button
                      aria-pressed={selectedBookId === book.id}
                      className="asset-book-row__select"
                      onClick={() => {
                        void Promise.resolve(onSelectBook?.(book.id)).catch(() => undefined);
                      }}
                      type="button"
                    >
                      <strong id={titleId}>{book.displayName}</strong>
                      <span>{getBookSummary(book)}</span>
                    </button>
                    <button
                      aria-describedby={titleId}
                      aria-label="删除小说"
                      className="asset-book-row__delete"
                      disabled={!onDeleteBook}
                      onClick={() => {
                        setBookDeleteError(undefined);
                        setBookDeleteTargetId(book.id);
                      }}
                      title={`删除《${book.displayName}》`}
                      type="button"
                    >
                      <Trash2 aria-hidden="true" size={18} strokeWidth={1.8} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="tool-panel" aria-labelledby="reports-title">
          <div className="panel-heading">
            <h2 id="reports-title">Markdown 报告</h2>
            <div className="panel-heading__actions">
              <span>{reports.length} 项</span>
              {selectedBookId ? (
                <button
                  className="button button--secondary button--compact asset-reports__delete-button"
                  disabled={reports.length === 0 || reportState === "loading" || !onDeleteBookReports}
                  onClick={() => {
                    setDeleteError(undefined);
                    setDeleteDialogOpen(true);
                  }}
                  type="button"
                >
                  删除全部报告
                </button>
              ) : null}
            </div>
          </div>
          <ReportList
            emptyMessage={reportsEmptyMessage}
            errorMessage={reportErrorMessage}
            reports={reports}
            selectedReportId={selectedReportId}
            state={state === "loading" ? "loading" : reportState}
            onSelectReport={onSelectReport}
          />
        </section>

        <section className="paper-preview" aria-labelledby="preview-title">
          <div className="panel-heading">
            <h2 id="preview-title">报告预览</h2>
            <span>{selectedReportId ? "已选择" : "未选择"}</span>
          </div>
          <MarkdownPreview
            errorMessage={previewErrorMessage}
            preview={preview}
            state={previewState}
          />
        </section>
      </div>

      {isDeleteDialogOpen && selectedBookId ? (
        <div className="delete-confirm__backdrop">
          <div
            aria-labelledby="delete-book-reports-title"
            aria-modal="true"
            className="delete-confirm"
            role="dialog"
          >
            <h3 id="delete-book-reports-title">确认删除全部报告</h3>
            <p>
              将删除“{selectedBook?.displayName ?? selectedBookId}”的全部正式报告，并清除报告记录与已提取索引。
              原书和历史任务日志不会删除；下次可以从头重新生成。
            </p>
            {deleteError ? (
              <p className="danger-text" role="alert">
                {deleteError}
              </p>
            ) : null}
            <div className="delete-confirm__actions">
              <button
                className="button button--secondary"
                disabled={isDeletingReports}
                onClick={() => setDeleteDialogOpen(false)}
                type="button"
              >
                取消
              </button>
              <button
                className="button button--danger"
                disabled={isDeletingReports}
                onClick={() => {
                  void confirmDeleteReports();
                }}
                type="button"
              >
                {isDeletingReports ? "正在删除…" : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {bookDeleteTargetId ? (
        <div className="delete-confirm__backdrop">
          <div
            aria-labelledby="delete-book-title"
            aria-modal="true"
            className="delete-confirm"
            role="dialog"
          >
            <h3 id="delete-book-title">确认删除小说</h3>
            <p>
              将永久删除“{bookDeleteTarget?.displayName ?? bookDeleteTargetId}”及其关联任务、报告和本地资产。
              删除后可重新上传该小说，此操作无法撤销。
            </p>
            {bookDeleteError ? (
              <p className="danger-text" role="alert">
                {bookDeleteError}
              </p>
            ) : null}
            <div className="delete-confirm__actions">
              <button
                className="button button--secondary"
                disabled={isDeletingBook}
                onClick={() => setBookDeleteTargetId(null)}
                type="button"
              >
                取消
              </button>
              <button
                className="button button--danger"
                disabled={isDeletingBook}
                onClick={() => {
                  void confirmDeleteBook();
                }}
                type="button"
              >
                {isDeletingBook ? "正在删除…" : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
