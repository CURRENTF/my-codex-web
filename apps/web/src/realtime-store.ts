import type { StateCreator } from "zustand";
import type { AppStore, RealtimeState } from "./store-types";

export const createRealtimeSlice: StateCreator<AppStore, [], [], RealtimeState> = (set) => ({
  codexConnectionState: "connected",
  codexAvailable: true,
  connectionState: "connecting",
  lastEventSeq: 0,
  runtimes: {},
  sideChats: {},
  subagents: {},
  deltas: {},
  pendingRequests: {},
  initialize: (runtimes, sideChats, deltas = {}, pendingRequests = [], connectionState = "connected", eventSeq = 0, sessionPrefills = {}, subagents = []) => set((state) => {
    const drafts = { ...state.drafts };
    const injectedPrefills = { ...state.injectedPrefills };
    for (const [threadId, injected] of Object.entries(injectedPrefills)) {
      if (sessionPrefills[threadId] !== undefined) continue;
      if (drafts[threadId] === injected) delete drafts[threadId];
      delete injectedPrefills[threadId];
    }
    for (const [threadId, prefill] of Object.entries(sessionPrefills)) {
      if (!prefill) continue;
      const injected = injectedPrefills[threadId];
      if (!Object.hasOwn(drafts, threadId) || (injected !== undefined && drafts[threadId] === injected)) {
        drafts[threadId] = prefill;
        injectedPrefills[threadId] = prefill;
      }
    }
    return {
      connectionState,
      lastEventSeq: eventSeq,
      runtimes: Object.fromEntries(runtimes.map((runtime) => [runtime.threadId, runtime])),
      sideChats: Object.fromEntries(sideChats.map((runtime) => [runtime.threadId, runtime])),
      subagents: Object.fromEntries(subagents.map((runtime) => [runtime.threadId, runtime])),
      deltas,
      pendingRequests: Object.fromEntries(pendingRequests.map((request) => [request.id, request])),
      drafts,
      injectedPrefills,
    };
  }),
  markDisconnected: () => set((state) => ({
    connectionState: "disconnected",
    runtimes: Object.fromEntries(Object.entries(state.runtimes).map(([threadId, runtime]) => [threadId, {
      ...runtime,
      state: "disconnected" as const,
      activeTurnId: undefined,
    }])),
    subagents: Object.fromEntries(Object.entries(state.subagents).map(([threadId, runtime]) => {
      const active = runtime.state === "running" || runtime.state === "waitingForInput" || runtime.agentStatus === "pendingInit" || runtime.agentStatus === "running";
      return [threadId, active ? { ...runtime, state: "disconnected" as const, activeTurnId: undefined } : runtime];
    })),
  })),
  consume: (event) => set((state) => {
    if (event.seq <= state.lastEventSeq) return state;
    const sequenced = { lastEventSeq: event.seq };
    if (event.type === "backend.connection.changed") {
      const payload = event.payload;
      if (payload.backend !== "codex") return sequenced;
      return { ...sequenced, codexConnectionState: payload.state, codexAvailable: payload.state === "connected" && payload.available !== false };
    }
    if (event.type === "connection.changed") {
      const connectionState = event.payload.state;
      return connectionState ? { ...sequenced, connectionState } : sequenced;
    }
    if (event.type === "runtime.changed") {
      const runtime = event.payload;
      return { ...sequenced, runtimes: { ...state.runtimes, [runtime.threadId]: runtime } };
    }
    if (event.type === "subagent.changed") {
      const subagent = event.payload;
      return { ...sequenced, subagents: { ...state.subagents, [subagent.threadId]: subagent } };
    }
    if (event.type === "turn.started" && event.threadId) {
      const injected = state.injectedPrefills[event.threadId];
      const drafts = { ...state.drafts };
      const injectedPrefills = { ...state.injectedPrefills };
      if (injected !== undefined && drafts[event.threadId] === injected) delete drafts[event.threadId];
      if (injected !== undefined) delete injectedPrefills[event.threadId];
      return injected !== undefined ? { ...sequenced, drafts, injectedPrefills } : sequenced;
    }
    if (event.type === "uncertainTurn.applied" && event.threadId) {
      const pending = state.pendingSubmissions[event.threadId];
      if (!pending) return sequenced;
      const drafts = { ...state.drafts };
      const pendingSubmissions = { ...state.pendingSubmissions };
      if (drafts[event.threadId] === pending.draft) delete drafts[event.threadId];
      delete pendingSubmissions[event.threadId];
      const messages = state.optimisticUserMessages[event.threadId] ?? [];
      return {
        ...sequenced,
        drafts,
        pendingSubmissions,
        optimisticUserMessages: {
          ...state.optimisticUserMessages,
          [event.threadId]: messages.map((message) => message.clientUserMessageId === pending.clientUserMessageId
            ? { ...message, state: "queued" as const }
            : message),
        },
      };
    }
    if (event.type === "sideChat.created") {
      const sideChat = event.payload;
      return { ...sequenced, sideChats: { ...state.sideChats, [sideChat.threadId]: sideChat } };
    }
    if (event.type === "sideChat.closed" && event.sideChatId) {
      const sideChats = { ...state.sideChats }; delete sideChats[event.sideChatId]; return { ...sequenced, sideChats };
    }
    if (event.type === "item.delta") {
      const payload = event.payload;
      if (!payload.itemId || !payload.delta) return sequenced;
      return { ...sequenced, deltas: { ...state.deltas, [payload.itemId]: (state.deltas[payload.itemId] ?? "") + payload.delta } };
    }
    if (event.type === "item.upserted") {
      const payload = event.payload;
      const itemId = payload.item?.id;
      if (!itemId || (!payload.completed && payload.completedAtMs === undefined) || state.deltas[itemId] === undefined) {
        return sequenced;
      }
      const deltas = { ...state.deltas }; delete deltas[itemId];
      return { ...sequenced, deltas };
    }
    if (event.type === "pendingRequest.created") {
      const pending = event.payload;
      return { ...sequenced, pendingRequests: { ...state.pendingRequests, [pending.id]: pending } };
    }
    if (event.type === "pendingRequest.resolved") {
      const { id } = event.payload; const pendingRequests = { ...state.pendingRequests }; delete pendingRequests[id]; return { ...sequenced, pendingRequests };
    }
    return sequenced;
  }),
});
