import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SessionSettings } from "@codex-web/shared-types";
import { api, newClientRequestId, type SessionPayload } from "../../lib/api";

export type TeamModel = { model: string; reasoning: string };

export function useTeamModel(threadId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ["team-model", threadId],
    mutationFn: (choice: TeamModel) => api<SessionSettings>(`/api/teams/members/${threadId}/model`, {
      method: "PATCH", body: JSON.stringify({ ...choice, clientRequestId: newClientRequestId() }),
    }),
    onSuccess: settings => {
      client.setQueryData<SessionPayload>(["session", threadId], current => current && { ...current, settings });
    },
  });
}
