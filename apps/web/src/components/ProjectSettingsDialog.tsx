import { useEffect, useMemo, useState } from "react";
import { GearSix } from "@phosphor-icons/react";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AccessMode, ModelOption, Project } from "@codex-web/shared-types";
import { api, newClientRequestId } from "../lib/api";
import { SettingsSelect } from "./SettingsSelect";
import { AccessModeSelect } from "./AccessModeSelect";

export function ProjectSettingsDialog({ project, models, onClose }: { project: Project | null; models: ModelOption[]; onClose(): void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [model, setModel] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [accessMode, setAccessMode] = useState<AccessMode>("fullAccess");
  useEffect(() => {
    if (!project) return;
    setName(project.name);
    setModel(project.defaultModel ?? "");
    setReasoning(project.defaultReasoning ?? "");
    setAccessMode(project.defaultAccessMode);
  }, [project]);
  const selectedModel = useMemo(() => models.find((item) => item.model === model || item.id === model), [model, models]);
  const modelOptions = useMemo(() => [
    { value: "", label: "App Server 默认", description: "新 Session 跟随 App Server 当前默认模型" },
    ...models.map((item) => ({ value: item.model, label: item.displayName, description: item.description, ...(item.isDefault ? { meta: "当前默认" } : {}) })),
  ], [models]);
  const reasoningOptions = useMemo(() => [
    { value: "", label: "系统默认", description: "跟随所选模型的默认 Reasoning" },
    ...(selectedModel?.supportedReasoning ?? []).map((item) => ({
      value: item.effort,
      label: item.effort ? item.effort[0]!.toLocaleUpperCase() + item.effort.slice(1) : "Reasoning",
      description: item.description,
      ...(item.effort === selectedModel?.defaultReasoning ? { meta: "模型默认" } : {}),
    })),
  ], [selectedModel]);
  useEffect(() => {
    if (selectedModel && reasoning && !selectedModel.supportedReasoning.some((item) => item.effort === reasoning)) setReasoning(selectedModel.defaultReasoning);
  }, [reasoning, selectedModel]);
  const save = useMutation({
    mutationFn: () => api<Project>(`/api/projects/${project!.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        name: name.trim(),
        defaultModel: model || null,
        defaultReasoning: reasoning || null,
        defaultAccessMode: accessMode,
        clientRequestId: newClientRequestId(),
      }),
    }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["projects"] });
      onClose();
    },
  });
  return <Dialog.Root open={!!project} onOpenChange={(open) => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay" />
      <Dialog.Content className="dialog-content project-settings-dialog" aria-describedby="project-settings-description">
        <div className="dialog-heading"><GearSix size={18} weight="fill" /><Dialog.Title>Project 设置</Dialog.Title></div>
        <Dialog.Description className="dialog-description" id="project-settings-description">新 Session 默认使用这些设置。普通 Fork 优先继承父 Session 当前设置。</Dialog.Description>
        <form onSubmit={(event) => { event.preventDefault(); if (name.trim() && !save.isPending) save.mutate(); }}>
          <label className="field-label">显示名称<input value={name} maxLength={100} onChange={(event) => setName(event.target.value)} /></label>
          <div className="settings-grid">
            <label className="field-label">默认模型<SettingsSelect className="settings-dialog-select" variant="model" ariaLabel="默认模型" menuLabel="默认模型" value={model} options={modelOptions} placeholder="App Server 默认" onValueChange={(next) => { setModel(next); const option = models.find((item) => item.model === next || item.id === next); setReasoning(option?.supportedReasoning.find((item) => item.effort === "high")?.effort ?? option?.defaultReasoning ?? ""); }} /></label>
            <label className="field-label">默认 Reasoning<SettingsSelect className="settings-dialog-select" variant="reasoning" ariaLabel="默认 Reasoning" menuLabel="默认 Reasoning" value={reasoning} options={reasoningOptions} placeholder="系统默认" onValueChange={setReasoning} /></label>
          </div>
          <label className="field-label">默认权限<AccessModeSelect className="settings-dialog-select" ariaLabel="默认权限" value={accessMode} onValueChange={setAccessMode} /></label>
          {save.isError && <p className="dialog-error">{save.error.message}</p>}
          <div className="dialog-actions"><Dialog.Close asChild><button className="button secondary" type="button" disabled={save.isPending}>取消</button></Dialog.Close><button className="button primary" type="submit" disabled={!name.trim() || save.isPending}>{save.isPending ? "正在保存" : "保存设置"}</button></div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
