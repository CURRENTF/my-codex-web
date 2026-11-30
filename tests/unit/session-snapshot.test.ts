import { describe, expect, it } from "vitest";
import type { Thread } from "@codex-web/codex-schema/v2/Thread";
import { mergeSessionSnapshot } from "../../apps/server/src/services/session-service.js";

function thread(turns: Thread["turns"]): Thread {
  return {
    id: "thread-1",
    preview: "test",
    modelProvider: "openai",
    createdAt: 1,
    updatedAt: 2,
    status: { type: "notLoaded" },
    path: null,
    cwd: "/tmp/project",
    cliVersion: "test",
    source: "appServer",
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: "test",
    ephemeral: false,
    forkedFromId: null,
    turns,
  };
}

describe("session snapshot merge", () => {
  it("keeps persisted Turn order when a newer live Turn is first in the cache", () => {
    const older = { id: "turn-1", status: "completed" as const, itemsView: "full" as const, error: null, startedAt: 1, completedAt: 2, durationMs: 1_000, items: [] };
    const newer = { ...older, id: "turn-2", startedAt: 3, completedAt: 4 };
    const persisted = thread([older, newer]);
    const cached = thread([newer, older]);

    expect(mergeSessionSnapshot(persisted, cached).turns.map((turn) => turn.id)).toEqual(["turn-1", "turn-2"]);
  });

  it("places a live Turn missing from persisted history by its start time", () => {
    const older = { id: "turn-1", status: "completed" as const, itemsView: "full" as const, error: null, startedAt: 1, completedAt: 2, durationMs: 1_000, items: [] };
    const newer = { ...older, id: "turn-3", startedAt: 5, completedAt: 6 };
    const live = { ...older, id: "turn-2", status: "inProgress" as const, startedAt: 3, completedAt: null, durationMs: null };

    expect(mergeSessionSnapshot(thread([older, newer]), thread([live, older, newer])).turns.map((turn) => turn.id))
      .toEqual(["turn-1", "turn-2", "turn-3"]);
  });

  it("drops the retired assistant ID seen in the Web snapshot once later history has persisted", () => {
    const canonical = { type: "agentMessage" as const, id: "msg_0259e6828645d995016aad212c94d487d08b70c6fdf2a04c11", text: "我先确认仓库位置，查看 README、配置和测试入口，整理出能直接执行的使用与测试步骤。", phase: "commentary" as const };
    const retired = { ...canonical, id: "msg_08875be5819035fd016aad2126b0d887d0bc779b87c12fc4fc", text: "我先确认仓库位置" };
    const stable = thread([{ id: "turn-1", status: "inProgress", itemsView: "full", error: null, startedAt: 1, completedAt: null, durationMs: null, items: [canonical] }]);
    const cached = thread([{ ...stable.turns[0]!, items: [retired, canonical] }]);
    expect(mergeSessionSnapshot(stable, cached).turns[0]?.items).toEqual([canonical]);
  });

  it.each([false, true])("does not duplicate a steer message moved across tool anchors (changed item ID: %s)", (changedId) => {
    const user = { type: "userMessage" as const, id: "user-1", clientId: "client-1", content: [{ type: "text" as const, text: "带上所有更新", text_elements: [] }] };
    const tools = [1, 2, 3].map((n) => ({ type: "reasoning" as const, id: `tool-${n}`, summary: [`step ${n}`], content: [] }));
    const stable = thread([{ id: "turn-1", status: "inProgress", itemsView: "full", error: null, startedAt: 1, completedAt: null, durationMs: null, items: [...tools, user] }]);
    const live = thread([{ ...stable.turns[0]!, items: [{ ...user, id: changedId ? "live-user" : user.id }, ...tools] }]);

    const merged = mergeSessionSnapshot(stable, live);
    expect(merged.turns[0]?.items.map((item) => item.type === "userMessage" ? item.clientId : item.id)).toEqual([...tools.map((item) => item.id), "client-1"]);
    expect(mergeSessionSnapshot(stable, merged)).toEqual(merged);
  });

  it("repairs cached duplicate identities without removing separate identical submissions", () => {
    const user = { type: "userMessage" as const, id: "user-1", clientId: "client-1", content: [{ type: "text" as const, text: "继续", text_elements: [] }] };
    const second = { ...user, id: "user-2", clientId: "client-2" };
    const stable = thread([{ id: "turn-1", status: "inProgress", itemsView: "full", error: null, startedAt: 1, completedAt: null, durationMs: null, items: [user, second] }]);
    const live = thread([{ ...stable.turns[0]!, items: [user, user, second] }]);
    expect(mergeSessionSnapshot(stable, live).turns[0]?.items).toEqual([user, second]);
  });

  it("keeps live tool items that stable thread history omits", () => {
    const stable = thread([{
      id: "turn-1",
      status: "completed",
      itemsView: "full",
      error: null,
      startedAt: 1,
      completedAt: 2,
      durationMs: 1_000,
      items: [
        { type: "userMessage", id: "user-1", content: [{ type: "text", text: "run it", text_elements: [] }] },
        { type: "agentMessage", id: "agent-1", text: "done", phase: "final_answer" },
      ],
    }]);
    const live = thread([{
      ...stable.turns[0]!,
      items: [
        { ...stable.turns[0]!.items[0]!, id: "live-user-1" },
        { type: "agentMessage", id: "live-preamble-1", text: "I will run it.", phase: "commentary" },
        {
          type: "commandExecution",
          id: "command-1",
          command: "/bin/zsh -lc 'printf ok'",
          cwd: "/tmp/project",
          processId: null,
          status: "completed",
          commandActions: [],
          aggregatedOutput: "ok",
          exitCode: 0,
          durationMs: 10,
        },
        { ...stable.turns[0]!.items[1]!, id: "live-agent-1" },
      ],
    }]);

    const merged = mergeSessionSnapshot(stable, live);

    expect(merged.turns[0]?.items.map((item) => item.type)).toEqual([
      "userMessage",
      "agentMessage",
      "commandExecution",
      "agentMessage",
    ]);
    expect(merged.turns[0]?.items[2]).toMatchObject({ type: "commandExecution", aggregatedOutput: "ok", exitCode: 0 });
    expect(merged.turns[0]?.items).toHaveLength(4);
  });

  it("preserves stable ordering and deduplicates tools whose ids changed", () => {
    const command = {
      type: "commandExecution" as const,
      id: "stable-command",
      command: "printf ok",
      cwd: "/tmp/project",
      processId: null,
      status: "completed" as const,
      commandActions: [],
      aggregatedOutput: "ok",
      exitCode: 0,
      durationMs: 10,
    };
    const stable = thread([{ id: "turn-1", status: "completed", itemsView: "full", error: null, startedAt: 1, completedAt: 2, durationMs: 1_000, items: [
      { type: "userMessage", id: "stable-user", content: [{ type: "text", text: "run", text_elements: [] }] },
      command,
      { type: "agentMessage", id: "stable-agent", text: "done", phase: "final_answer" },
    ] }]);
    const live = thread([{ ...stable.turns[0]!, items: [
      { ...stable.turns[0]!.items[0]!, id: "live-user" },
      { ...command, id: "live-command", aggregatedOutput: null, exitCode: null, durationMs: null },
      { ...stable.turns[0]!.items[2]!, id: "live-agent" },
    ] }]);

    const merged = mergeSessionSnapshot(stable, live).turns[0]!.items;

    expect(merged.map((item) => item.type)).toEqual(["userMessage", "commandExecution", "agentMessage"]);
    expect(merged.filter((item) => item.type === "commandExecution")).toHaveLength(1);
    expect(merged[1]).toMatchObject({ aggregatedOutput: "ok", exitCode: 0 });
  });

  it("deduplicates live and response user items by client ID when their generated item IDs differ", () => {
    const stable = thread([{ id: "turn-1", status: "inProgress", itemsView: "full", error: null, startedAt: 1, completedAt: null, durationMs: null, items: [{
      type: "userMessage",
      id: "response-user",
      clientId: "client-message-1",
      content: [
        { type: "text", text: "inspect", text_elements: [] },
        { type: "mention", name: "sample.txt", path: "/server/sample.txt" },
      ],
    }] }]);
    const live = thread([{ ...stable.turns[0]!, items: [{
      ...stable.turns[0]!.items[0]!,
      id: "event-user",
    }] }]);

    const users = mergeSessionSnapshot(stable, live).turns[0]!.items.filter((item) => item.type === "userMessage");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ clientId: "client-message-1" });
  });

  it("merges streamed command output with a completion item that omits its first delta", () => {
    const completed = thread([{ id: "turn-1", status: "completed", itemsView: "full", error: null, startedAt: 1, completedAt: 2, durationMs: 1_000, items: [{
      type: "commandExecution", id: "command-1", command: "run", cwd: "/tmp/project", processId: null,
      status: "completed", commandActions: [], aggregatedOutput: "LINE_2\nLINE_3\n", exitCode: 0, durationMs: 10,
    }] }]);
    const streamed = thread([{ ...completed.turns[0]!, status: "inProgress", completedAt: null, durationMs: null, items: [{
      type: "commandExecution", id: "command-1", command: "run", cwd: "/tmp/project", processId: null,
      status: "inProgress", commandActions: [], aggregatedOutput: "LINE_1\nLINE_2\nLINE_3\n", exitCode: null, durationMs: null,
    }] }]);

    expect(mergeSessionSnapshot(completed, streamed).turns[0]?.items[0]).toMatchObject({
      status: "completed",
      aggregatedOutput: "LINE_1\nLINE_2\nLINE_3\n",
      exitCode: 0,
    });
  });

  it("coalesces plan updates with the same item id and keeps the live final state", () => {
    const stable = thread([{ id: "turn-1", status: "completed", itemsView: "full", error: null, startedAt: 1, completedAt: 2, durationMs: 1_000, items: [{
      type: "plan", id: "turn-plan:turn-1", text: "[~] Run command\n[ ] Report result",
    }] }]);
    const live = thread([{ ...stable.turns[0]!, items: [{
      type: "plan", id: "turn-plan:turn-1", text: "[x] Run command\n[x] Report result",
    }] }]);

    const items = mergeSessionSnapshot(stable, live).turns[0]!.items;
    expect(items).toEqual([{ type: "plan", id: "turn-plan:turn-1", text: "[x] Run command\n[x] Report result" }]);
  });

  it("keeps a second identical command after an exact-id command match", () => {
    const command = (id: string) => ({
      type: "commandExecution" as const, id, command: "npm test", cwd: "/tmp/project", processId: null,
      status: "completed" as const, commandActions: [], aggregatedOutput: "ok", exitCode: 0, durationMs: 10,
    });
    const stable = thread([{ id: "turn-1", status: "completed", itemsView: "full", error: null, startedAt: 1, completedAt: 2, durationMs: 1_000, items: [command("command-1")] }]);
    const live = thread([{ ...stable.turns[0]!, items: [command("command-1"), command("command-2")] }]);

    expect(mergeSessionSnapshot(stable, live).turns[0]?.items.map((item) => item.id)).toEqual(["command-1", "command-2"]);
  });

  it("terminalizes cached tool items when interrupted history omits them", () => {
    const interrupted = thread([{
      id: "turn-1",
      status: "interrupted",
      itemsView: "full",
      error: null,
      startedAt: 1,
      completedAt: 2,
      durationMs: 1_000,
      items: [],
    }]);
    const live = thread([{
      ...interrupted.turns[0]!,
      status: "inProgress",
      completedAt: null,
      durationMs: null,
      items: [{
        type: "commandExecution",
        id: "command-1",
        command: "sleep 30",
        cwd: "/tmp/project",
        processId: null,
        status: "inProgress",
        commandActions: [],
        aggregatedOutput: "started\n",
        exitCode: null,
        durationMs: null,
      }],
    }]);

    expect(mergeSessionSnapshot(interrupted, live).turns[0]?.items[0]).toMatchObject({
      type: "commandExecution",
      status: "interrupted",
      aggregatedOutput: "started\n",
    });
  });

  it("preserves a command that exits naturally after its Turn was interrupted", () => {
    const interrupted = thread([{
      id: "turn-1",
      status: "interrupted",
      itemsView: "full",
      error: null,
      startedAt: 1,
      completedAt: 13,
      durationMs: 12_000,
      items: [{
        type: "commandExecution",
        id: "command-1",
        command: "sleep 45",
        cwd: "/tmp/project",
        processId: null,
        status: "completed",
        commandActions: [],
        aggregatedOutput: "",
        exitCode: 0,
        durationMs: 45_000,
      }],
    }]);

    const merged = mergeSessionSnapshot(interrupted, interrupted);
    expect(merged.turns[0]).toMatchObject({ status: "interrupted" });
    expect(merged.turns[0]?.items[0]).toMatchObject({
      type: "commandExecution",
      status: "completed",
      exitCode: 0,
      durationMs: 45_000,
    });
  });
});
