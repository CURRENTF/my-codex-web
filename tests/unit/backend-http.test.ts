import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { teamDetailTurns } from "../../apps/web/src/features/session/team-detail.js";
import { userMessageTargets } from "../../apps/web/src/features/session/user-message-navigation.js";
import { PiRpc } from "../../apps/server/src/backends/pi-rpc.js";
import { BackendCatalog } from "../../apps/server/src/backends/backend-catalog.js";
import { AgyProcess } from "../../apps/server/src/backends/agy-process.js";
const state = vi.hoisted(() => ({ directory: "" }));
vi.mock("@codex-web/codex-adapter", async (original) => {
  const actual = await original<typeof import("@codex-web/codex-adapter")>();
  const { EventEmitter } = await import("node:events");
  return { ...actual, CodexAdapter: class extends EventEmitter {
    connected = false; account = null; models = [];
    async start() {} stop() {}
  } };
});
vi.mock("../../apps/server/src/infra/config.js", () => ({ config: {
  host: "127.0.0.1", port: 7373, dataDir: state.directory, databasePath: `${state.directory}/app.db`, projectRoot: state.directory,
  codexHome: `${state.directory}/codex`, codexCommand: "unused", piCommand: path.resolve("tests/fixtures/pi-rpc.mjs"), agyCommand: path.resolve("tests/fixtures/agy-cli.mjs"), version: "test",
  sessionCookieName: "backend_test", passwordHash: null, cookieSecure: false, allowViteOrigin: false, publicOrigins: [], trustProxy: false,
  updateRepository: state.directory, updateRemote: "origin", updateBranch: "main", updateRestartCommand: null,
} }));
let server: Awaited<ReturnType<typeof import("../../apps/server/src/server.js").createServer>>;
let coldBackends: unknown;
let cookie: string, csrf: string;
const appHost = { host: "127.0.0.1:7373" };
const headers = () => ({ host: "127.0.0.1:7373", origin: "http://127.0.0.1:7373", cookie, "x-csrf-token": csrf });
beforeAll(async () => {
  vi.stubEnv("LOG_LEVEL", "silent");
  state.directory = await realpath(await mkdtemp(path.join(tmpdir(), "backend-http-")));
  const dist = path.join(state.directory, "apps/web/dist");
  await mkdir(path.join(dist, "assets"), { recursive: true });
  await Promise.all([
    writeFile(path.join(dist, "index.html"), "<!DOCTYPE html><title>App</title>"),
    writeFile(path.join(dist, "assets/app-C0dex123.js"), "console.log('app')"),
    writeFile(path.join(dist, "assets/plain.js"), "console.log('plain')"),
  ]);
  let releaseProbes!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseProbes = resolve; });
  const request = PiRpc.prototype.request;
  const probe = AgyProcess.probeModels;
  const pi = vi.spyOn(PiRpc.prototype, "request").mockImplementation(function (this: PiRpc, ...args) {
    return blocked.then(() => request.apply(this, args));
  });
  const agy = vi.spyOn(AgyProcess, "probeModels").mockImplementation((...args) => blocked.then(() => probe(...args)));
  try {
    const { createServer } = await import("../../apps/server/src/server.js");
    server = await createServer();
    expect(pi).toHaveBeenCalledTimes(2);
    expect(agy).toHaveBeenCalledTimes(1);
    const response = await server.app.inject({ url: "/api/bootstrap", headers: appHost });
    expect(response.statusCode).toBe(200);
    const bootstrap = response.json();
    coldBackends = bootstrap.backends;
    cookie = `${response.cookies[0]!.name}=${response.cookies[0]!.value}`; csrf = bootstrap.csrfToken;
  } finally { releaseProbes(); pi.mockRestore(); agy.mockRestore(); }
});
afterAll(async () => { await server?.close(); vi.unstubAllEnvs(); await rm(state.directory, { recursive: true, force: true }); });
it("returns bootstrap while cold catalogs warm, then serves the probed models directly", async () => {
  expect(coldBackends).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "pi", available: false, models: [] }),
    expect.objectContaining({ id: "agy", available: false, models: [] }),
  ]));
  for (const backend of ["pi", "agy"]) {
    const response = await server.app.inject({ url: `/api/backends/${backend}`, headers: headers() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: backend, available: true, models: expect.arrayContaining([expect.objectContaining({ isDefault: true })]) });
  }
});
it("caches fingerprinted assets long-term and revalidates the SPA document", async () => {
  const asset = await server.app.inject({ url: "/assets/app-C0dex123.js", headers: appHost });
  expect(asset.statusCode).toBe(200);
  expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  const plain = await server.app.inject({ url: "/assets/plain.js", headers: appHost });
  expect(plain.statusCode).toBe(200);
  expect(plain.headers["cache-control"]).not.toContain("immutable");
  for (const url of ["/", "/index.html", "/sessions/example"]) {
    const requestHeaders = { ...appHost, accept: "text/html" };
    const document = await server.app.inject({ url, headers: requestHeaders });
    expect(document.statusCode).toBe(200);
    expect(document.headers["cache-control"]).toBe("no-cache");
    expect(document.body).toContain("<title>App</title>");
    const unchanged = await server.app.inject({ url, headers: { ...requestHeaders, "if-none-match": document.headers.etag } });
    expect(unchanged.statusCode).toBe(304);
    expect(unchanged.headers["cache-control"]).toBe("no-cache");
  }
});
it("refreshes only the requested backend and exposes its native default model", async () => {
  const piProbe = vi.spyOn(server.adapter.pi, "describe").mockImplementation(() => new Promise(() => {}));
  const agyProbe = vi.spyOn(server.adapter.agy!, "describe");
  try {
    const response = await server.app.inject({ url: "/api/backends/agy?refresh=1", headers: headers() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: "agy", available: true, models: [
      { model: "fixture-model", isDefault: true }, { model: "fixture-alternate", isDefault: false },
    ] });
    expect(agyProbe).toHaveBeenCalledWith(true);
    expect(piProbe).not.toHaveBeenCalled();
    const invalid = await server.app.inject({ url: "/api/backends/unknown", headers: headers() });
    expect(invalid.statusCode).toBe(400);
  } finally { piProbe.mockRestore(); agyProbe.mockRestore(); }
});
it("creates native sessions with the explicit model chosen in Web defaults", async () => {
  const project = (await server.app.inject({ method: "POST", url: "/api/projects", headers: headers(), payload: { path: state.directory, clientRequestId: randomUUID() } })).json();
  for (const [backend, model, reasoning] of [["pi", "test/alternate", "off"], ["agy", "fixture-alternate", "default"]]) {
    const response = await server.app.inject({ method: "POST", url: `/api/projects/${project.id}/sessions`, headers: headers(), payload: { backend, model, reasoning, clientRequestId: randomUUID() } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().settings).toMatchObject({ backend, model, reasoning });
  }
});
it("replaces an empty backend without accumulating sessions, preserves metadata, and rejects switching history", async () => {
  const project = (await server.app.inject({ method: "POST", url: "/api/projects", headers: headers(), payload: { path: state.directory, clientRequestId: randomUUID() } })).json();
  const original = (await server.app.inject({ method: "POST", url: `/api/projects/${project.id}/sessions`, headers: headers(), payload: { backend: "pi", clientRequestId: randomUUID() } })).json().thread.id;
  await server.app.inject({ method: "PATCH", url: `/api/sessions/${original}/name`, headers: headers(), payload: { name: "My draft", clientRequestId: randomUUID() } });
  await server.app.inject({ method: "PATCH", url: `/api/sessions/${original}/pin`, headers: headers(), payload: { pinned: true, clientRequestId: randomUUID() } });
  const before = (await server.app.inject({ url: "/api/sessions", headers: headers() })).json();
  const payload = { backend: "agy", clientRequestId: randomUUID() };
  const switchRequest = () => server.app.inject({ method: "PATCH", url: `/api/sessions/${original}/backend`, headers: headers(), payload });
  const response = await switchRequest();
  expect(response.statusCode, response.body).toBe(200);
  const replacement = response.json();
  expect(replacement.thread.id).toMatch(/^agy:/);
  expect(replacement).toMatchObject({ thread: { name: "My draft", turns: [] }, summary: { pinned: true, title: "My draft" } });
  expect((await switchRequest()).json().thread.id).toBe(replacement.thread.id);
  const after = (await server.app.inject({ url: "/api/sessions", headers: headers() })).json();
  expect(after).toHaveLength(before.length);
  expect(after.some((session: any) => session.threadId === original)).toBe(false);
  expect(after.some((session: any) => session.threadId === replacement.thread.id)).toBe(true);
  const failing = vi.spyOn(server.adapter.pi, "startSession").mockRejectedValueOnce(new Error("pi cannot start"));
  try {
    const failure = await server.app.inject({ method: "PATCH", url: `/api/sessions/${replacement.thread.id}/backend`, headers: headers(), payload: { backend: "pi", clientRequestId: randomUUID() } });
    expect(failure.statusCode).toBe(500);
    expect((await server.app.inject({ url: `/api/sessions/${replacement.thread.id}`, headers: headers() })).statusCode).toBe(200);
  } finally { failing.mockRestore(); }
  await server.app.inject({ method: "POST", url: `/api/sessions/${replacement.thread.id}/turns`, headers: headers(), payload: { text: "hello", clientRequestId: randomUUID(), clientUserMessageId: randomUUID() } });
  await vi.waitFor(async () => expect((await server.app.inject({ url: `/api/sessions/${replacement.thread.id}`, headers: headers() })).json().thread.turns[0]?.status).toBe("completed"));
  const rejected = await server.app.inject({ method: "PATCH", url: `/api/sessions/${replacement.thread.id}/backend`, headers: headers(), payload: { backend: "pi", clientRequestId: randomUUID() } });
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().error).toContain("空白对话");
});
it("creates and continues Pi through HTTP with Codex unavailable, without inheriting Codex project defaults", async () => {
  const catalog = await server.app.inject({ url: "/api/backends", headers: headers() });
  expect(catalog.json().map((item: any) => [item.id, item.available])).toEqual([["codex", false], ["pi", true], ["agy", true]]);
  const projectResponse = await server.app.inject({ method: "POST", url: "/api/projects", headers: headers(), payload: { path: state.directory, clientRequestId: randomUUID() } });
  expect(projectResponse.statusCode, projectResponse.body).toBe(200);
  const project = projectResponse.json();
  await server.app.inject({ method: "PATCH", url: `/api/projects/${project.id}`, headers: headers(), payload: { defaultModel: "codex-model", defaultReasoning: "high", defaultAccessMode: "readOnly", clientRequestId: randomUUID() } });
  const response = await server.app.inject({ method: "POST", url: `/api/projects/${project.id}/sessions`, headers: headers(), payload: { backend: "pi", clientRequestId: randomUUID() } });
  expect(response.statusCode, response.body).toBe(200);
  const id = response.json().thread.id;
  expect(id).toMatch(/^pi:/); expect(response.json().settings).toMatchObject({ model: "test/local", reasoning: "off", accessMode: "fullAccess" });
  expect(response.json()).toMatchObject({ goal: null, runtime: { threadId: id, state: "idle", pendingRequestIds: [] }, thread: { turns: [] } });
  const read = await server.app.inject({ url: `/api/sessions/${id}`, headers: headers() });
  expect(read.statusCode, read.body).toBe(200); expect(read.json().settings.accessMode).toBe("fullAccess");
  const prompt = await server.app.inject({ method: "POST", url: `/api/sessions/${id}/turns`, headers: headers(), payload: { text: "handled", clientRequestId: randomUUID(), clientUserMessageId: randomUUID() } });
  expect(prompt.statusCode, prompt.body).toBe(200);
  const after = await server.app.inject({ url: `/api/sessions/${id}`, headers: headers() });
  expect(after.json().runtime.state).not.toBe("running"); expect(after.json().thread.turns[0].status).toBe("completed");
  const compressed = await server.app.inject({ url: `/api/sessions/${id}?sync=1`, headers: { ...headers(), "accept-encoding": "gzip, br" } });
  expect(compressed.headers["content-encoding"]).toBe("gzip");
  expect(JSON.parse(gunzipSync(compressed.rawPayload).toString()).thread.turns).toEqual(after.json().thread.turns);
  const permissions = await server.app.inject({ method: "PATCH", url: `/api/sessions/${id}/settings`, headers: headers(), payload: { accessMode: "readOnly", clientRequestId: randomUUID() } });
  expect(permissions.statusCode).toBe(400);
  const invalidBackend = await server.app.inject({ method: "POST", url: `/api/projects/${project.id}/sessions`, headers: headers(), payload: { backend: "other", clientRequestId: randomUUID() } });
  expect(invalidBackend.statusCode).toBe(400);
});

it("creates agy with isolated defaults and supports HTTP streaming lifecycle while Codex is offline", async () => {
  const project = (await server.app.inject({ method: "POST", url: "/api/projects", headers: headers(), payload: { path: state.directory, clientRequestId: randomUUID() } })).json();
  const response = await server.app.inject({ method: "POST", url: `/api/projects/${project.id}/sessions`, headers: headers(), payload: { backend: "agy", clientRequestId: randomUUID() } });
  expect(response.statusCode, response.body).toBe(200);
  const id = response.json().thread.id;
  expect(id).toMatch(/^agy:/); expect(response.json().settings).toMatchObject({ model: "fixture-model", reasoning: "default", accessMode: "fullAccess" });
  expect(response.json()).toMatchObject({ goal: null, runtime: { threadId: id, state: "idle", pendingRequestIds: [] }, thread: { turns: [] } });
  const prompt = await server.app.inject({ method: "POST", url: `/api/sessions/${id}/turns`, headers: headers(), payload: { text: "permission-mode", clientRequestId: randomUUID(), clientUserMessageId: randomUUID() } });
  expect(prompt.statusCode, prompt.body).toBe(200);
  await vi.waitFor(async () => {
    const after = await server.app.inject({ url: `/api/sessions/${id}`, headers: headers() });
    expect(after.json().thread.turns[0].status).toBe("completed");
    expect(after.json().runtime.state).not.toBe("running");
    expect(after.json().thread.turns[0].items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "FULL_ACCESS\n" }));
  });
  const permissions = await server.app.inject({ method: "PATCH", url: `/api/sessions/${id}/settings`, headers: headers(), payload: { accessMode: "readOnly", clientRequestId: randomUUID() } });
  expect(permissions.statusCode).toBe(400);
});

it("forwards ?refresh=1 on /api/backends and does not long-cache unavailable catalogs", async () => {
  const piProbe = vi.spyOn(server.adapter.pi, "describe");
  const agyProbe = vi.spyOn(server.adapter.agy!, "describe");
  try {
    const response = await server.app.inject({ url: "/api/backends?refresh=1", headers: headers() });
    expect(response.statusCode).toBe(200);
    expect(piProbe).toHaveBeenCalledWith(true);
    expect(agyProbe).toHaveBeenCalledWith(true);
  } finally { piProbe.mockRestore(); agyProbe.mockRestore(); }

  let attempt = 0;
  const catalog = new BackendCatalog("pi", async () => {
    attempt += 1;
    return attempt === 1
      ? { id: "pi", name: "pi", available: false, models: [], message: "not logged in" }
      : { id: "pi", name: "pi", available: true, models: [{ id: "m1", model: "m1", displayName: "M1", description: "pi", isDefault: true, defaultReasoning: "off", supportedReasoning: [{ effort: "off" }], serviceTiers: [], defaultServiceTier: null, inputModalities: ["text"] }] };
  });
  expect((await catalog.describe(false)).available).toBe(false);
  expect((await catalog.describe(false)).available).toBe(true);
  expect(attempt).toBe(2);
});

it("serves /api/account/rate-limits for agy and reports unsupported for pi", async () => {
  const agyResponse = await server.app.inject({ url: "/api/account/rate-limits?backend=agy", headers: headers() });
  expect(agyResponse.statusCode).toBe(200);
  expect(agyResponse.json()).toMatchObject({
    status: "available",
    limits: [
      expect.objectContaining({ name: "Gemini Models", primary: expect.objectContaining({ windowDurationMins: 300 }), secondary: expect.objectContaining({ windowDurationMins: 10_080 }) }),
      expect.objectContaining({ name: "Claude and GPT models", primary: expect.objectContaining({ resetsAt: null }) }),
    ],
  });
  const piResponse = await server.app.inject({ url: "/api/account/rate-limits?backend=pi", headers: headers() });
  expect(piResponse.statusCode).toBe(200);
  expect(piResponse.json()).toEqual({ status: "unsupported", limits: [] });
});

it("preserves a busy agy's answer and queued relays when a user steer fails, without turning quotes into user input", async () => {
  const post = async (url: string, payload: object) => {
    const response = await server.app.inject({ method: "POST", url, headers: headers(), payload: { ...payload, clientRequestId: randomUUID() } });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const project = await post("/api/projects", { path: state.directory });
  const team = await post(`/api/projects/${project.id}/teams`, {
    title: "Team", members: ["A", "B"].map(name => ({ name, backend: "agy" })),
  });
  const b = team.members[1].threadId;
  const url = `/api/teams/${team.threadId}/messages`;
  const history = () => server.repositories.teamHistory(team.threadId);
  const steer = vi.spyOn(server.adapter.agy!, "steerTurn").mockRejectedValueOnce(new Error("steer unavailable"));
  try {
    await post(url, { text: "TEAM_DELIVERY_TEST" });
    await vi.waitFor(() => expect(history()).toHaveLength(3), { timeout: 5000 });
    expect(steer).not.toHaveBeenCalled();
    await post(url, { text: "@B 追加" });
    await vi.waitFor(() => expect(history()[3]?.deliveries?.[0]?.status).toBe("failed"));
    expect(steer).toHaveBeenCalledTimes(1);
    expect(history().slice(1, 3).map(m => m.deliveries?.[0]?.status)).toEqual(["queued", "queued"]);
  } finally {
    steer.mockRestore();
    await writeFile(path.join(state.directory, "team-release"), "");
  }
  await vi.waitFor(async () => {
    const { thread } = (await server.app.inject({ url: `/api/sessions/${b}`, headers: headers() })).json();
    expect(thread.turns[1]?.status).toBe("completed");
    expect(thread.turns[1].items[0].content[0].text).toContain("当前剩余 5 次");
    const messages = history();
    expect(messages.filter(m => m.sender === b).map(m => m.text)).toEqual(["处理中，B 已完成"]);
    expect(messages.slice(1, 3).map(m => m.deliveries?.[0]?.status)).toEqual(["accepted", "accepted"]);
    const visible = teamDetailTurns(thread.turns, b, messages);
    expect(userMessageTargets(visible, []).map(t => t.preview)).toEqual(["TEAM_DELIVERY_TEST"]);
    expect(visible[1]!.items.filter(i => i.type === "userMessage")).toHaveLength(2);
  }, { timeout: 5000 });
});
