import { create } from "zustand";
import { createComposerSlice } from "./composer-store";
import { createRealtimeSlice } from "./realtime-store";
import type { AppStore } from "./store-types";

export type { MessageDelivery, OptimisticUserMessage, QueuedMessageSettings, QueuedSlashCommand, QueuedSubmission, QueuedUserMessage } from "./store-types";

export const useAppStore = create<AppStore>((...args) => ({
  ...createRealtimeSlice(...args),
  ...createComposerSlice(...args),
}));
