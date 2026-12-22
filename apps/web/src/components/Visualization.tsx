import { useEffect, useState } from "react";
import { ArrowClockwise, ArrowSquareOut, CaretRight, ChartBar, DownloadSimple } from "@phosphor-icons/react";
import { codeViewUrl, fileDownloadUrl } from "../features/code-view/code-view-url";
import { api, ApiError } from "../lib/api";
import { DownloadLink } from "./DownloadLink";
import { HtmlPreview } from "./HtmlPreview";

function VisualizationBody({ cwd, path }: { cwd: string; path: string }) {
  const [content, setContent] = useState<string>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ root: cwd, path });
    void api<{ content: string }>(`/api/code/file?${query}`, { cache: "no-store", signal: controller.signal })
      .then(file => setContent(file.content))
      .catch(reason => {
        if (controller.signal.aborted) return;
        setError(reason instanceof ApiError && (reason.status === 413 || reason.status === 415)
          ? reason.message : "无法读取图表，请确认文件在 Web 服务所在机器上可用。");
      });
    return () => controller.abort();
  }, [cwd, path, attempt]);

  if (error) return <div className="visualization-error" role="status">
    <span>{error}</span>
    <button type="button" onClick={() => { setError(""); setAttempt(value => value + 1); }}><ArrowClockwise size={14} />重试</button>
  </div>;
  return <div className="visualization-body" aria-busy={content === undefined}>
    {content !== undefined ? <HtmlPreview content={content} /> : <span role="status">正在加载图表…</span>}
  </div>;
}

export function Visualization({ cwd, path, title }: { cwd: string; path: string; title?: string }) {
  const [expanded, setExpanded] = useState(true);
  const name = title || path.split("/").at(-1);
  return <figure className="visualization">
    <figcaption>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} data-tooltip={path}>
        <ChartBar size={17} weight="duotone" /><span>{name}</span><CaretRight size={12} weight="bold" />
      </button>
      <DownloadLink href={fileDownloadUrl(cwd, path)} title="下载 HTML" aria-label="下载 HTML"><DownloadSimple size={16} /></DownloadLink>
      <a href={codeViewUrl(cwd, path)} target="_blank" rel="noreferrer" aria-label="在新标签页打开图表" data-tooltip="在新标签页打开"><ArrowSquareOut size={16} /></a>
    </figcaption>
    <div hidden={!expanded}><VisualizationBody cwd={cwd} path={path} /></div>
  </figure>;
}
