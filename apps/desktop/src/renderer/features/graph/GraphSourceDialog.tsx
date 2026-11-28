import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { GetGraphSourceDto, GraphSourcePreviewDto } from "../../../shared/graphTypes";
import { MarkdownPreview } from "../assets/MarkdownPreview";
import { graphError } from "./graphViewModel";

interface GraphSourceDialogProps {
  input: GetGraphSourceDto;
  loadSource?: (input: GetGraphSourceDto) => Promise<GraphSourcePreviewDto>;
  onClose: () => void;
}

export function GraphSourceDialog({ input, loadSource, onClose }: GraphSourceDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<GraphSourcePreviewDto | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  useEffect(() => {
    let active = true;
    setPreview(null);
    setError("");
    if (!loadSource) {
      setError("当前版本无法读取来源，请更新桌面端后重试。");
      return;
    }
    Promise.resolve().then(() => active ? loadSource(input) : null).then((result) => {
      if (active && result) setPreview(result);
    }).catch((reason: unknown) => {
      if (active) setError(graphError(reason, "读取来源失败，请更新图谱后重试。"));
    });
    return () => { active = false; };
  }, [input, loadSource, attempt]);
  return (
    <dialog ref={dialog} className="graph-source-dialog" aria-labelledby="graph-source-title" onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <header className="graph-source-dialog__header">
        <div><p className="section-kicker">来源卡片</p><h2 id="graph-source-title">{preview?.cardName ?? "人物关系来源"}</h2>{preview ? <p className="graph-muted">{preview.reportName}</p> : null}</div>
        <button type="button" className="graph-icon-button" aria-label="关闭来源说明" onClick={onClose}><X size={20} /></button>
      </header>
      <div className="graph-source-dialog__body">
        <MarkdownPreview preview={preview?.preview} state={error ? "error" : preview ? "ready" : "loading"} errorMessage={error} />
      </div>
      {error && loadSource ? <button type="button" className="button" onClick={() => setAttempt((value) => value + 1)}>重试读取来源</button> : null}
    </dialog>
  );
}
