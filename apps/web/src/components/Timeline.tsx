import { ErrorTime } from "./ErrorNotice";
import { appUrl } from "../lib/app-base";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowSquareOut, CaretRight, Chats, Check, CheckCircle, Clipboard, Code, DownloadSimple, File as FileIcon, FileCode, GitFork, ImageSquare, SpinnerGap, TerminalWindow, WarningCircle, Wrench, X, XCircle } from "@phosphor-icons/react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { BACKEND_LABELS, mergeStreamingText, type SessionSummary } from "@codex-web/shared-types";
import type { CodexItem, CodexTurn } from "../lib/api";
import { useEventCallback } from "../lib/use-event-callback";
import { commandOutputText, commandResultDisplay } from "../features/session/command-output";
import { useComposerPreferences } from "../features/composer/composer-preferences";
import { forkBoundaryForTurn } from "../features/session/fork-boundary";
import { useAppStore, type OptimisticUserMessage } from "../state/store";
import { formatTurnCompletedAt, formatTurnDuration, timelineBlocks, unconfirmedOptimisticUserMessages, type ActivityItem, type TimelineBlock } from "../features/session/timeline-presentation";
import { userMessageTargets, userMessageText, type UserMessageTarget } from "../features/session/user-message-navigation";
import { AgentMessage, MessageContent } from "./AgentMessage";
import { memberTone, TeamMemberMark } from "./TeamMemberMark";
import { UserMessageRail } from "./UserMessageRail";

function TurnCopyButton({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [state]);
  return <button type="button" data-state={state} onClick={() => {
    void navigator.clipboard.writeText(text).then(() => setState("copied"), () => setState("error"));
  }}>
    {state === "copied" ? <Check size={13} /> : state === "error" ? <WarningCircle size={13} /> : <Clipboard size={13} />}
    {state === "copied" ? "已复制" : state === "error" ? "复制失败" : "复制"}
  </button>;
}

function classifyDiffLines(diff: string) {
  let inHunk = false;
  return diff.split("\n").map((line) => {
    if (line.startsWith("diff ")) {
      inHunk = false;
      return { line, kind: "meta" };
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      return { line, kind: "hunk" };
    }
    if (!inHunk && (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("index "))) return { line, kind: "meta" };
    if (line.startsWith("+")) return { line, kind: "add" };
    if (line.startsWith("-")) return { line, kind: "del" };
    return { line, kind: "context" };
  });
}

function DiffLines({ diff }: { diff?: string }) {
  if (!diff) return <>没有可显示的 Diff</>;
  return <>{classifyDiffLines(diff).map(({ line, kind }, index) => <span key={index} className={`diff-line ${kind}`}>{line || " "}</span>)}</>;
}

interface DisplayAttachment { key: string; kind: "image" | "file"; name: string; url?: string; detail?: string }

function AttachmentList({ attachments }: { attachments: DisplayAttachment[] }) {
  if (!attachments.length) return null;
  const images = attachments.filter((attachment) => attachment.kind === "image" && attachment.url);
  const files = attachments.filter((attachment) => attachment.kind === "file");
  return <>
    {images.length > 0 && <div className="message-image-grid">{images.map((attachment) => <a href={appUrl(attachment.url!)} target="_blank" rel="noreferrer" key={attachment.key} data-tooltip={`打开 ${attachment.name}`}><img src={appUrl(attachment.url!)} alt={attachment.name} loading="lazy" referrerPolicy="no-referrer" /></a>)}</div>}
    {files.length > 0 && <div className="message-file-list">{files.map((attachment) => attachment.url
      ? <a href={appUrl(attachment.url)} download key={attachment.key}><FileIcon size={17} /><span><strong>{attachment.name}</strong>{attachment.detail && <small>{attachment.detail}</small>}</span><DownloadSimple size={15} /></a>
      : <span className="message-file" key={attachment.key} data-tooltip={attachment.detail}><FileIcon size={17} /><strong>{attachment.name}</strong></span>)}</div>}
  </>;
}

function UserMessageCopy({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copying" | "copied" | "error">("idle");
  useEffect(() => {
    if (state !== "copied") return;
    const timer = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [state]);
  const label = state === "copied" ? "已复制" : state === "error" ? "复制失败，点击重试" : "复制用户消息";
  return <button type="button" className="user-message-copy" data-state={state} aria-label="复制用户消息" data-tooltip={label} aria-busy={state === "copying"} onClick={() => {
    if (state === "copying") return;
    setState("copying");
    void (async () => {
      try { await navigator.clipboard.writeText(text); setState("copied"); }
      catch { setState("error"); }
    })();
  }}>
    {state === "copied" ? <Check size={15} /> : state === "error" ? <WarningCircle size={15} /> : <Clipboard size={15} />}
    <span className="visually-hidden" role="status">{state === "copied" || state === "error" ? label : ""}</span>
  </button>;
}

function UserMessage({ item, cwd }: { item: Extract<CodexItem, { type: "userMessage" }>; cwd: string }) {
  const text = userMessageText(item);
  if (item.teamSource?.kind === "member") {
    const { name, memberIndex } = item.teamSource;
    return <details className="team-relay" data-member-tone={memberIndex !== undefined ? memberTone(memberIndex) : undefined}>
      <summary><CaretRight size={13} />{memberIndex !== undefined && <TeamMemberMark index={memberIndex} />}
        <strong data-tooltip={name}>来自 {name}</strong><span className="team-relay-preview">{text}</span></summary>
      <AgentMessage text={text} cwd={cwd} />
    </details>;
  }
  const attachments = item.content.flatMap<DisplayAttachment>((part, index) => {
    if (part.type === "image" || part.type === "localImage") {
      return [{ key: `${part.type}-${index}`, kind: "image", name: part.name ?? part.path?.split("/").at(-1) ?? "图片", url: part.displayUrl ?? part.url }];
    }
    if (part.type === "mention" && part.path) {
      return [{ key: `mention-${index}`, kind: "file", name: part.name ?? part.path.split("/").at(-1) ?? "附件", url: part.downloadUrl }];
    }
    return [];
  });
  return <div className={`user-message ${text ? "has-copy" : ""}`} data-user-message-id={item.id}>{text && <UserMessageCopy text={text} />}<div className={attachments.length ? "message-with-attachments" : undefined}>{text && <div className="user-message-text"><MessageContent text={text} cwd={cwd} /></div>}<AttachmentList attachments={attachments} /></div></div>;
}
function diffStats(diff = ""): { additions: number; deletions: number } {
  let additions = 0; let deletions = 0;
  for (const { kind } of classifyDiffLines(diff)) {
    if (kind === "add") additions += 1;
    if (kind === "del") deletions += 1;
  }
  return { additions, deletions };
}

function CommandCard({ item, liveDelta, turnStatus }: { item: Extract<CodexItem, { type: "commandExecution" }>; liveDelta?: string; turnStatus: CodexTurn["status"] }) {
  const [open, setOpen] = useState(false); const output = commandOutputText(item.aggregatedOutput, liveDelta, open); const result = commandResultDisplay(item.status, item.exitCode, turnStatus);
  return <div className="tool-card"><button type="button" className="tool-card-header" aria-expanded={open} onClick={() => setOpen(!open)}><CaretRight className={`tool-caret ${open ? "open" : ""}`} size={13} weight="bold" /><TerminalWindow size={16} /><span className="tool-title">{item.command}</span><span className={`tool-result ${result.tone}`}>{result.label}</span></button>
    <div className="tool-subline"><code>{item.cwd}</code>{item.durationMs !== null && <span>{(item.durationMs / 1_000).toFixed(1)}s</span>}</div>
    {output && <pre className={`command-output ${open ? "" : "preview"}`}>{output}</pre>}
  </div>;
}

function FileCard({ item, onOpenDiff }: { item: Extract<CodexItem, { type: "fileChange" }>; onOpenDiff(change: { path: string; kind: string; diff?: string }): void }) {
  const changes = item.changes.map((change) => ({ change, ...diffStats(change.diff) }));
  const total = changes.reduce((result, { additions, deletions }) => ({ additions: result.additions + additions, deletions: result.deletions + deletions }), { additions: 0, deletions: 0 });
  return <div className="tool-card"><div className="tool-card-header static"><FileCode size={16} /><span className="tool-title">修改文件 {item.changes.length}</span><span className="tool-result ok"><b>+{total.additions}</b> <i>−{total.deletions}</i></span></div>
    <div className="file-list">{changes.map(({ change, additions, deletions }) => <button key={change.path} onClick={() => onOpenDiff(change)}><code>{change.path}</code><span>{change.kind}</span><small><b>+{additions}</b> <i>−{deletions}</i></small></button>)}</div>
  </div>;
}

function ToolCard({ title, status, details, icon = <Code size={16} /> }: { title: string; status: string; details?: string; icon?: ReactNode }) {
  if (!details) return <div className="tool-card compact"><div className="tool-card-header static">{icon}<span className="tool-title">{title}</span><span className="tool-result">{status}</span></div></div>;
  return <details className="tool-card compact expandable"><summary className="tool-card-header"><CaretRight className="tool-caret" size={13} weight="bold" />{icon}<span className="tool-title">{title}</span><span className="tool-result">{status}</span></summary><pre className="tool-details">{details}</pre></details>;
}

function ToolImage({ item }: { item: Extract<CodexItem, { type: "imageView" | "imageGeneration" }> }) {
  const path = item.type === "imageView" ? item.path : item.savedPath;
  const title = item.type === "imageView" ? "查看图片" : "生成图片";
  if (!item.displayUrl) return <ToolCard title={path ? `${title} / ${path}` : title} status={item.type === "imageView" ? "completed" : item.status} details={item.type === "imageGeneration" ? item.result : undefined} icon={<ImageSquare size={16} />} />;
  const url = appUrl(item.displayUrl);
  return <figure className="tool-image-card"><a href={url} target="_blank" rel="noreferrer"><img src={url} alt={path?.split("/").at(-1) ?? title} loading="lazy" /></a><figcaption><ImageSquare size={15} /><span><strong>{title}</strong>{path && <code data-tooltip={path}>{path}</code>}</span><a href={url} target="_blank" rel="noreferrer" aria-label="打开原图"><ArrowSquareOut size={15} /></a></figcaption></figure>;
}

function NativeNotice({ item }: { item: Extract<CodexItem, { type: "nativeMessage" }> }) {
  const label = { info: "通知", warning: "警告", error: "错误", unknown: "原生消息" }[item.level];
  return <section className={`native-notice ${item.level}`}>
    <header><strong>{label}</strong><span>{BACKEND_LABELS[item.source]} · {item.nativeType}</span></header>
    {item.text && <p>{item.text}</p>}
    <details>
      <summary>原始数据</summary>
      <TurnCopyButton text={item.details} />
      <pre>{item.details}</pre>
    </details>
  </section>;
}

const Item = memo(function Item({ item, turnStatus, onOpenDiff, cwd, grouped = false }: { item: CodexItem; turnStatus: CodexTurn["status"]; onOpenDiff(change: { path: string; kind: string; diff?: string }): void; cwd: string; grouped?: boolean }) {
  const delta = useAppStore((state) => item.id ? state.deltas[item.id] : undefined);
  if (item.type === "nativeMessage") return <NativeNotice item={item} />;
  if (item.type === "userMessage") return <UserMessage item={item} cwd={cwd} />;
  if (item.type === "agentMessage" && item.delivery === "async" && item.questions?.length) return <AgentMessage text={item.text || item.questions.map((question) => question.title).join("\n\n")} cwd={cwd} />;
  if (item.type === "agentMessage") return <AgentMessage text={mergeStreamingText(item.text, delta)} cwd={cwd} localImageUrls={item.localImageUrls} localPathUrls={item.localPathUrls} localPathKinds={item.localPathKinds} />;
  if (item.type === "reasoning") {
    const content = <div className="summary-content">{[...item.summary, ...(delta ? [delta] : [])].map((text, index) => <p key={index}>{text}</p>)}</div>;
    if (grouped) return <section className="activity-reasoning"><div className="activity-reasoning-label"><Wrench size={14} />思考摘要</div>{content}</section>;
    return <details className="summary-card"><summary><CaretRight className="summary-caret" size={13} weight="bold" /><Wrench size={15} />思考与执行摘要</summary>{content}</details>;
  }
  if (item.type === "plan") return <details className="summary-card"><summary><CaretRight className="summary-caret" size={13} weight="bold" /><CheckCircle size={15} />Plan</summary><pre className="plan-text">{item.text}{delta ?? ""}</pre></details>;
  if (item.type === "commandExecution") return <CommandCard item={item} liveDelta={delta} turnStatus={turnStatus} />;
  if (item.type === "fileChange") return <FileCard item={item} onOpenDiff={onOpenDiff} />;
  if (item.type === "mcpToolCall") return <ToolCard title={`${item.server} / ${item.tool}`} status={item.status} details={item.details} />;
  if (item.type === "imageView" || item.type === "imageGeneration") return <ToolImage item={item} />;
  if (item.type === "genericToolCall") return <ToolCard title={item.title} status={item.status} details={item.details} />;
  return null;
});

function ActivityGroup({ items, turnStatus, onOpenDiff, cwd }: { items: ActivityItem[]; turnStatus: CodexTurn["status"]; onOpenDiff(change: { path: string; kind: string; diff?: string }): void; cwd: string }) {
  // An active turn can already contain hundreds of finished tools. Only mount
  // running tools until the first expansion, then preserve the cards' state.
  const [opened, setOpened] = useState(false);
  const cards = opened ? items : turnStatus === "inProgress"
    ? items.filter(item => "status" in item && item.status === "inProgress")
    : [];
  return <details className="activity-group" onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
    <summary><Wrench size={15} /><span className="activity-title">思考与执行</span><span className="activity-count">{items.length} 项</span><CaretRight className="activity-caret" size={12} weight="bold" /></summary>
    {cards.length > 0 && <div className="activity-group-content">{cards.map((item) => <Item key={item.id} item={item} turnStatus={turnStatus} onOpenDiff={onOpenDiff} cwd={cwd} grouped />)}</div>}
  </details>;
}

function TurnErrorGroup({ errors, status, positionKnown, hasLaterItems }: { errors: NonNullable<CodexTurn["errors"]>; status: CodexTurn["status"]; positionKnown: boolean; hasLaterItems: boolean }) {
  const latest = errors.at(-1)!;
  const firstTime = errors.find((error) => error.occurredAt != null)?.occurredAt;
  const lastTime = errors.findLast((error) => error.occurredAt != null)?.occurredAt;
  const state = status === "completed" ? "已恢复"
    : status === "interrupted" ? "已中断"
    : status === "failed" ? "本轮失败"
    : !latest.willRetry ? "执行失败"
    : hasLaterItems ? "后续有进展"
    : positionKnown ? "正在重试" : "重试记录";
  return <details className={`turn-error-card ${latest.willRetry ? "retrying" : "terminal"}`} aria-label="本轮错误记录">
    <summary className="turn-error-summary">
      <WarningCircle size={15} weight="fill" aria-hidden="true" />
      <strong data-tooltip={latest.message}>{latest.message}</strong>
      {errors.length > 1 && <span className="turn-error-count">{errors.length} 次</span>}
      <span className="turn-error-state">{state}</span>
      <span className="turn-error-time"><ErrorTime timestamp={firstTime} compact />{firstTime != null && lastTime != null && Math.floor(firstTime / 1000) !== Math.floor(lastTime / 1000) && <> – <ErrorTime timestamp={lastTime} compact /></>}</span>
      {!positionKnown && <small className="turn-error-unlocated" data-tooltip="旧记录未保存错误发生位置，暂列于本轮末尾">位置未知</small>}
      <CaretRight className="turn-error-caret" size={13} />
    </summary>
    <ol className="turn-error-records">{errors.map((error, index) => <li key={index}>
      <div className="turn-error-record-heading"><ErrorTime timestamp={error.occurredAt} /><span>{error.willRetry ? "重试记录" : "错误记录"}</span></div>
      <p>{error.message}</p>
      {(error.code || error.httpStatusCode != null) && <div className="turn-error-meta">{error.code && <code>{error.code}</code>}{error.httpStatusCode != null && <code>HTTP {error.httpStatusCode}</code>}</div>}
      {error.additionalDetails && <pre>{error.additionalDetails}</pre>}
    </li>)}</ol>
  </details>;
}

const EMPTY_OPTIMISTIC_MESSAGES: OptimisticUserMessage[] = [];

type RetryMessage = (message: OptimisticUserMessage) => void;

const virtualComponents = { Footer: ({ context }: { context: ReactNode }) => context };

function OptimisticMessages({ messages, cwd, onRetry }: { messages: OptimisticUserMessage[]; cwd: string; onRetry?: RetryMessage }) {
  if (!messages.length) return null;
  return <section className="turn-block optimistic-message-block" aria-live="polite">{messages.map((message) => {
    const label = message.state === "sending" ? "发送中" : message.state === "uncertain" ? "正在确认" : "排队中";
    return <div className={`pending-user-message ${message.text ? "has-copy" : ""}`} data-state={message.state} data-client-user-message-id={message.clientUserMessageId} data-user-message-id={`optimistic:${message.clientUserMessageId}`} key={message.clientUserMessageId}>
      <span className="pending-user-actions">
        {message.state === "failed" ? <button type="button" className="user-message-retry" aria-label="发送失败，点击重试"
          data-tooltip={message.error ? `发送失败，点击重试：${message.error}` : "发送失败，点击重试"}
          disabled={!onRetry} onClick={() => onRetry?.(message)}><WarningCircle size={19} weight="fill" /></button>
          : <span className="pending-user-status"><SpinnerGap className="spinning" size={12} />{label}</span>}
        {message.text && <UserMessageCopy text={message.text} />}
      </span>
      <div className={message.attachments?.length ? "message-with-attachments" : undefined}>{message.text && <div className="pending-user-text"><MessageContent text={message.text} cwd={cwd} /></div>}<AttachmentList attachments={(message.attachments ?? []).map((attachment) => ({ key: attachment.id, kind: attachment.kind, name: attachment.name, url: attachment.kind === "image" ? attachment.url : `${attachment.url}?download=1`, detail: `${Math.ceil(attachment.size / 1_024)} KiB` }))} />
      </div>
    </div>;
  })}</section>;
}

const TurnBlock = memo(function TurnBlock({ block, previousTurnId, canFork, onFork, onSideChat, onOpenDiff, cwd }: { block: TimelineBlock; previousTurnId: string | null; canFork: boolean; onFork(turnId: string | null, position: "before" | "after", sourceTurnId: string): void; onSideChat(turnId: string): void; onOpenDiff(change: { path: string; kind: string; diff?: string }): void; cwd: string }) {
  const { turn, entries, offset, last, lastItemIndex } = block;
  const showFooter = last && turn.status !== "inProgress";
  const finalMessage = showFooter && turn.items.findLast((item) => item.type === "agentMessage");
  const duration = formatTurnDuration(turn.durationMs);
  const completedAt = formatTurnCompletedAt(turn.completedAt);
  const outcome = turn.status === "interrupted" ? "已中断"
    : turn.status === "failed" ? "执行失败"
    : duration ? `已处理 ${duration}` : "处理完成";
  const outcomeTime = turn.status === "interrupted" ? "中断于" : turn.status === "failed" ? "结束于" : "完成于";
  return <section className="turn-block" data-continuation={offset > 0 || undefined} data-continues={!last || undefined}>{entries.map((entry, index) => entry.kind === "error"
    ? <TurnErrorGroup key={entry.key} errors={entry.errors} status={turn.status} positionKnown={entry.positionKnown} hasLaterItems={offset + index < lastItemIndex} />
    : entry.kind === "activity"
    ? <ActivityGroup key={`activity-${entry.items[0]?.id ?? index}`} items={entry.items} turnStatus={turn.status} onOpenDiff={onOpenDiff} cwd={cwd} />
    : <Item key={entry.item.id ?? `${turn.id}-${index}`} item={entry.item} turnStatus={turn.status} onOpenDiff={onOpenDiff} cwd={cwd} />)}
    {showFooter && <footer className="turn-footer"><span className="turn-outcome">{turn.status === "completed" ? <Check size={13} /> : <XCircle size={13} />}{outcome}{completedAt && <span className="turn-completed-at">· {outcomeTime} {completedAt}</span>}</span>{finalMessage && <TurnCopyButton text={finalMessage.text} />}{canFork && <><button onClick={() => onFork(turn.id, "after", turn.id)}><GitFork size={13} />从此轮之后 Fork</button><button onClick={() => onFork(previousTurnId, "before", turn.id)}><GitFork size={13} />从此问题之前 Fork</button><button onClick={() => onSideChat(turn.id)}>从此处 Side Chat</button></>}</footer>}
  </section>;
});

export function Timeline({ threadId, sideChat, onRetry, turns, canFork = true, cwd, onFork, onSideChat, emptyActions, sessions, onOpenThread }: { sideChat?: boolean; onRetry?: RetryMessage; sessions?: SessionSummary[]; onOpenThread?(threadId: string): void; threadId: string; turns: CodexTurn[]; canFork?: boolean; cwd: string; onFork(turnId: string | null, position: "before" | "after", sourceTurnId: string): void; onSideChat(turnId: string): void; emptyActions?: ReactNode }) {
  const showUserMessageRail = useComposerPreferences((state) => state.showUserMessageRail);
  const staticTimeline = useRef<HTMLDivElement>(null);
  const virtualTimeline = useRef<VirtuosoHandle>(null);
  const timelineShell = useRef<HTMLDivElement>(null);
  const navigationFrame = useRef<number | null>(null);
  const navigationRequest = useRef(0);
  const startedStatic = useRef(false);
  const rows = useMemo(() => turns.flatMap((turn, turnIndex) =>
    timelineBlocks(turn).map(block => ({ block, turnIndex }))), [turns]);
  const needsVirtual = useRef(false);
  needsVirtual.current = turns.length > 40 || rows.length > turns.length;
  const [canVirtualize, setCanVirtualize] = useState(false);
  const [selectedDiff, setSelectedDiff] = useState<{ path: string; kind: string; diff?: string } | null>(null);
  const optimisticMessages = useAppStore((state) => state.optimisticUserMessages[threadId] ?? EMPTY_OPTIMISTIC_MESSAGES);
  const fork = useEventCallback(onFork);
  const openSideChat = useEventCallback(onSideChat);
  const visibleOptimisticMessages = useMemo(() => optimisticMessages.length
    ? unconfirmedOptimisticUserMessages(turns, optimisticMessages) : EMPTY_OPTIMISTIC_MESSAGES, [turns, optimisticMessages]);
  const messageTargets = useMemo(() => userMessageTargets(turns, visibleOptimisticMessages), [turns, visibleOptimisticMessages]);
  const question = messageTargets.findLast(target => target.teamQuestion);
  // Defer the static-to-virtual switch until the reader returns to the bottom.
  const useStaticTimeline = !needsVirtual.current || (startedStatic.current && !canVirtualize);
  const hasContent = turns.length > 0 || visibleOptimisticMessages.length > 0;
  useEffect(() => {
    if (useStaticTimeline) return;
    const scroller = timelineShell.current?.querySelector(".timeline");
    if (!scroller) return;
    // Streaming text grows an existing row without changing the list length.
    // Let Virtuoso follow that resize only if the reader was at the bottom.
    const observer = new MutationObserver(changes => {
      if (changes.some(({ target }) => (target instanceof Element ? target : target.parentElement)?.closest(".agent-message, .command-output"))) {
        virtualTimeline.current?.autoscrollToBottom();
      }
    });
    observer.observe(scroller, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [useStaticTimeline]);
  useEffect(() => {
    if (!useStaticTimeline || !staticTimeline.current) return;
    const scroller = staticTimeline.current;
    startedStatic.current = true;
    let stickToBottom = true;
    let width = scroller.clientWidth;
    let height = scroller.clientHeight;
    const updateStickiness = () => {
      // Scroll anchoring can fire before ResizeObserver during a reflow.
      if (scroller.clientWidth !== width || scroller.clientHeight !== height) return;
      const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - height;
      if (distanceFromBottom > 24) stickToBottom = false;
      else if (distanceFromBottom <= 2) {
        stickToBottom = true;
        if (needsVirtual.current) setCanVirtualize(true);
      }
    };
    const stopFollowingOnWheelUp = (event: WheelEvent) => { if (event.deltaY < 0) stickToBottom = false; };
    const stopFollowingOnTouch = () => { stickToBottom = false; };
    const follow = () => {
      if (!stickToBottom) return;
      scroller.scrollTop = scroller.scrollHeight;
      if (needsVirtual.current) setCanVirtualize(true);
    };
    scroller.scrollTop = scroller.scrollHeight;
    scroller.addEventListener("scroll", updateStickiness, { passive: true });
    scroller.addEventListener("wheel", stopFollowingOnWheelUp, { passive: true });
    scroller.addEventListener("touchstart", stopFollowingOnTouch, { passive: true });
    const observer = new MutationObserver((changes) => {
      // Opening a historical group inserts its cards directly under <details>.
      // Keep the summary in view instead of following that insertion to the end.
      if (changes.every(({ target }) => target instanceof HTMLElement && target.matches(".activity-group"))) return;
      follow();
    });
    observer.observe(scroller, { childList: true, subtree: true, characterData: true });
    // Opening a split pane rewraps the messages without changing the DOM.
    const viewport = new ResizeObserver(() => {
      width = scroller.clientWidth;
      height = scroller.clientHeight;
      follow();
    });
    viewport.observe(scroller);
    return () => {
      viewport.disconnect();
      observer.disconnect();
      scroller.removeEventListener("scroll", updateStickiness);
      scroller.removeEventListener("wheel", stopFollowingOnWheelUp);
      scroller.removeEventListener("touchstart", stopFollowingOnTouch);
    };
  }, [useStaticTimeline, hasContent]);
  useEffect(() => () => { if (navigationFrame.current !== null) cancelAnimationFrame(navigationFrame.current); }, []);
  const scrollToMessage = (target: UserMessageTarget) => {
    const request = ++navigationRequest.current;
    if (navigationFrame.current !== null) cancelAnimationFrame(navigationFrame.current);
    const locate = () => {
      const scroller = useStaticTimeline ? staticTimeline.current : timelineShell.current?.querySelector<HTMLElement>(".timeline");
      const message = [...(scroller?.querySelectorAll<HTMLElement>("[data-user-message-id]") ?? [])].find((element) => element.dataset.userMessageId === target.key);
      if (!scroller || !message) return false;
      scroller.scrollTo({ top: scroller.scrollTop + message.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16, behavior: "auto" });
      return true;
    };
    if (useStaticTimeline) { locate(); return; }
    const rowIndex = target.optimistic ? -1 : rows.findIndex(({ turnIndex, block }) =>
      turnIndex === target.turnIndex && block.entries.some(entry => entry.kind === "item" && entry.item.id === target.key));
    if (!target.optimistic && rowIndex < 0) return;
    let stableFrames = 0;
    const findRenderedMessage = (remaining: number) => {
      if (request !== navigationRequest.current) return;
      // Virtuoso can revise estimated heights after the target first mounts.
      // Recheck alignment until it survives several measurement frames.
      const scroller = timelineShell.current?.querySelector<HTMLElement>(".timeline");
      const before = scroller?.scrollTop;
      const found = locate();
      stableFrames = found && Math.abs((scroller?.scrollTop ?? 0) - (before ?? 0)) < 1 ? stableFrames + 1 : 0;
      if (stableFrames >= 4 || remaining === 0) { navigationFrame.current = null; return; }
      if (!found && remaining % 4 === 0) {
        if (target.optimistic) virtualTimeline.current?.scrollTo({ top: Number.MAX_SAFE_INTEGER, behavior: "auto" });
        else virtualTimeline.current?.scrollToIndex({ index: rowIndex, align: "start", behavior: "auto" });
      }
      navigationFrame.current = requestAnimationFrame(() => findRenderedMessage(remaining - 1));
    };
    if (target.optimistic) virtualTimeline.current?.scrollTo({ top: Number.MAX_SAFE_INTEGER, behavior: "auto" });
    else virtualTimeline.current?.scrollToIndex({ index: rowIndex, align: "start", behavior: "auto" });
    navigationFrame.current = requestAnimationFrame(() => findRenderedMessage(32));
  };
  const empty = sideChat
    ? <div className="timeline-empty side-chat-empty"><Chats size={32} weight="duotone" /><h2>想追问什么？</h2></div>
    : <div className="timeline-empty"><div className="empty-mark"><TerminalWindow size={26} /></div><h2>准备开始</h2><p>描述要在这个 Project 中完成的任务。</p>{emptyActions}</div>;
  const footer = <>
    <OptimisticMessages onRetry={onRetry} messages={visibleOptimisticMessages} cwd={cwd} />
    <div className="timeline-end" aria-hidden="true" />
  </>;
  const renderTurn = ({ block, turnIndex }: typeof rows[number]) => {
    const boundary = forkBoundaryForTurn(turns, turnIndex);
    return <TurnBlock key={`${block.turn.id}-${block.offset}`} block={block} previousTurnId={boundary.previousCompletedTurnId} canFork={canFork && boundary.canFork}
      onFork={fork} onSideChat={openSideChat} onOpenDiff={setSelectedDiff} cwd={cwd} />;
  };
  const timeline = !hasContent ? empty : useStaticTimeline
    ? <div ref={staticTimeline} className="timeline timeline-static">{rows.map(renderTurn)}{footer}</div>
    : <Virtuoso ref={virtualTimeline} className="timeline" data={rows} followOutput="auto"
        initialTopMostItemIndex={{ index: "LAST", align: "end" }} increaseViewportBy={320}
        defaultItemHeight={rows.length > turns.length ? 540 : undefined}
        components={virtualComponents} context={footer} itemContent={(_, row) => renderTurn(row)} />;
  return <>
    {question && <button className="team-question" onClick={() => scrollToMessage(question)} aria-label="定位我的最新消息">
      <strong>我</strong><span>{question.preview}</span><CaretRight size={13} />
    </button>}
    <div ref={timelineShell} className={`timeline-shell ${selectedDiff ? "with-diff" : ""}`}>{timeline}{showUserMessageRail && <UserMessageRail threadId={threadId} sessions={sessions} turns={turns} onOpenThread={onOpenThread} targets={messageTargets} virtual={!useStaticTimeline} onNavigate={scrollToMessage} />}{selectedDiff && <aside className="diff-panel"><header><div><strong>{selectedDiff.path}</strong><span>{selectedDiff.kind}</span></div><button onClick={() => setSelectedDiff(null)} aria-label="关闭 Diff"><X size={16} /></button></header><pre className="diff-output"><DiffLines diff={selectedDiff.diff} /></pre></aside>}</div>
  </>;
}
