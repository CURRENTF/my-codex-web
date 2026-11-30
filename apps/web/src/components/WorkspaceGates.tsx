import { useState, type FormEvent } from "react";
import { FolderOpen, LockKey, ShieldWarning, SpinnerGap, WarningCircle } from "@phosphor-icons/react";
import { authenticateWebUi } from "../lib/api";

export function AuthGate() {
  return <main className="blocking-page"><div className="blocking-panel"><div className="blocking-icon"><ShieldWarning size={28} weight="fill" /></div><h1>需要 Codex 登录</h1><p>请先在启动 Codex Web 所使用的 CODEX_HOME 中通过 CLI 完成登录，然后重新启动服务。</p><code>codex login</code><p className="blocking-note">Web UI 不读取或保存凭证。</p></div></main>;
}

export function ConnectionGate() {
  return <main className="blocking-page"><div className="blocking-panel"><div className="blocking-icon"><WarningCircle size={28} weight="fill" /></div><h1>Codex App Server 连接中断</h1><p>本地服务正在尝试重新连接。恢复后刷新此页面；若持续失败，请检查服务日志和 Codex CLI。</p></div></main>;
}

export function WebPasswordGate({ onAuthenticated }: { onAuthenticated(): Promise<void> }) {
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await authenticateWebUi(password);
      setPassword("");
      await onAuthenticated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "登录失败，请重试。");
    } finally {
      setSubmitting(false);
    }
  };
  return <main className="blocking-page password-page">
    <form className="blocking-panel password-panel" onSubmit={(event) => void submit(event)}>
      <div className="blocking-icon password-icon"><LockKey size={27} weight="fill" /></div>
      <div className="password-heading"><span>CODEX WEB</span><h1>进入工作区</h1></div>
      <p>此服务可执行本机项目任务。请输入访问密码继续。</p>
      <label className="password-field">
        <span>访问密码</span>
        <input autoFocus type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Password" />
      </label>
      {error && <p className="password-error" role="alert">{error}</p>}
      <button className="button primary password-submit" type="submit" disabled={!password || submitting}>
        {submitting ? <><SpinnerGap size={16} className="spinning" />正在验证</> : <>继续<LockKey size={15} /></>}
      </button>
      <p className="blocking-note">登录状态仅保存在当前浏览器的安全 Cookie 中。</p>
    </form>
  </main>;
}

export function EmptyWorkspace({ onAdd }: { onAdd(): void }) {
  return <main className="empty-workspace"><div className="empty-illustration"><FolderOpen size={34} /></div><h1>添加第一个 Project</h1><p>选择一个本地文件夹，Codex Web 会扫描启动服务所使用的 CODEX_HOME 中与该路径匹配的 Session。</p><button className="button primary large" onClick={onAdd}><FolderOpen size={17} />选择文件夹</button></main>;
}
