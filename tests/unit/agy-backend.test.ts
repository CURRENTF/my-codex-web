import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAdapter } from "../../apps/server/src/backends/agy-adapter.js";
import { PiAdapter } from "../../apps/server/src/backends/pi-adapter.js";
import { BackendRouter } from "../../apps/server/src/backends/agent-backend.js";
import { ThreadRuntimeRegistry } from "../../apps/server/src/services/runtime-registry.js";
import type { AdapterEvent } from "@codex-web/codex-adapter";

const fixture = path.resolve("tests/fixtures/agy-cli.mjs");
const settings = { backend: "agy" as const, model: "fixture-model", reasoning: "default", accessMode: "fullAccess" as const };
const cleanups: Array<() => Promise<void>> = [];
async function setup() {
  const directory = await mkdtemp(path.join(tmpdir(), "agy-test-"));
  const agy = new AgyAdapter(directory, fixture);
  cleanups.push(async () => { await agy.stop(); await rm(directory, { recursive: true, force: true }); });
  const { thread } = await agy.startSession(directory, settings);
  return { agy, directory, id: thread.id };
}
async function settled(agy: AgyAdapter, id: string) {
  await vi.waitFor(async () => expect((await agy.readSession(id)).turns.at(-1)?.status).not.toBe("inProgress"));
  return (await agy.readSession(id)).turns.at(-1)!;
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
describe("agy backend", () => {
  it("restores a compound model selection and sets thinking separately after resume", async () => {
    vi.stubEnv("CODEX_WEB_AGY_FIXTURE_THINKING", "1");
    const { agy, directory, id } = await setup();
    const legacy = { ...settings, model: "fixture-model-low" };
    const resumed = await agy.resumeSession(id, legacy);
    expect(resumed.settings).toMatchObject({ model: "fixture-model", reasoning: "low" });
    await agy.startTurn(id, directory, "hello", legacy, "legacy");
    expect((await settled(agy, id)).items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "Configured fixture-model / low" }));
    await agy.stop();
    const restored = new AgyAdapter(directory, fixture);
    cleanups.push(() => restored.stop());
    expect((await restored.resumeSession(id)).settings).toMatchObject({ model: "fixture-model", reasoning: "low" });
    const alternate = { ...settings, model: "fixture-alternate", reasoning: "low" };
    await restored.startTurn(id, directory, "hello", alternate, "alternate");
    expect((await settled(restored, id)).items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "Configured fixture-alternate / low" }));
    await expect(restored.startTurn(id, directory, "hello", { ...alternate, reasoning: "xhigh" }, "invalid")).rejects.toThrow("不支持所选思考强度");
  });
  it("streams tools and text and resumes the exact native conversation after restart", async () => {
    const { agy, directory, id } = await setup();
    const events: AdapterEvent[] = []; agy.on("event", (event) => events.push(event));
    await agy.startTurn(id, directory, "ORCHID", settings, "user-1");
    expect((await settled(agy, id)).status).toBe("completed");
    expect(events).toContainEqual(expect.objectContaining({ type: "itemUpserted", item: expect.objectContaining({ type: "genericToolCall", status: "completed" }) }));
    const before = await agy.readSession(id); expect(before.turns[0]?.items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "hello 世界\u2028agy\n" }));
    await agy.stop();
    const restored = new AgyAdapter(directory, fixture); cleanups.push(() => restored.stop());
    expect(await restored.readSession(id)).toEqual(before);
    const image = path.join(directory, "draft.png");
    await writeFile(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    await restored.startTurn(id, directory, "", settings, "user-2", [], [{ kind: "image", name: "draft.png", path: image }]);
    expect((await settled(restored, id)).items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "Saw the image" }));
    await restored.startTurn(id, directory, "recall", settings, "user-3");
    expect((await settled(restored, id)).items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "ORCHID\n" }));
  });
  it("uses native Full Access for new conversations and existing conversations after restart", async () => {
    const { agy, directory, id } = await setup();
    await agy.renameSession(id, "Manual title");
    await agy.startTurn(id, directory, "permission-mode", settings, "first");
    expect((await settled(agy, id)).items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "FULL_ACCESS\n" }));
    expect((await agy.readSession(id)).name).toBe("Manual title");
    await agy.stop();
    const restored = new AgyAdapter(directory, fixture); cleanups.push(() => restored.stop());
    const persisted = (await restored.resumeSession(id)).settings;
    await restored.startTurn(id, directory, "permission-mode", persisted, "resumed");
    expect((await settled(restored, id)).items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "FULL_ACCESS\n" }));
  });
  it("interrupts only its own process and can continue afterwards", async () => {
    const { agy, directory, id } = await setup();
    const b = (await agy.startSession(directory, settings)).thread.id;
    const aTurn = await agy.startTurn(id, directory, "hold", settings, "a");
    await agy.startTurn(b, directory, "hold", settings, "b");
    await agy.interruptTurn(id, aTurn.turn.id);
    expect((await agy.readSession(id)).turns[0]?.status).toBe("interrupted");
    expect((await agy.readSession(b)).turns[0]?.status).toBe("inProgress");
    await agy.startTurn(id, directory, "hello", settings, "next");
    expect((await settled(agy, id)).status).toBe("completed");
  });
  it("persists the restart reason for unfinished and previously recovered turns", async () => {
    const { agy, directory, id } = await setup();
    await agy.stop();
    const file = path.join(directory, `${id.slice(4)}.web.json`);
    const saved = JSON.parse(await readFile(file, "utf8"));
    const started = {
      id: "active", status: "inProgress", startedAt: 100, completedAt: null, durationMs: null,
      items: [{ id: "task", type: "genericToolCall", title: "Background command", status: "inProgress" }],
    };
    saved.thread.turns = [
      { ...started, id: "previously-recovered", status: "interrupted", completedAt: 200, items: [] },
      { ...started, id: "manually-stopped", status: "interrupted", completedAt: 210, durationMs: 110_000, items: [] },
      started,
    ];
    await writeFile(file, JSON.stringify(saved));
    const restored = new AgyAdapter(directory, fixture);
    const { turns } = await restored.readSession(id);
    expect(turns[0]).toMatchObject({ status: "interrupted", completedAt: 200,
      errors: [expect.objectContaining({ message: expect.stringContaining("Web 服务重启"), occurredAt: 200_000 })] });
    expect(turns[1]?.errors).toBeUndefined();
    expect(turns[2]).toMatchObject({ status: "interrupted",
      items: [expect.objectContaining({ status: "interrupted" })],
      errors: [expect.objectContaining({ afterItemId: "task", willRetry: false })] });
    expect(JSON.parse(await readFile(file, "utf8")).thread.turns).toEqual(turns);
    await restored.stop();
  });
  it.each(["crash", "malformed", "timeout", "no-result", "error"])("does not report %s as successful", async (prompt) => {
    const { agy, directory, id } = await setup();
    await agy.startTurn(id, directory, prompt, settings, "user");
    const turn = await settled(agy, id);
    expect(turn.status).toBe("failed"); expect(turn.errors?.length).toBeGreaterThan(0);
  });
  it("rejects unsupported capabilities without creating a turn", async () => {
    const { agy, directory, id } = await setup();
    await expect(agy.startTurn(id, directory, "bad", { ...settings, accessMode: "readOnly" }, "user")).rejects.toThrow("沙箱");
    await expect(agy.steerTurn(id, "turn", "bad", "user")).rejects.toMatchObject({ code: "turn_finished" });
    expect((await agy.readSession(id)).turns).toEqual([]);
  });
  it("shows native permission errors and rejects end_turn with no reply after a denied command", async () => {
    const { agy, directory, id } = await setup();
    await agy.startTurn(id, directory, "denied-command", settings, "user");
    const turn = await settled(agy, id);
    expect(turn.status).toBe("failed");
    expect(turn.errors?.[0]?.message).toContain("未获授权");
    expect(turn.items).toContainEqual(expect.objectContaining({ type: "genericToolCall", status: "failed", details: expect.stringContaining("user denied permission") }));
    await agy.stop();
    const restored = new AgyAdapter(directory, fixture); cleanups.push(() => restored.stop());
    expect((await restored.readSession(id)).turns[0]?.status).toBe("failed");
  });
  it("keeps a completed reply after an explained tool error successful and repairs older silent failures", async () => {
    const { agy, directory, id } = await setup();
    await agy.startTurn(id, directory, "recovered-tool-error", settings, "first");
    expect((await settled(agy, id)).status).toBe("completed");
    await agy.startTurn(id, directory, "denied-command", settings, "second");
    await settled(agy, id);
    await agy.startTurn(id, directory, "network-warning", settings, "third");
    const failed = await settled(agy, id);
    expect(failed.status).toBe("failed");
    expect(failed.errors?.[0]?.message).toContain("连接模型服务失败");
    expect(failed.items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: expect.stringContaining("Scheduled the next check.") }));
    expect(failed.items.at(-1)).toMatchObject({ type: "nativeMessage", source: "agy", text: "No further checks scheduled." });
    await agy.stop();
    const file = path.join(directory, `${id.slice(4)}.web.json`);
    const saved = JSON.parse(await readFile(file, "utf8"));
    for (const turn of saved.thread.turns.slice(1)) {
      turn.status = "completed";
      delete turn.errors;
    }
    await writeFile(file, JSON.stringify(saved));
    const restored = new AgyAdapter(directory, fixture); cleanups.push(() => restored.stop());
    const turns = (await restored.readSession(id)).turns;
    expect(turns[0]?.status).toBe("completed");
    expect(turns[1]?.status).toBe("failed");
    expect(turns[1]?.errors?.[0]?.message).toContain("未获授权");
    expect(turns[2]).toMatchObject({ status: "failed", items: failed.items,
      errors: [expect.objectContaining({ message: failed.errors?.[0]?.message, afterItemId: failed.items.at(-1)?.id })] });
    expect(JSON.parse(await readFile(file, "utf8")).thread.turns).toEqual(turns);
  });
  it("routes all three backends independently and survives Codex disconnect", async () => {
    const { agy, directory, id } = await setup();
    const codex = Object.assign(new EventEmitter(), { connected: false, startTurn: vi.fn(async () => ({ turn: { id: "codex-turn" } })) });
    const pi = new PiAdapter(path.join(directory, "pi"), path.resolve("tests/fixtures/pi-rpc.mjs"));
    cleanups.push(async () => { pi.stop(); });
    const router = new BackendRouter(codex as never, pi, agy);
    const registry = new ThreadRuntimeRegistry({ publish: vi.fn() } as never, { listThreadUiStates: () => [], clearThreadTerminal: () => {}, markThreadTerminal: () => {} } as never);
    router.on("event", (event) => registry.handleEvent(event));
    await router.startTurn(id, directory, "hold", settings, "agy-user");
    registry.handleConnection("disconnected", "codex");
    expect(registry.get(id).state).toBe("running");
    expect(codex.startTurn).not.toHaveBeenCalled();
    expect(() => router.startReview(id, { type: "uncommittedChanges" })).toThrow("agy 暂不支持");
    expect((await router.readSessionCost(id)).status).toBe("unsupported");
  });
  it("reads agy account quota rate limits and handles missing CLI gracefully", async () => {
    const { agy, directory } = await setup();
    const limits = await agy.readAccountRateLimits();
    expect(limits).toEqual({
      status: "available",
      limits: [
        {
          id: "agy:Gemini Models",
          name: "Gemini Models",
          primary: { usedPercent: 12.7, windowDurationMins: 300, resetsAt: Math.floor(Date.parse("2026-12-07T09:33:19Z") / 1_000) },
          secondary: { usedPercent: 25.5, windowDurationMins: 10_080, resetsAt: Math.floor(Date.parse("2026-12-13T03:22:21Z") / 1_000) },
        },
        {
          id: "agy:Claude and GPT models",
          name: "Claude and GPT models",
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: null },
          secondary: { usedPercent: 4.9, windowDurationMins: 10_080, resetsAt: Math.floor(Date.parse("2026-12-10T08:34:53Z") / 1_000) },
        },
      ],
    });
    const missing = new AgyAdapter(path.join(directory, "missing-usage"), "/nonexistent/agy");
    expect(await missing.readAccountRateLimits()).toEqual({ status: "unavailable", limits: [] });
  });
  it("projects ask_question into persisted async questions, reports context usage, and clears resolved questions on reply", async () => {
    const { agy, directory, id } = await setup();
    const events: AdapterEvent[] = []; agy.on("event", (event) => events.push(event));
    await agy.startTurn(id, directory, "ask-question", settings, "ask-1");
    const firstTurn = await settled(agy, id);
    expect(firstTurn.status).toBe("completed");
    expect(events).toContainEqual({ type: "tokenUsageUpdated", threadId: id, contextUsage: { usedTokens: 12345, maxTokens: 1048576 } });
    expect(firstTurn.items).toContainEqual(expect.objectContaining({
      type: "agentMessage",
      delivery: "async",
      questions: [
        { title: "Choose runtime", options: ["Node", "Bun"] },
        { title: "Pick features", options: ["Usage", "Questions"], multiSelect: true },
      ],
    }));
    await agy.startTurn(id, directory, "Node and both features", settings, "ask-2");
    const secondTurn = await settled(agy, id);
    expect(secondTurn.status).toBe("completed");
    expect(secondTurn.items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "Answered: Node and both features" }));
    const updatedFirst = (await agy.readSession(id)).turns[0]!;
    const questionMessage = updatedFirst.items.find((item) => item.type === "agentMessage");
    expect(questionMessage?.type === "agentMessage" ? questionMessage.questions : undefined).toBeUndefined();
  });
  it("marks missing CLI unavailable without exposing diagnostics", async () => {
    const { directory } = await setup();
    const missing = new AgyAdapter(path.join(directory, "missing"), "/nonexistent/agy");
    expect(await missing.describe()).toMatchObject({ id: "agy", available: false, models: [] });
  });
});
