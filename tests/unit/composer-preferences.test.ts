import { beforeEach, describe, expect, it, vi } from "vitest";
import { composerWordCount, sessionCreationDefaults, useComposerPreferences } from "../../apps/web/src/features/composer/composer-preferences";

vi.hoisted(() => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => items.set(key, value), removeItem: (key: string) => items.delete(key) });
  vi.stubGlobal("window", { localStorage });
});

describe("composer preferences", () => {
  beforeEach(() => useComposerPreferences.setState({ longTextConfirmation: false, showUserMessageRail: true, defaultBackend: "codex", askBackendOnNewSession: false, defaultModel: null, defaultReasoning: null, backendDefaults: {} }));
  it("defaults to direct Codex creation for existing browser settings", async () => {
    localStorage.setItem("codex-web:composer-preferences:v1", JSON.stringify({ version: 1, state: { defaultModel: "model-a", defaultReasoning: "high" } }));
    await useComposerPreferences.persist.rehydrate();
    expect(useComposerPreferences.getState()).toMatchObject({ defaultBackend: "codex", askBackendOnNewSession: false, defaultModel: "model-a", defaultReasoning: "high" });
  });
  it("persists backend and optional prompting independently of model defaults", async () => {
    const prefs = useComposerPreferences.getState();
    prefs.setSessionDefaults("model-a", "high");
    prefs.setDefaultBackend("pi");
    prefs.setAskBackendOnNewSession(true);
    const saved = localStorage.getItem("codex-web:composer-preferences:v1")!;
    useComposerPreferences.setState({ defaultBackend: "codex", askBackendOnNewSession: false });
    localStorage.setItem("codex-web:composer-preferences:v1", saved);
    await useComposerPreferences.persist.rehydrate();
    expect(useComposerPreferences.getState()).toMatchObject({ defaultBackend: "pi", askBackendOnNewSession: true, defaultModel: "model-a", defaultReasoning: "high" });
    useComposerPreferences.getState().setAskBackendOnNewSession(false);
    expect(useComposerPreferences.getState().defaultBackend).toBe("pi");
  });
  it("persists agy as the direct creation default", async () => {
    useComposerPreferences.getState().setDefaultBackend("agy");
    const saved = localStorage.getItem("codex-web:composer-preferences:v1")!;
    useComposerPreferences.setState({ defaultBackend: "codex" });
    localStorage.setItem("codex-web:composer-preferences:v1", saved);
    await useComposerPreferences.persist.rehydrate();
    expect(useComposerPreferences.getState()).toMatchObject({ defaultBackend: "agy", askBackendOnNewSession: false });
  });
  it("keeps each backend's explicit model independent and restores all defaults", async () => {
    const prefs = useComposerPreferences.getState();
    prefs.setBackendDefaults("codex", "model-a", "high");
    expect(sessionCreationDefaults(useComposerPreferences.getState(), models, "pi")).toEqual({});
    prefs.setBackendDefaults("pi", "pi-model", null);
    prefs.setBackendDefaults("agy", "agy-model", "default");
    const saved = localStorage.getItem("codex-web:composer-preferences:v1")!;
    useComposerPreferences.setState({ backendDefaults: {}, defaultModel: null, defaultReasoning: null });
    localStorage.setItem("codex-web:composer-preferences:v1", saved);
    await useComposerPreferences.persist.rehydrate();
    expect(sessionCreationDefaults(useComposerPreferences.getState(), models)).toEqual({ model: "model-a", reasoning: "high" });
    expect(sessionCreationDefaults(useComposerPreferences.getState(), [{ ...models[0]!, model: "pi-model" }], "pi")).toEqual({ model: "pi-model", reasoning: "medium" });
    expect(sessionCreationDefaults(useComposerPreferences.getState(), [{ ...models[0]!, model: "agy-model", defaultReasoning: "default", supportedReasoning: [{ effort: "default" }] }], "agy")).toEqual({ model: "agy-model", reasoning: "default" });
    prefs.setBackendDefaults("pi", null, null);
    expect(sessionCreationDefaults(useComposerPreferences.getState(), [], "pi")).toEqual({});
    expect(useComposerPreferences.getState().backendDefaults.agy?.defaultModel).toBe("agy-model");
  });
  it("counts Chinese characters, English words and mixed text without punctuation", () => {
    expect(composerWordCount("你好 world! Let's test，中文。")).toBe(7);
    expect(composerWordCount("中".repeat(50))).toBe(50);
    expect(composerWordCount("word ".repeat(51))).toBe(51);
    expect(composerWordCount("中文English中文")).toBe(5);
    expect(composerWordCount(" \n 🎉，！？")).toBe(0);
  });
  it("uses explicit model and effort independently of session changes", () => {
    const prefs = useComposerPreferences.getState();
    expect(prefs.longTextConfirmation).toBe(false);
    prefs.setSessionDefaults("model-a", "high");
    expect(sessionCreationDefaults(useComposerPreferences.getState(), models)).toEqual({ model: "model-a", reasoning: "high" });
    prefs.setLongTextConfirmation(true);
    expect(sessionCreationDefaults(useComposerPreferences.getState(), models)).toEqual({ model: "model-a", reasoning: "high" });
    prefs.setSessionDefaults(null, "high");
    expect(useComposerPreferences.getState().defaultReasoning).toBeNull();
    expect(sessionCreationDefaults(useComposerPreferences.getState(), models)).toEqual({});
  });
  it("resolves model default effort explicitly instead of inheriting project effort", () => {
    expect(sessionCreationDefaults({ defaultModel: "alias-a", defaultReasoning: null }, models)).toEqual({ model: "model-a", reasoning: "medium" });
  });
  it("reports unavailable saved options instead of silently using another model", () => {
    expect(() => sessionCreationDefaults({ defaultModel: "removed", defaultReasoning: "high" }, models)).toThrow("默认模型当前不可用");
    expect(() => sessionCreationDefaults({ defaultModel: "model-a", defaultReasoning: "ultra" }, models)).toThrow("默认 effort 当前不可用");
  });
  it("restores the explicit defaults from browser storage", async () => {
    localStorage.setItem("codex-web:composer-preferences:v1", JSON.stringify({ version: 1, state: { longTextConfirmation: false, defaultModel: "model-a", defaultReasoning: "high" } }));
    await useComposerPreferences.persist.rehydrate();
    expect(sessionCreationDefaults(useComposerPreferences.getState(), models)).toEqual({ model: "model-a", reasoning: "high" });
    expect(useComposerPreferences.getState().showUserMessageRail).toBe(true);
  });
  it("saves the message rail display preference in browser storage", async () => {
    useComposerPreferences.getState().setShowUserMessageRail(false);
    const saved = localStorage.getItem("codex-web:composer-preferences:v1")!;
    expect(JSON.parse(saved).state.showUserMessageRail).toBe(false);
    useComposerPreferences.setState({ showUserMessageRail: true });
    localStorage.setItem("codex-web:composer-preferences:v1", saved);
    await useComposerPreferences.persist.rehydrate();
    expect(useComposerPreferences.getState().showUserMessageRail).toBe(false);
  });
  it("discards implicit model history during migration but preserves the text preference", () => {
    const migrate = useComposerPreferences.persist.getOptions().migrate!;
    expect(migrate({ longTextConfirmation: true, lastCreatedThreadId: "old", lastCreatedModel: "model-a" }, 0)).toEqual({ longTextConfirmation: true, showUserMessageRail: true, defaultBackend: "codex", askBackendOnNewSession: false, defaultModel: null, defaultReasoning: null, backendDefaults: {} });
  });
});

const models = [{ id: "alias-a", model: "model-a", displayName: "Model A", description: "", isDefault: true, defaultReasoning: "medium", supportedReasoning: [{ effort: "medium" }, { effort: "high" }], serviceTiers: [], defaultServiceTier: null, inputModalities: ["text"] }];
