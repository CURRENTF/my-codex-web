import { useState } from "react";
import { ArrowDown } from "@phosphor-icons/react";
import type { AsyncUserInputQuestion } from "@codex-web/shared-types";
import { appendQuestionReply, questionReplyText } from "../features/session/async-question-reply";
import { useAppStore } from "../state/store";

export function AsyncQuestionCard({ threadId, itemId, questions, onReplyAdded }: { threadId: string; itemId: string; questions: AsyncUserInputQuestion[]; onReplyAdded?(): void }) {
  const [answers, setAnswers] = useState(() => questions.map((question) => (question.multiSelect ? "" : question.options?.[0] ?? "")));
  const [selectedOptions, setSelectedOptions] = useState<Record<number, string[]>>({});
  const [custom, setCustom] = useState<Record<number, boolean>>({});

  const resolvedAnswer = (question: AsyncUserInputQuestion, index: number): string => {
    if (!question.multiSelect) return answers[index]?.trim() ?? "";
    const parts = [...(selectedOptions[index] ?? [])];
    const customText = answers[index]?.trim();
    if (customText) parts.push(customText);
    return parts.join(", ");
  };

  const complete = questions.every((question, index) => !!resolvedAnswer(question, index));
  const update = (index: number, answer: string, isCustom: boolean) => {
    setAnswers((current) => questions.map((_, i) => i === index ? answer : current[i] ?? ""));
    setCustom((current) => ({ ...current, [index]: isCustom }));
  };
  const toggleMultiOption = (index: number, option: string) => {
    setSelectedOptions((current) => {
      const existing = current[index] ?? [];
      const next = existing.includes(option) ? existing.filter((item) => item !== option) : [...existing, option];
      return { ...current, [index]: next };
    });
  };

  return <form className="async-question-card" aria-label="异步问题"
    onSubmit={(event) => {
      event.preventDefault();
      if (!complete || !threadId) return;
      const store = useAppStore.getState();
      const formatted = questionReplyText(questions, questions.map((question, index) => resolvedAnswer(question, index)));
      store.setDraft(threadId, appendQuestionReply(store.drafts[threadId] ?? "", formatted));
      onReplyAdded?.();
    }}>
    <div className="async-question-fields">{questions.map((question, index) => {
      const name = `async-${threadId}-${itemId}-${index}`;
      const multi = question.multiSelect === true;
      const checkedList = selectedOptions[index] ?? [];
      return <fieldset key={index}>
        <legend>{question.title}</legend>
        {!!question.options?.length && <div className="question-options">{question.options.map((option, optionIndex) => {
          const checked = multi ? checkedList.includes(option) : (!custom[index] && answers[index] === option);
          return <label className={checked ? "question-option selected" : "question-option"} key={optionIndex}>
            <input
              type={multi ? "checkbox" : "radio"}
              name={name}
              checked={checked}
              onChange={() => multi ? toggleMultiOption(index, option) : update(index, option, false)}
            />
            <span>{option}</span>
          </label>;
        })}</div>}
        <div className="question-custom"><label htmlFor={name}>{question.options?.length ? "或填写自己的答案" : "你的答案"}</label>
          <textarea id={name} rows={1} value={multi || custom[index] || !question.options?.length ? answers[index] ?? "" : ""} onChange={(event) => update(index, event.target.value, true)} />
        </div>
      </fieldset>;
    })}</div>
    <button type="submit" className="async-question-add" disabled={!complete || !threadId} data-tooltip="填入下方输入框，确认后发送"><ArrowDown size={14} />加入回复</button>
  </form>;
}
