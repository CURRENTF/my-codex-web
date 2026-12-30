import { expect, test } from "@playwright/test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Run with CODEX_WEB_E2E_FIXTURE_BACKENDS=1 and CODEX_WEB_{PI,AGY}_BIN
// pointing to tests/fixtures/{pi-rpc,agy-cli}.mjs. No model calls are made.
test("switches empty-session backends and creates without waiting for catalog or history reads", async ({ page }) => {
  test.skip(process.env.CODEX_WEB_E2E_FIXTURE_BACKENDS !== "1", "Requires isolated pi and agy CLI fixtures");
  const splitThinking = process.env.CODEX_WEB_AGY_FIXTURE_THINKING === "1";
  const thinking = page.getByRole("button", { name: "Reasoning effort", exact: true });
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "web-backend-e2e-")));
  let releaseReads = () => {};
  const readGate = new Promise<void>((resolve) => { releaseReads = resolve; });
  let catalogRequests = 0;
  const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await page.addInitScript(() => {
    localStorage.setItem("codex-web:composer-preferences:v1", JSON.stringify({ version: 1, state: { defaultBackend: "pi", askBackendOnNewSession: false } }));
  });
  try {
    await page.goto("/");
    await expect(page.locator(".empty-workspace").or(page.locator(".sidebar"))).toBeVisible();
    await page.evaluate(async (projectPath) => {
      const bootstrap = await fetch("/api/bootstrap").then((response) => response.json());
      const response = await fetch("/api/projects", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": bootstrap.csrfToken }, body: JSON.stringify({ path: projectPath, clientRequestId: crypto.randomUUID() }) });
      if (!response.ok) throw new Error(`Project creation failed: ${response.status}`);
    }, directory);
    await page.reload();
    await expect(page.locator(".sidebar").getByRole("button", { name: "新建 Session", exact: true })).toBeVisible();
    await page.route("**/api/backends", async (route) => { catalogRequests++; await route.abort(); });
    await page.route(/\/api\/sessions\/[^/?]+\?sync=/, async (route) => { await readGate; await route.continue(); });

    const start = Date.now();
    await page.locator(".sidebar").getByRole("button", { name: "新建 Session", exact: true }).click();
    await expect(page).toHaveURL(/\/sessions\/pi:/, { timeout: 5_000 });
    const selector = page.getByRole("group", { name: "对话后端", exact: true });
    await expect(selector).toBeVisible({ timeout: 5_000 });
    await expect(selector.getByRole("button", { name: "使用 pi 后端" })).toHaveAttribute("aria-pressed", "true");
    await expect(selector.getByRole("button", { name: "使用 Codex 后端" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "新建对话" })).toHaveCount(0);
    const permission = page.getByRole("button", { name: "权限", exact: true });
    await expect(permission).toHaveClass(/settings-select-trigger access/);
    await expect(permission).toHaveText("Full Access");
    await expect(permission.locator("svg")).toBeVisible();
    for (const width of [320, 390, 430]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(permission.locator(".settings-select-icon")).toBeVisible();
      const box = await permission.locator("svg").boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(14);
      await permission.click();
      await expect(page.getByRole("menuitemradio")).toHaveCount(1);
      await page.keyboard.press("Escape");
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await permission.click();
    await expect(page.getByRole("menuitemradio")).toHaveCount(1);
    await page.screenshot({ path: test.info().outputPath("pi-permissions.png") });
    await page.keyboard.press("Escape");
    const creationMs = Date.now() - start;
    await page.getByRole("textbox", { name: "消息", exact: true }).fill("keep my draft");
    await page.locator(".attachment-input").setInputFiles({ name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("draft attachment") });
    await expect(page.locator(".attachment-chip.file")).toContainText("draft.txt");
    const sessionCount = await page.evaluate(async () => (await fetch("/api/sessions").then((response) => response.json())).length);
    await page.locator(".attachment-input").setInputFiles({ name: "draft.png", mimeType: "image/png", buffer: Buffer.from(imageData, "base64") });
    await expect(page.locator(".attachment-chip")).toHaveCount(2);
    const switching = Date.now();
    await selector.getByRole("button", { name: "使用 agy 后端" }).click();
    await expect(page).toHaveURL(/\/sessions\/agy:/, { timeout: 5_000 });
    await expect(selector.getByRole("button", { name: "使用 agy 后端" })).toHaveAttribute("aria-pressed", "true");
    await expect(permission).toHaveText("Full Access");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(permission.locator("svg")).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 720 });
    await permission.click();
    await expect(page.getByRole("menuitemradio")).toHaveCount(1);
    await expect(page.getByRole("menuitemradio")).toContainText("Full Access");
    await page.screenshot({ path: test.info().outputPath("agy-permissions.png") });
    await page.keyboard.press("Escape");
    await expect(thinking).toHaveCount(splitThinking ? 1 : 0);
    await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("keep my draft");
    await expect(page.locator(".attachment-chip.file")).toContainText("draft.txt");
    await expect(page.locator(".attachment-chip img[alt='draft.png']")).toBeVisible();
    const switchingMs = Date.now() - switching;
    const agyUrl = page.url();
    expect(await page.evaluate(async () => (await fetch("/api/sessions").then((response) => response.json())).length)).toBe(sessionCount);

    await page.route("**/api/sessions/*/backend", async (route) => {
      if (route.request().postDataJSON().backend === "pi") await route.fulfill({ status: 503, json: { error: "pi 尚未登录" } });
      else await route.continue();
    });
    await selector.getByRole("button", { name: "使用 pi 后端" }).click();
    await expect(page.getByRole("alert")).toContainText("pi 尚未登录");
    await expect(page).toHaveURL(agyUrl);
    await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("keep my draft");
    await expect(page.locator(".attachment-chip.file")).toContainText("draft.txt");
    await selector.getByRole("button", { name: "使用 agy 后端" }).click();
    await expect(page.locator(".backend-switch-error")).toHaveCount(0);
    await page.unroute("**/api/sessions/*/backend");

    // A one-off switch does not change the saved default or enable the dialog.
    await page.locator(".sidebar").getByRole("button", { name: "新建 Session", exact: true }).click();
    await expect(page).toHaveURL(/\/sessions\/pi:/, { timeout: 5_000 });
    await expect(selector.getByRole("button", { name: "使用 pi 后端" })).toHaveAttribute("aria-pressed", "true");
    expect(catalogRequests).toBe(0);
    console.log(JSON.stringify({ creationMs, switchingMs, catalogRequests }));
    releaseReads();
    await page.unrouteAll({ behavior: "wait" });

    // Each backend has its own saved default and its own native model list.
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const defaultModel = page.getByRole("button", { name: "新 Session 默认模型", exact: true });
    const defaultBackend = page.getByRole("button", { name: "新 Session 默认后端", exact: true });
    await expect(defaultModel).toHaveText("使用 pi 默认");
    await defaultModel.click();
    await page.getByRole("menuitemradio", { name: /Pi alternate/ }).click();
    await defaultBackend.click();
    await page.getByRole("menuitemradio", { name: "agy", exact: true }).click();
    await expect(defaultModel).toHaveText("使用 agy 默认");
    await expect(page.getByRole("button", { name: "新 Session 默认 effort", exact: true })).toHaveCount(0);
    await defaultModel.click();
    await page.getByRole("menuitemradio", { name: /Agy alternate/ }).click();
    if (splitThinking) {
      await page.getByRole("button", { name: "新 Session 默认 effort", exact: true }).click();
      await page.getByRole("menuitemradio", { name: "low", exact: true }).click();
    }
    await defaultBackend.click();
    await page.getByRole("menuitemradio", { name: "Codex", exact: true }).click();
    await expect(defaultModel).toHaveText("使用项目默认");
    await defaultBackend.click();
    await page.getByRole("menuitemradio", { name: "pi", exact: true }).click();
    await expect(defaultModel).toContainText("Pi alternate");
    await page.keyboard.press("Escape");
    const beforeDefaultCreation = page.url();
    await page.locator(".sidebar").getByRole("button", { name: "新建 Session", exact: true }).click();
    await expect(page).not.toHaveURL(beforeDefaultCreation);
    await expect(page.getByRole("button", { name: "模型", exact: true })).toContainText("Pi alternate");
    await selector.getByRole("button", { name: "使用 agy 后端" }).click();
    await expect(page.getByRole("button", { name: "模型", exact: true })).toContainText("Agy alternate");
    if (splitThinking) {
      await expect(thinking).toHaveText("Low");
      await thinking.click();
      await expect(page.getByRole("menuitemradio")).toHaveCount(2);
      await page.keyboard.press("Escape");
    }

    // Refreshing a changed catalog must not reset an unsent model selection.
    const modelButton = page.getByRole("button", { name: "模型", exact: true });
    await modelButton.click();
    await page.getByRole("menuitemradio", { name: /Fixture model/ }).click();
    if (splitThinking) {
      await expect(thinking).toHaveText("Medium");
      await thinking.click();
      await page.getByRole("menuitemradio", { name: "Xhigh", exact: true }).click();
    }
    await page.getByRole("textbox", { name: "消息", exact: true }).fill("keep model and draft");
    let refreshes = 0;
    await page.route("**/api/backends/agy?refresh=1", async (route) => {
      refreshes++;
      const response = await route.fetch();
      const catalog = await response.json();
      catalog.models.push({ ...catalog.models[0], id: "extra", model: "extra", displayName: "Newly available", isDefault: false });
      await route.fulfill({ response, json: catalog });
    });
    await modelButton.click();
    await page.getByRole("menuitem", { name: "刷新模型列表", exact: true }).click();
    await expect(page.getByRole("menuitemradio", { name: /Newly available/ })).toBeVisible();
    await expect(page.getByRole("menuitemradio", { name: /Fixture model/ })).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(modelButton).toContainText("Fixture model");
    await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("keep model and draft");
    expect(refreshes).toBe(1);
    await page.unrouteAll({ behavior: "wait" });

    // Once a conversation has history, the empty-state switch disappears.
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    await page.route("**/api/sessions/*/turns", async (route) => {
      await sendGate;
      await route.abort("connectionreset");
    }, { times: 1 });
    await composer.fill("hello");
    const request = page.waitForRequest("**/api/sessions/*/turns");
    await composer.press("Enter");
    try {
      expect(await composer.inputValue()).toBe("");
      await page.keyboard.insertText("、");
      expect((await request).postDataJSON().text).toBe("hello");
      expect(await composer.inputValue()).toBe("、");
      await expect(page.locator(".pending-user-message")).toContainText("hello");
    } finally {
      releaseSend();
    }
    const failed = page.locator('.pending-user-message[data-state="failed"]');
    const retry = failed.getByRole("button", { name: "发送失败，点击重试" });
    await expect(retry).toBeEnabled();
    await expect(failed.getByRole("button", { name: "复制用户消息" })).toBeVisible();
    await expect(composer).toHaveValue("、");
    await failed.screenshot({ path: test.info().outputPath("send-failed.png") });
    const retryRequest = page.waitForRequest("**/api/sessions/*/turns");
    await retry.click();
    const original = (await request).postDataJSON();
    const retried = (await retryRequest).postDataJSON();
    expect(retried.clientRequestId).not.toBe(original.clientRequestId);
    expect(retried).toEqual({ ...original, clientRequestId: retried.clientRequestId });
    await expect(page.locator(".user-message").filter({ hasText: "hello" })).toBeVisible();
    await expect(page.locator(".pending-user-message")).toHaveCount(0);
    if (splitThinking) await expect(page.getByText("Configured fixture-model / xhigh", { exact: true })).toBeVisible();
    await expect(page.locator(".session-header .breadcrumb strong")).toHaveText("AGY Native Title");
    await expect(page.locator(".sidebar").getByText("AGY Native Title", { exact: true })).toBeVisible();
    await expect(selector).toHaveCount(0);
    const threadId = page.url().split("/sessions/")[1]!;
    await expect.poll(() => page.evaluate(async (id) => {
      const session = await fetch(`/api/sessions/${id}`).then((response) => response.json());
      return session.thread.turns[0]?.status;
    }, threadId)).toBe("completed");
    await expect(composer).toHaveValue("、");

    // A failed attachment-only message stays in the timeline even with an empty editor.
    await composer.fill("");
    await page.route("**/api/sessions/*/turns", (route) => route.fulfill({ status: 503, json: { error: "Test rejection" } }), { times: 1 });
    await page.getByRole("textbox", { name: "消息", exact: true }).evaluate((input, data) => {
      const bytes = Uint8Array.from(atob(data), (value) => value.charCodeAt(0));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([bytes], "diagram.png", { type: "image/png" }));
      input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    }, imageData);
    await expect(page.locator(".attachment-chip img[alt='diagram.png']")).toBeVisible();
    const imageRequest = page.waitForRequest("**/api/sessions/*/turns");
    await page.getByRole("button", { name: "发送或执行命令", exact: true }).click();
    await expect(retry).toBeEnabled();
    await expect(failed.locator("img[alt='diagram.png']")).toBeVisible();
    await expect(page.locator(".attachment-chip")).toHaveCount(0);
    await composer.fill("下一条");
    const imageRetry = page.waitForRequest("**/api/sessions/*/turns");
    await retry.click();
    const sentImage = (await imageRequest).postDataJSON();
    expect(sentImage.attachmentIds).toHaveLength(1);
    expect((await imageRetry).postDataJSON()).toMatchObject({
      text: "", clientUserMessageId: sentImage.clientUserMessageId, attachmentIds: sentImage.attachmentIds,
    });
    await expect(page.getByText("Saw the image", { exact: true })).toBeVisible();
    await expect(page.locator(".pending-user-message")).toHaveCount(0);
    await expect(composer).toHaveValue("下一条");
    await page.reload();
    await expect(page.locator(".user-message img[alt='diagram.png']")).toBeVisible();
    await expect(page.locator(".session-header .breadcrumb strong")).toHaveText("AGY Native Title");

    await page.getByRole("textbox", { name: "消息", exact: true }).fill("wake");
    await page.getByRole("button", { name: "发送或执行命令", exact: true }).click();
    const readAgyTurns = () => page.evaluate(async (id) => {
      const { thread } = await fetch(`/api/sessions/${id}`).then((response) => response.json());
      return thread.turns.map((turn: { status: string; items: { type: string }[] }) => ({
        status: turn.status, hasUserMessage: turn.items.some((item) => item.type === "userMessage"),
      }));
    }, threadId);
    await expect.poll(readAgyTurns).toHaveLength(3);
    await expect.poll(async () => (await readAgyTurns()).at(-1)).toEqual({ status: "completed", hasUserMessage: true });
    const backgroundStatus = page.getByRole("status").filter({ hasText: "后台任务运行中" });
    await expect(backgroundStatus).toBeVisible();
    const warning = page.locator(".native-notice.warning").filter({ hasText: "Background check delayed." });
    await expect(warning).toBeVisible();
    await page.reload();
    await expect(warning).toBeVisible();
    const schedule = page.locator(".native-notice").filter({ hasText: "agy · task_schedule" });
    await schedule.locator("summary").click();
    await expect(schedule.locator("pre")).toContainText("18000");
    await expect(page.locator(".timeline-shell")).not.toContainText(/hidden-key|hidden-token|private-thought/);
    await expect(backgroundStatus).toBeVisible();
    await writeFile(path.join(directory, "wake-release"), "release");
    await expect(backgroundStatus).toHaveCount(0);
    await expect(page.getByText("Background job resumed", { exact: true })).toBeVisible();
    await expect.poll(async () => (await readAgyTurns()).slice(2)).toEqual([
      { status: "completed", hasUserMessage: true },
      { status: "completed", hasUserMessage: false },
    ]);

    await page.getByRole("textbox", { name: "消息", exact: true }).fill("hold");
    await page.getByRole("button", { name: "发送或执行命令", exact: true }).click();
    await page.getByRole("button", { name: "停止当前 Turn", exact: true }).click();
    await expect(page.locator(".turn-block").last().locator(".turn-footer")).toContainText("已中断");

    const main = page.locator("#main-session-pane");
    const mainInput = main.getByRole("textbox", { name: "消息", exact: true });
    await mainInput.fill("hold");
    await main.getByRole("button", { name: "发送或执行命令", exact: true }).click();
    await expect(main.getByRole("button", { name: "停止当前 Turn", exact: true })).toBeVisible();

    const sideChatCreated = page.waitForResponse("**/api/sessions/*/side-chat");
    await main.getByRole("button", { name: "从此处 Side Chat", exact: true }).first().click();
    const side = page.locator("#side-chat-pane");
    expect((await (await sideChatCreated).json()).threadId).toMatch(/^agy:/);
    await side.getByRole("textbox", { name: "消息", exact: true }).fill("verify-context");
    await side.getByRole("button", { name: "发送或执行命令", exact: true }).click();
    await expect(side.getByText("Inherited only the selected history", { exact: true })).toBeVisible();
    await side.getByRole("textbox", { name: "消息", exact: true }).fill("recall");
    await side.getByRole("button", { name: "发送或执行命令", exact: true }).click();
    await expect(side.locator(".turn-block").last().getByText("verify-context", { exact: true })).toBeVisible();
    await expect.poll(async () => (await readAgyTurns()).at(-1)?.status).toBe("inProgress");
    await side.getByRole("button", { name: "关闭 Side Chat", exact: true }).click();
    await expect(side).toHaveCount(0);

    await mainInput.fill("steer-now");
    await main.getByRole("button", { name: "Steer 当前 Turn 或排队 Slash 命令", exact: true }).click();
    const steered = main.locator(".turn-block").last();
    await expect(steered.locator(".user-message")).toHaveCount(2);
    await expect(steered.getByText("Steered the current turn", { exact: true })).toBeVisible();
    await expect(steered.locator(".turn-footer")).toBeVisible();

    await main.getByRole("button", { name: "从此轮之后 Fork", exact: true }).first().click();
    await expect(page).not.toHaveURL(new RegExp(`/sessions/${threadId}$`));
    await expect(page).toHaveURL(/\/sessions\/agy:/);
    await expect(main.locator(".turn-block")).toHaveCount(1);
    await mainInput.fill("verify-context");
    await main.getByRole("button", { name: "发送或执行命令", exact: true }).click();
    await expect(main.getByText("Inherited only the selected history", { exact: true })).toBeVisible();

    const table = [
      "| 模型（硬件 / 并发） | 方法 | 任务 / 轮次 | 固定 Agent Tokens | 辅助摘要 Tokens | 墙钟 E2E (s) | 有效吞吐 (tok/s) | vs Full | vs Summary | TTFT P50 / P95 (ms) | TPOT P50 / P95 (ms) | 压缩次数 / 总停顿 | Server 前缀命中 | Peak KV |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      "| **`Qwen3.8-27B`** (`C=16`, TP=1) | Full Context | 25 / 1,401 | 562,770 | 0 | 2,913.25 | 193.18 | 1.000× | 0.522× | 613.0 / 25,033.9 | 39.82 / 129.83 | 0 / 0.00 s | 4.90% | 100.00% |",
      "| **`Qwen3.8-27B`** (`C=16`, TP=1) | **SparseEngine SnapKV** | 25 / 1,401 | 562,770 | 0 | 1,435.12 | 392.14 | 2.030× | 1.060× | 541.8 / 915.1 | 33.13 / 40.04 | 29 / 3.71 s | 98.32% | 87.58% |",
    ].join("\n");
    const report = `# agy report\nOpen this line\n\n${table}\n\n![Local chart](diagram%20%231.png)\n\n[Source](./notes.txt#L2)\n\n<script>document.title = 'Injected'</script>\n\n## 运行记录\n\n${"Run complete.\n\n".repeat(30)}### 详细结果\n\nAll results are available.`;
    await writeFile(path.join(directory, "streamed-table.md"), table);
    await writeFile(path.join(directory, "报告 #1.md"), report);
    await writeFile(path.join(directory, "diagram #1.png"), Buffer.from(imageData, "base64"));
    await mainInput.fill("file-link");
    await main.getByRole("button", { name: "发送或执行命令", exact: true }).click();
    const chatTable = main.getByRole("region", { name: "表格", exact: true });
    const scrollLeft = await chatTable.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
      return element.scrollLeft;
    });
    expect(scrollLeft).toBeGreaterThan(0);
    await writeFile(path.join(directory, "table-release"), "release");
    await expect(main.getByRole("link", { name: "报告源码", exact: true })).toBeVisible();
    await expect(main.locator(".turn-block").last().locator(".turn-footer")).toBeVisible();
    expect(await chatTable.evaluate((element) => element.scrollLeft)).toBe(scrollLeft);
    const viewerPromise = page.waitForEvent("popup");
    await main.getByRole("link", { name: "报告源码", exact: true }).click();
    const viewer = await viewerPromise;
    await expect(viewer).toHaveURL(/\/code\?.*&line=2$/);
    expect(new URL(viewer.url()).searchParams.get("file")).toBe(path.join(directory, "报告 #1.md"));
    await expect(viewer.getByRole("textbox", { name: "文件内容" })).toContainText("Open this line");
    await viewer.close();
    const previewPromise = page.waitForEvent("popup");
    await main.getByRole("link", { name: "报告预览", exact: true }).click();
    const previewTab = await previewPromise;
    const markdown = previewTab.getByRole("article", { name: "Markdown 预览" });
    await expect(markdown.getByRole("heading", { name: "agy report" })).toBeVisible();
    const tableScroll = markdown.getByRole("region", { name: "表格", exact: true });
    const lastColumn = tableScroll.getByRole("cell", { name: "87.58%", exact: true });
    await expect(lastColumn).toBeVisible();
    await previewTab.setViewportSize({ width: 390, height: 844 });
    expect(await tableScroll.evaluate((node) => node.scrollWidth)).toBeGreaterThan(await tableScroll.evaluate((node) => node.clientWidth));
    expect(await markdown.evaluate((node) => node.scrollWidth)).toBe(await markdown.evaluate((node) => node.clientWidth));
    const value = tableScroll.getByRole("cell", { name: "613.0 / 25,033.9", exact: true });
    await expect(value).toHaveCSS("text-align", "right");
    expect(await value.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getClientRects().length;
    })).toBe(1);
    await expect(lastColumn).not.toBeInViewport();
    await lastColumn.scrollIntoViewIfNeeded();
    await expect(lastColumn).toBeInViewport();
    await expect.poll(() => markdown.getByRole("img", { name: "Local chart" }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    const sourceUrl = new URL((await markdown.getByRole("link", { name: "Source" }).getAttribute("href"))!, previewTab.url());
    expect(sourceUrl.searchParams.get("file")).toBe(path.join(directory, "notes.txt"));
    expect(sourceUrl.searchParams.get("line")).toBe("2");
    await expect(markdown.locator("script")).toHaveCount(0);
    const section = markdown.getByRole("heading", { name: "详细结果", exact: true });
    await expect(section).not.toBeInViewport();
    await previewTab.getByRole("button", { name: "目录", exact: true }).click();
    await expect(previewTab.getByRole("menuitem", { name: "运行记录", exact: true })).toBeVisible();
    await previewTab.getByRole("menuitem", { name: "详细结果", exact: true }).click();
    await expect(section).toBeInViewport();
    await previewTab.getByRole("button", { name: "源码", exact: true }).click();
    await previewTab.getByRole("textbox", { name: "文件内容" }).fill("# Unsaved Markdown");
    await previewTab.getByRole("button", { name: "预览", exact: true }).click();
    await expect(markdown.getByRole("heading", { name: "Unsaved Markdown" })).toBeVisible();
    await expect(previewTab.getByRole("status")).toHaveText("未保存");
    await previewTab.getByRole("button", { name: "目录", exact: true }).click();
    await expect(previewTab.getByRole("menuitem", { name: "Unsaved Markdown", exact: true })).toBeVisible();
    await previewTab.close();
    const imageUrl = await main.getByRole("link", { name: "图表", exact: true }).getAttribute("href");
    expect(imageUrl).toMatch(/\/api\/local-paths\//);
    const imageResponse = await page.request.get(imageUrl!);
    expect(imageResponse.headers()["content-type"]).toContain("image/png");

    // A plugin-initiated run is visible through the same live UI as user turns.
    await page.locator(".sidebar").getByRole("button", { name: "新建 Session", exact: true }).click();
    await expect(page).toHaveURL(/\/sessions\/pi:/);
    await page.getByRole("textbox", { name: "消息", exact: true }).fill("wake");
    await page.getByRole("button", { name: "发送或执行命令", exact: true }).click();
    await expect(page.getByText("Background job resumed", { exact: true })).toBeVisible();
    await expect(page.getByText("Retrying background check.", { exact: true })).toBeVisible();
    await expect(page.getByText("pi · unified-exec-completed", { exact: true })).toBeVisible();
    const piId = page.url().split("/sessions/")[1]!;
    await expect.poll(() => page.evaluate(async (id) => {
      const session = await fetch(`/api/sessions/${id}`).then((response) => response.json());
      return { turns: session.thread.turns.map((turn: any) => turn.status), state: session.runtime.state };
    }, piId)).toEqual({ turns: ["completed", "completed"], state: "justFinished" });
  } finally {
    releaseReads();
    await page.unrouteAll({ behavior: "wait" });
    await rm(directory, { recursive: true, force: true });
  }
});

test("finishes a backend switch in the sidebar without navigating away from the user's newer selection", async ({ page }) => {
  test.skip(process.env.CODEX_WEB_E2E_FIXTURE_BACKENDS !== "1", "Requires isolated pi and agy CLI fixtures");
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "web-switch-navigation-")));
  let releaseSwitch = () => {};
  const switchGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
  let switchCompleted = () => {};
  const completed = new Promise<void>((resolve) => { switchCompleted = resolve; });
  let replacementId = "";
  await page.addInitScript(() => {
    localStorage.setItem("codex-web:composer-preferences:v1", JSON.stringify({ version: 1, state: { defaultBackend: "pi", askBackendOnNewSession: false } }));
  });
  try {
    await page.goto("/");
    await expect(page.locator(".empty-workspace").or(page.locator(".sidebar"))).toBeVisible();
    const project = await page.evaluate(async (projectPath) => {
      const bootstrap = await fetch("/api/bootstrap").then((response) => response.json());
      return fetch("/api/projects", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": bootstrap.csrfToken }, body: JSON.stringify({ path: projectPath, clientRequestId: crypto.randomUUID() }) }).then((response) => response.json());
    }, directory);
    await page.reload();
    await page.getByRole("button", { name: "项目", exact: true }).click();
    const newSession = page.getByRole("button", { name: `在 ${project.name} 新建 Session`, exact: true });
    await newSession.click();
    await expect(page).toHaveURL(/\/sessions\/pi:/);
    await expect(page.locator(".project-group").filter({ has: newSession }).locator('.session-row[aria-current="page"]')).toBeVisible();
    const sourceUrl = page.url(), sourceId = sourceUrl.split("/sessions/")[1]!;
    await page.getByRole("textbox", { name: "消息", exact: true }).fill("draft stays with the replacement");
    await newSession.click();
    await expect(page).not.toHaveURL(sourceUrl);
    const targetUrl = page.url(), targetId = targetUrl.split("/sessions/")[1]!;
    await page.locator(`.session-row-shell[data-thread-id="${sourceId}"] .session-row`).click();
    await expect(page).toHaveURL(sourceUrl);
    await page.route("**/api/sessions/*/backend", async (route) => {
      const response = await route.fetch();
      replacementId = (await response.json()).thread.id;
      await switchGate;
      await route.fulfill({ response });
      switchCompleted();
    });
    await page.getByRole("button", { name: "使用 agy 后端", exact: true }).click();
    await page.locator(`.session-row-shell[data-thread-id="${targetId}"] .session-row`).click();
    await expect(page).toHaveURL(targetUrl);
    releaseSwitch();
    await completed;
    await expect.poll(() => page.evaluate((id) => {
      return !!document.querySelector(`.session-row-shell[data-thread-id="${id}"]`);
    }, replacementId)).toBe(true);
    await expect(page).toHaveURL(targetUrl);
    await page.locator(`.session-row-shell[data-thread-id="${replacementId}"] .session-row`).click();
    await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("draft stays with the replacement");
  } finally {
    releaseSwitch();
    await page.unrouteAll({ behavior: "wait" });
    await rm(directory, { recursive: true, force: true });
  }
});
