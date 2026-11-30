import { useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowRight, CheckCircle, Cpu, TerminalWindow, ArrowClockwise } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { BACKEND_IDS, BACKEND_LABELS, type BackendId, type BackendOption } from "@codex-web/shared-types";
import { useComposerPreferences } from "../features/composer/composer-preferences";
import { api } from "../lib/api";

export function NewSessionDialog({ projectName, onClose, onCreate }: {
  projectName: string;
  onClose(): void;
  onCreate(backend: BackendId, models: BackendOption["models"]): Promise<void>;
}) {
  const [backend, setBackend] = useState<BackendId>(() => useComposerPreferences.getState().defaultBackend);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const forceRefresh = useRef(false);
  const query = useQuery({
    queryKey: ["backends"],
    queryFn: () => {
      const refresh = forceRefresh.current;
      forceRefresh.current = false;
      return api<BackendOption[]>(refresh ? "/api/backends?refresh=1" : "/api/backends");
    },
    staleTime: 0,
  });
  const selected = query.data?.find((option) => option.id === backend);
  const create = async () => {
    if (!selected?.available || pending) return;
    setPending(true); setError(null);
    try { await onCreate(backend, selected.models); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "创建失败，请重试。"); }
    finally { setPending(false); }
  };
  return <Dialog.Root open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay" />
      <Dialog.Content className="dialog-content new-session-dialog">
        <div className="dialog-heading"><TerminalWindow size={19} /><Dialog.Title>新建对话</Dialog.Title></div>
        <Dialog.Description className="dialog-description">在 <strong>{projectName}</strong> 中选择本次对话的后端。</Dialog.Description>
        <fieldset className="backend-choices" disabled={pending}><legend>执行后端</legend>
          {BACKEND_IDS.map((id) => {
            const option = query.data?.find((item) => item.id === id);
            return <label key={id} className={`backend-choice ${backend === id ? "selected" : ""}`}>
              <input type="radio" name="session-backend" aria-label={BACKEND_LABELS[id]} value={id} checked={backend === id} onChange={() => { setBackend(id); setError(null); }} />
              <span className="backend-symbol" aria-hidden="true">{id === "codex" ? <TerminalWindow size={23} /> : <Cpu size={23} />}</span>
              <span className="backend-copy"><strong>{BACKEND_LABELS[id]}</strong><small>{id === "codex" ? "使用 Codex 的模型与会话能力" : id === "pi" ? "使用 pi 配置的模型与工具" : "使用 agy CLI 的模型与工具"}</small></span>
              <span className={`backend-choice-state${query.isFetching ? "" : option?.available ? " available" : " unavailable"}`}>{query.isFetching ? "检查中" : option?.available ? "可用" : "未就绪"}</span>
              <CheckCircle size={19} weight={backend === id ? "fill" : "regular"} className="backend-check" aria-hidden="true" />
            </label>;
          })}
        </fieldset>
        <div className="backend-detail" aria-live="polite">
          {query.isError ? <p role="alert">无法获取后端状态：{query.error.message}</p> : selected?.message ? <p>{selected.message}</p> : <p>{backend === "pi" ? "pi 当前使用 Full Access，可读写文件并执行命令。" : backend === "agy" ? "agy 自动接受文件编辑，命令保留原生权限检查；当前不支持 Web 审批。" : "继承当前的新对话默认设置。"}</p>}
          <span>已有对话保持原后端；不同后端可同时使用。</span>
        </div>
        {error && <p className="dialog-error" role="alert">{error}</p>}
        <div className="dialog-actions backend-dialog-actions">
          <button className="button secondary backend-refresh" disabled={query.isFetching || pending} onClick={() => { forceRefresh.current = true; void query.refetch(); }} aria-label="刷新后端状态"><ArrowClockwise size={15} className={query.isFetching ? "spinning" : undefined} />刷新状态</button>
          <Dialog.Close asChild><button className="button secondary" disabled={pending}>取消</button></Dialog.Close>
          <button className="button primary" disabled={pending || query.isFetching || !selected?.available} onClick={() => void create()}>{pending ? "正在创建" : `使用 ${BACKEND_LABELS[backend]} 创建`}<ArrowRight size={15} /></button>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
