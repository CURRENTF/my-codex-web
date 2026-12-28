import { memo, useEffect, useState } from "react";
import { appUrl } from "../lib/app-base";
import { ArrowSquareOut, Check, CheckCircle, Clipboard, DownloadSimple, FileCode, FolderOpen, GitBranch, GitCommit, MagnifyingGlass, UploadSimple, WarningCircle, WarningDiamond, type Icon } from "@phosphor-icons/react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import { fileCitationMarkdown, fileCitationSyntax, parseLocalFileUrl } from "@codex-web/shared-types";
import type remarkParse from "remark-parse";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import "katex/dist/katex.min.css";
import { normalizeLooseDisplayMath, parseAgentMessage, type CodeCommentBlock, type GitReceiptBlock } from "../features/session/agent-message-format";
import { codeViewUrl, fileDownloadUrl, isDownloadOnlyFile } from "../features/code-view/code-view-url";
import { normalizeStandaloneMermaid } from "../lib/mermaid-renderer";
import { DownloadLink } from "./DownloadLink";
import { Visualization } from "./Visualization";
import { MermaidDiagram } from "./MermaidDiagram";

function CodeBlockCopy({ text, language }: { text: string; language?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [state]);
  const label = state === "copied" ? "已复制代码" : state === "error" ? "复制失败，点击重试" : "复制代码";
  return <div className="code-block-header">
    {language && <span className="code-block-lang">{language}</span>}
    <button type="button" className="code-block-copy" data-state={state} aria-label={label} onClick={() => {
      void navigator.clipboard.writeText(text).then(() => setState("copied"), () => setState("error"));
    }}>
      {state === "copied" ? <Check size={12} /> : state === "error" ? <WarningCircle size={12} /> : <Clipboard size={12} />}
      <span>{state === "copied" ? "已复制" : state === "error" ? "失败" : "复制"}</span>
    </button>
  </div>;
}

const MarkdownPre: Components["pre"] = ({ node, children, ...props }) => {
  const code = node?.children[0];
  if (code?.type === "element" && code.tagName === "code") {
    const classNames = Array.isArray(code.properties.className) ? code.properties.className.map(String) : [];
    const source = code.children.map((child) => child.type === "text" ? child.value : "").join("").replace(/\n$/, "");
    if (classNames.includes("language-mermaid")) return <MermaidDiagram source={source} />;
    const language = classNames.find((name) => name.startsWith("language-"))?.slice("language-".length);
    return <div className="code-block-wrap"><CodeBlockCopy text={source} language={language} /><pre {...props}>{children}</pre></div>;
  }
  return <pre {...props}>{children}</pre>;
};

function remarkFileCitations(this: ThisParameterType<typeof remarkParse>) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(fileCitationSyntax);
  (data.fromMarkdownExtensions ??= []).push(fileCitationMarkdown);
}

// A streaming update must reuse the scroll container to preserve its scrollLeft.
const MarkdownTable: Components["table"] = ({ node: _node, ...props }) => (
  <div className="markdown-table-scroll" role="region" aria-label="表格" tabIndex={0}><table {...props} /></div>
);

export function MarkdownMessage({ text, cwd, documentPath, localImageUrls = {}, localPathUrls = {}, localPathKinds = {} }: { text: string; cwd: string; documentPath?: string; localImageUrls?: Record<string, string>; localPathUrls?: Record<string, string>; localPathKinds?: Record<string, "file" | "directory"> }) {
  const documentUrl = documentPath && `file://${documentPath.split("/").map(encodeURIComponent).join("/")}`;
  function localFile(url?: string) {
    if (!url || url.startsWith("#")) return undefined;
    if (!documentUrl) return parseLocalFileUrl(url);
    try { return parseLocalFileUrl(new URL(url, documentUrl).href); }
    catch { return undefined; }
  }
  return <ReactMarkdown
    remarkPlugins={[remarkGfm, remarkMath, remarkFileCitations]}
    rehypePlugins={[rehypeKatex]}
    urlTransform={(url, key) => (key === "href" || key === "src") && parseLocalFileUrl(url) ? url : defaultUrlTransform(url)}
    components={{
      pre: MarkdownPre,
      table: MarkdownTable,
      a({ href, children }) {
        // ReactMarkdown URI-encodes destinations. Code View expects a filesystem
        // path and will encode it as a query parameter, so decode exactly once here.
        const fileUrl = localFile(href);
        let filePath = fileUrl?.path ?? (!documentUrl && href?.startsWith("/") ? href : undefined);
        if (filePath && !fileUrl) {
          try { filePath = decodeURIComponent(filePath); } catch { /* Keep malformed percent escapes literal. */ }
        }
        const localPathUrl = href ? localPathUrls[href] ?? (filePath ? localPathUrls[filePath] : undefined) : undefined;
        if (localPathUrl) {
          return <a className="agent-inline-link external" href={appUrl(localPathUrl)} target="_blank" rel="noreferrer" data-tooltip={href}><ArrowSquareOut size={14} /><span>{children}</span></a>;
        }
        if (filePath) {
          const isDirectory = (localPathKinds[href!] ?? localPathKinds[filePath]) === "directory";
          if (!isDirectory && isDownloadOnlyFile(filePath)) {
            return <DownloadLink className="agent-inline-link file" href={fileDownloadUrl(cwd, filePath)} title={`下载 ${filePath}`}><DownloadSimple size={14} /><span>{children}</span></DownloadLink>;
          }
          const PathIcon = isDirectory ? FolderOpen : FileCode;
          return <a className="agent-inline-link file" href={isDirectory ? codeViewUrl(filePath) : codeViewUrl(cwd, filePath, fileUrl?.line)} target="_blank" rel="noreferrer" data-tooltip={filePath}><PathIcon size={14} /><span>{children}</span></a>;
        }
        if (href && /^https?:\/\//.test(href)) {
          return <a className="agent-inline-link external" href={href} target="_blank" rel="noreferrer"><ArrowSquareOut size={14} /><span>{children}</span></a>;
        }
        return <span>{children}</span>;
      },
      img({ src, alt }) {
        if (!src) return null;
        const fileUrl = localFile(src);
        const imageUrl = localImageUrls[fileUrl?.path ?? src] ?? (documentUrl && fileUrl
          ? `/api/code/image?${new URLSearchParams({ root: cwd, path: fileUrl.path })}`
          : !fileUrl && (!documentUrl || /^https?:\/\//i.test(src)) ? src : undefined);
        if (!imageUrl) return null;
        const displaySrc = appUrl(imageUrl);
        return <a className="agent-image-link" href={displaySrc} target="_blank" rel="noreferrer"><img src={displaySrc} alt={alt ?? "回复中的图片"} loading="lazy" referrerPolicy="no-referrer" /></a>;
      },
    }}
  >{normalizeLooseDisplayMath(normalizeStandaloneMermaid(text))}</ReactMarkdown>;
}

function CodeCommentCard({ comment, cwd }: { comment: CodeCommentBlock; cwd: string }) {
  const priority = comment.priority === null ? null : Math.max(0, Math.trunc(comment.priority));
  const title = priority === null ? comment.title : comment.title.replace(new RegExp(`^\\[P${priority}\\]\\s*`, "i"), "");
  const line = comment.start === null ? "" : comment.end !== null && comment.end !== comment.start ? `${comment.start}-${comment.end}` : String(comment.start);
  const target = codeViewUrl(cwd, comment.file, comment.start);
  const severity = priority === null
    ? { code: "Review", label: "审查建议", icon: MagnifyingGlass }
    : {
        code: `P${priority}`,
        label: ({ 0: "阻断问题", 1: "高优先级", 2: "中优先级", 3: "低优先级" } as Record<number, string>)[priority] ?? "审查建议",
        icon: WarningDiamond,
      };
  const SeverityIcon = severity.icon;
  return <section className={`code-comment-card ${priority === null ? "" : `priority-${priority}`}`}>
    <aside className="code-comment-severity" aria-label={`${severity.code} ${severity.label}`}>
      <SeverityIcon size={18} weight={priority === null ? "regular" : "fill"} />
      <strong>{severity.code}</strong>
      <span>{severity.label}</span>
    </aside>
    <div className="code-comment-content">
      <header>
        <strong>{title}</strong>
        {comment.confidence !== null && <span className="code-comment-confidence">置信度 {Math.round(Math.min(1, Math.max(0, comment.confidence)) * 100)}%</span>}
      </header>
      <p>{comment.body}</p>
      <footer>
        <a className="code-comment-location" href={target} target="_blank" rel="noreferrer" data-tooltip={comment.file}>
          <FileCode size={14} />
          <code>{comment.file}{line && `:${line}`}</code>
          <span>打开文件 <ArrowSquareOut size={13} /></span>
        </a>
      </footer>
    </div>
  </section>;
}

const gitActions: Record<string, { label: string; icon: Icon }> = {
  stage: { label: "已暂存更改", icon: FileCode },
  commit: { label: "已创建提交", icon: GitCommit },
  push: { label: "已推送分支", icon: UploadSimple },
  "create-branch": { label: "已创建分支", icon: GitBranch },
  "create-pr": { label: "已创建 Pull Request", icon: GitBranch },
};

function GitReceipt({ receipt }: { receipt: GitReceiptBlock }) {
  const presentation = gitActions[receipt.action] ?? { label: `Git ${receipt.action}`, icon: CheckCircle };
  const ReceiptIcon = presentation.icon;
  const label = receipt.action === "create-pr" && receipt.draft ? "已创建草稿 Pull Request" : presentation.label;
  return <section className="git-receipt">
    <span className="git-receipt-icon"><ReceiptIcon size={16} weight="bold" /></span>
    <div><strong>{label}</strong><span>{receipt.branch && <code>{receipt.branch}</code>}{receipt.cwd && <code>{receipt.cwd}</code>}{receipt.url && <a href={receipt.url} target="_blank" rel="noreferrer"><ArrowSquareOut size={13} />打开</a>}</span></div>
  </section>;
}

type MessageProps = { text: string; cwd?: string; localImageUrls?: Record<string, string>; localPathUrls?: Record<string, string>; localPathKinds?: Record<string, "file" | "directory"> };

export function AgentMessage(props: MessageProps) {
  return <article className="agent-message"><MessageContent {...props} agent /></article>;
}

export const MessageContent = memo(function MessageContent({ text, cwd = "/", agent = false, ...links }: MessageProps & { agent?: boolean }) {
  return parseAgentMessage(text, agent).map((block, index) => {
    if (block.kind === "visualization") return <Visualization key={`${index}:${cwd}:${block.path}`} cwd={cwd} path={block.path} title={block.title} />;
    if (block.kind === "codeComment") return <CodeCommentCard key={index} comment={block} cwd={cwd} />;
    if (block.kind === "gitReceipt") return <GitReceipt key={index} receipt={block} />;
    return <div className="agent-message-text" key={index}><MarkdownMessage text={block.text} cwd={cwd} {...links} /></div>;
  });
});
