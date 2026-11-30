import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { ModelOption, SkillOption } from "@codex-web/shared-types";
import {
  commandArgumentSuggestions, composerTrigger, isCompletedSkillTrigger,
  slashArgumentTrigger, slashCommands, type CompletedSkillMention,
} from "../features/composer/composer-commands";

type MenuOption = { key: string; value: string; label: string; description?: string; meta?: string };
type MenuState = { kind: "command" | "skill" | "argument"; options: MenuOption[]; title: string; hint: string };

export function useComposerMenu({
  draft, threadId, setDraft, textarea, models, selectedModel, running, skills, supportsCommand,
}: {
  draft: string;
  threadId: string;
  setDraft(threadId: string, draft: string): void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  models: ModelOption[];
  selectedModel: ModelOption | undefined;
  running: boolean;
  skills: { data?: SkillOption[]; isLoading: boolean };
  supportsCommand(name: string): boolean;
}) {
  const suggestionList = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState(0);
  const [menuIndex, setMenuIndex] = useState(0); const [dismissedMenuDraft, setDismissedMenuDraft] = useState<string | null>(null);
  const [completedSkillMention, setCompletedSkillMention] = useState<CompletedSkillMention | null>(null);
  const resetMenu = useCallback(() => {
    setDismissedMenuDraft(null);
    setCompletedSkillMention(null);
    setCursor(0);
  }, []);

  const trigger = composerTrigger(draft, cursor);
  const argumentTrigger = slashArgumentTrigger(draft);
  const menu = useMemo<MenuState | null>(() => {
    if (dismissedMenuDraft === draft) return null;
    if (isCompletedSkillTrigger(draft, cursor, trigger, completedSkillMention)) return null;
    if (argumentTrigger) {
      const supplied = argumentTrigger.command === "model"
        ? models.map((item) => ({ value: item.model, label: item.displayName }))
        : argumentTrigger.command === "reasoning"
          ? (selectedModel?.supportedReasoning ?? []).map((item) => ({ value: item.effort, label: item.effort }))
          : [];
      const options = commandArgumentSuggestions(argumentTrigger.command, argumentTrigger.query, supplied).map((option) => ({ key: `${argumentTrigger.command}:${option.value}`, value: option.value, label: option.label }));
      return { kind: "argument", options, title: `/${argumentTrigger.command}`, hint: "Enter 选择 · Esc 关闭" };
    }
    if (trigger?.kind === "command") {
      const query = trigger.query.toLocaleLowerCase();
      const options = slashCommands.filter((command) => supportsCommand(command.name) && (!query || command.name.includes(query) || command.description.toLocaleLowerCase().includes(query))).map((command) => ({ key: command.name, value: command.name, label: `/${command.name}`, description: command.description, meta: command.usage }));
      return { kind: "command", options, title: "Slash 命令", hint: running ? "Enter 补全 · Tab 将完整命令排到下一轮" : "Enter 补全 · Esc 关闭" };
    }
    if (trigger?.kind === "skill") {
      const query = trigger.query.trim().toLocaleLowerCase();
      const options = (skills.data ?? []).filter((skill) => !query || skill.name.toLocaleLowerCase().includes(query) || skill.description.toLocaleLowerCase().includes(query)).map((skill) => ({ key: skill.path, value: skill.name, label: `$${skill.name}`, description: skill.description, meta: skill.scope }));
      return { kind: "skill", options, title: "Skills", hint: skills.isLoading ? "正在载入…" : "Enter 插入结构化 Skill 引用" };
    }
    return null;
  }, [argumentTrigger, completedSkillMention, cursor, dismissedMenuDraft, draft, models, running, selectedModel?.supportedReasoning, skills.data, skills.isLoading, trigger]);
  const menuKey = menu ? `${menu.kind}:${menu.options.map((option) => option.key).join("|")}` : "";
  useEffect(() => setMenuIndex(0), [menuKey]);
  useEffect(() => {
    suggestionList.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [menuIndex, menuKey]);

  const updateDraft = useCallback((next: string, nextCursor = next.length, dismissMenu = false) => {
    setDraft(threadId, next); setCursor(nextCursor); setDismissedMenuDraft(dismissMenu ? next : null);
    window.requestAnimationFrame(() => { textarea.current?.focus(); textarea.current?.setSelectionRange(nextCursor, nextCursor); });
  }, [setDraft, threadId]);

  const selectMenuOption = (option: MenuOption) => {
    if (menu?.kind === "command" && trigger?.kind === "command") {
      if (option.value === "skills") { updateDraft("$", 1); return; }
      const needsArgument = option.value === "goal" || option.value === "review" || option.value === "model" || option.value === "reasoning" || option.value === "permissions";
      updateDraft(`/${option.value}${needsArgument ? " " : ""}`, undefined, !needsArgument);
      return;
    }
    if (menu?.kind === "skill" && trigger?.kind === "skill") {
      const mention = `$${option.value}`;
      const next = `${draft.slice(0, trigger.start)}${mention} ${draft.slice(trigger.end)}`;
      setCompletedSkillMention({ start: trigger.start, text: mention }); updateDraft(next, trigger.start + mention.length + 1, true); return;
    }
    if (menu?.kind === "argument" && argumentTrigger) {
      const next = `${draft.slice(0, argumentTrigger.start)}${option.value}${draft.slice(argumentTrigger.end)}`; updateDraft(next, next.length, true);
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (menu) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setMenuIndex((index) => menu.options.length ? (index + (event.key === "ArrowDown" ? 1 : -1) + menu.options.length) % menu.options.length : 0); return true; }
      if ((event.key === "Enter" || event.key === "Tab") && menu.options[menuIndex]) { event.preventDefault(); selectMenuOption(menu.options[menuIndex]!); return true; }
      if (event.key === "Escape") { event.preventDefault(); setDismissedMenuDraft(draft); return true; }
    }
    return false;
  };

  return { menu, menuIndex, trigger, suggestionList, setCursor, resetMenu, setDismissedMenuDraft, updateDraft, selectMenuOption, handleMenuKeyDown };
}
