import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, newClientRequestId } from "../lib/api";
import { upsertCachedSessionSummary } from "../features/session/session-summary-cache";
import { BACKEND_LABELS, resolveAgyModel, teamMemberName, type TeamMember, type SessionSummary, type BackendId, type ModelOption, type Project, type SessionSettings } from "@codex-web/shared-types";
import { modelDefaultsForBackend, preferredReasoningForModel, useComposerPreferences } from "../features/composer/composer-preferences";
import { type TeamModel, useTeamModel } from "../features/composer/team-model";
import { useBackendCatalog } from "../lib/backend-catalog";
import { SettingsSelect } from "./SettingsSelect";

function selection(backend: BackendId, models: ModelOption[], model: string | null, reasoning: string | null) {
  const agy = backend === "agy" ? resolveAgyModel(models, model, reasoning) : undefined;
  const option = agy?.model ?? (model ? models.find(m => m.model === model || m.id === model)
    : models.find(m => m.isDefault) ?? models[0]);
  const effort = agy?.reasoning ?? reasoning ?? option?.defaultReasoning ?? "";
  return { model: option?.model ?? model ?? "", reasoning: effort };
}

export function initialTeamModel(backend: BackendId, models: ModelOption[], project?: Project): TeamModel {
  const defaults = modelDefaultsForBackend(useComposerPreferences.getState(), backend);
  if (defaults.defaultModel || backend !== "codex") return selection(backend, models, defaults.defaultModel, defaults.defaultReasoning);
  const choice = selection(backend, models, project?.defaultModel ?? null, project?.defaultReasoning ?? null);
  const model = models.find(m => m.model === choice.model);
  return { ...choice, reasoning: project?.defaultReasoning ?? preferredReasoningForModel(model, backend) };
}

export function TeamModelFields({ backend, models, value, disabled, onChange, refresh }: {
  backend: BackendId; models: ModelOption[]; value: TeamModel; disabled: boolean; onChange(next: TeamModel): void;
  refresh?: () => void;
}) {
  const label = BACKEND_LABELS[backend];
  const model = models.find(m => m.model === value.model);
  const levels = model?.supportedReasoning ?? [];
  return <div className="team-model-fields">
    <SettingsSelect className="settings-dialog-select" variant="model" ariaLabel={`${label} 模型`} menuLabel={`${label} 模型`}
      value={value.model} placeholder="默认模型" disabled={disabled} onRefresh={refresh}
      options={models.map(m => ({ value: m.model, label: m.displayName, description: m.description, meta: m.isDefault ? "默认" : undefined }))}
      onValueChange={next => {
        const option = models.find(m => m.model === next);
        if (option && option !== model) onChange({ model: next, reasoning: preferredReasoningForModel(option, backend) });
      }} />
    {!!levels.length && <SettingsSelect className="settings-dialog-select" variant="reasoning" ariaLabel={`${label} 推理强度`} menuLabel="推理强度"
      value={value.reasoning} placeholder="推理强度" disabled={disabled || (levels.length === 1 && levels[0]?.effort === value.reasoning)}
      options={levels.map(r => ({ value: r.effort, label: r.effort === "default" ? "模型默认" : r.effort, description: r.description }))}
      onValueChange={reasoning => onChange({ ...value, reasoning })} />}
  </div>;
}

export function MemberModelSettings({ member, settings }: {
  member: TeamMember; settings: SessionSettings;
}) {
  const { backend, threadId } = member;
  const [name, setName] = useState(teamMemberName(member));
  const client = useQueryClient();
  const rename = useMutation({
    mutationFn: () => api<SessionSummary>(`/api/teams/members/${threadId}/name`, {
      method: "PATCH", body: JSON.stringify({ name: name.trim(), clientRequestId: newClientRequestId() }),
    }),
    onSuccess: team => upsertCachedSessionSummary(client, team),
  });
  const catalog = useBackendCatalog(backend);
  const save = useTeamModel(threadId);
  const models = catalog.data?.models ?? [];
  const error = save.error?.message ?? catalog.error?.message ?? catalog.data?.message;
  return <>
    <form className="team-rename" onSubmit={e => {
      e.preventDefault();
      if (name.trim() && name.trim() !== teamMemberName(member)) rename.mutate();
    }}>
      <input className="team-input" aria-label="群内名称" maxLength={200} value={name} disabled={rename.isPending}
        onChange={e => { setName(e.target.value); rename.reset(); }} />
      {name.trim() !== teamMemberName(member) && <button className="button secondary" disabled={!name.trim() || rename.isPending}>保存名称</button>}
    </form>
    {rename.error && <p className="dialog-error" role="alert">{rename.error.message}</p>}
    <div className="team-model-heading"><strong>{BACKEND_LABELS[backend]}</strong>
      <span role="status">{save.isPending ? "保存中…" : save.isSuccess ? "已保存，下轮生效" : "下轮生效"}</span>
    </div>
    <TeamModelFields backend={backend} models={models} value={selection(backend, models, settings.model, settings.reasoning)}
      disabled={save.isPending || catalog.isLoading} onChange={save.mutate} refresh={() => void catalog.refetch()} />
    {error && <p className="dialog-error" role="alert">{error}</p>}
  </>;
}
