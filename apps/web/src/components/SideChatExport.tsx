import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { DownloadSimple, FileCode, FilePdf } from "@phosphor-icons/react";
import { BACKEND_LABELS, mergeStreamingText, sessionBackend, type SessionItem, type SessionThread } from "@codex-web/shared-types";
import { userMessageText } from "../features/session/user-message-navigation";
import { appUrl } from "../lib/app-base";
import { useAppStore } from "../state/store";
import { AgentMessage, MarkdownMessage } from "./AgentMessage";

// Read the same live text as Timeline, including turns outside the virtualized viewport.
function snapshot(thread: SessionThread, project: string) {
  const { deltas } = useAppStore.getState();
  const turns = thread.turns.map(turn => ({
    ...turn,
    items: turn.items.map((item): SessionItem => {
      const delta = deltas[item.id];
      if (!delta || turn.status !== "inProgress") return item;
      if (item.type === "agentMessage" || item.type === "plan") return { ...item, text: mergeStreamingText(item.text, delta) };
      if (item.type === "commandExecution") return { ...item, aggregatedOutput: mergeStreamingText(item.aggregatedOutput, delta) };
      if (item.type === "reasoning") return { ...item, summary: [...item.summary, delta] };
      return item;
    }),
  }));
  return { project, backend: sessionBackend(thread.id), exportedAt: new Date().toISOString(), thread: { ...thread, turns } };
}

type ExportData = ReturnType<typeof snapshot>;

function downloadJson(data: ExportData) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.download = `Side-Chat-${data.backend}-${data.exportedAt.slice(0, 19).replaceAll(":", "-")}Z.json`;
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function PrintMessage({ item, cwd, agent }: { item: SessionItem; cwd: string; agent: string }) {
  if (item.type === "userMessage") return <section>
    <h2>我</h2>
    <div className="agent-message-text"><MarkdownMessage text={userMessageText(item)} cwd={cwd} /></div>
    {item.content.map((part, index) => {
      const name = part.name ?? part.path?.split("/").at(-1);
      if (part.type === "mention") return <p key={index}>附件 · {name ?? "文件"}</p>;
      if (part.type !== "image" && part.type !== "localImage") return null;
      const src = part.displayUrl ?? part.url;
      return src ? <img key={index} src={appUrl(src)} alt={name ?? "图片"} /> : <p key={index}>{name ?? "图片"}</p>;
    })}
  </section>;
  if (item.type === "agentMessage") {
    const text = item.text || item.questions?.map(q => q.title).join("\n\n");
    if (!text) return null;
    return <section><h2>{agent}</h2><AgentMessage text={text} cwd={cwd} localImageUrls={item.localImageUrls}
      localPathUrls={item.localPathUrls} localPathKinds={item.localPathKinds} /></section>;
  }
  if (item.type === "plan") return <section><h2>计划</h2><div className="agent-message-text"><MarkdownMessage text={item.text} cwd={cwd} /></div></section>;
  if (item.type === "imageGeneration" && item.displayUrl) return <img src={appUrl(item.displayUrl)} alt="生成图片" />;
  return null;
}

function PrintTranscript({ data, onDone }: { data: ExportData; onDone(data: null): void }) {
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const images = [...root.current!.querySelectorAll("img")];
    let cancelled = false;
    const close = () => onDone(null);
    window.addEventListener("afterprint", close);
    const ready = images.map(image => {
      image.loading = "eager";
      return image.decode();
    });
    void Promise.allSettled([...ready, document.fonts.ready]).then(() => {
      if (!cancelled) window.print();
    });
    return () => {
      cancelled = true;
      window.removeEventListener("afterprint", close);
    };
  }, [onDone]);
  const agent = BACKEND_LABELS[data.backend];
  return createPortal(<article ref={root} className="side-chat-print">
    <header><h1>{data.project} / Side Chat</h1><time>{new Date(data.exportedAt).toLocaleString()}</time></header>
    {data.thread.turns.map(turn => <div key={turn.id}>
      {turn.items.map(item => <PrintMessage key={item.id} item={item} cwd={data.thread.cwd} agent={agent} />)}
      {turn.status !== "completed" && <p className="print-status">{{ inProgress: "导出时仍在进行", failed: "本轮失败", interrupted: "本轮已中断" }[turn.status]}</p>}
    </div>)}
  </article>, document.body);
}

export function SideChatExport({ thread, project }: { thread: SessionThread; project: string }) {
  const [printing, setPrinting] = useState<ExportData | null>(null);
  return <>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button className="header-button" aria-label="导出 Side Chat" data-tooltip="导出 Side Chat" disabled={!thread.turns.length || !!printing}>
          <DownloadSimple size={16} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal><DropdownMenu.Content className="menu-content" sideOffset={5} align="end">
        <DropdownMenu.Item className="menu-item" onSelect={() => downloadJson(snapshot(thread, project))}><FileCode size={15} />下载 JSON</DropdownMenu.Item>
        <DropdownMenu.Item className="menu-item" onSelect={() => setPrinting(snapshot(thread, project))}><FilePdf size={15} />打印 / 另存为 PDF</DropdownMenu.Item>
      </DropdownMenu.Content></DropdownMenu.Portal>
    </DropdownMenu.Root>
    {printing && <PrintTranscript data={printing} onDone={setPrinting} />}
  </>;
}
