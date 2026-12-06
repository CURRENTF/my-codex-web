import type { ModelOption } from "./protocol.js";

export function resolveAgyModel(models: readonly ModelOption[], value: string | null | undefined, reasoning: string | null | undefined) {
  if (!value) return undefined;
  const exact = models.find((model) => model.model === value || model.id === value);
  if (exact) return { model: exact, reasoning: reasoning && reasoning !== "default" ? reasoning : exact.defaultReasoning };

  // Only translate combinations that are present in the current model catalog.
  for (const model of models) {
    const variant = model.supportedReasoning.find(({ effort }) => effort !== "default" && value === `${model.model}-${effort}`);
    if (variant) return { model, reasoning: variant.effort };
  }
  if (reasoning && reasoning !== "default") {
    const legacy = models.find((model) => model.defaultReasoning === "default" && model.model === `${value}-${reasoning}`);
    if (legacy) return { model: legacy, reasoning: "default" };
  }
}
