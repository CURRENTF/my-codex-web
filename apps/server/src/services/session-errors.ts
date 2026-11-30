import { isThreadMaterializationRace, JsonRpcError } from "@codex-web/codex-adapter";
import { AppError } from "../infra/app-error.js";

export class SteerConflictError extends AppError {
  constructor() { super(409, "turn_finished", "The active turn finished before the steer message could be sent"); }
}

export class ForkBoundaryError extends AppError {
  constructor(message: string) { super(409, "invalid_fork_boundary", message); }
}

export class ActiveTurnConflictError extends AppError {
  constructor(operation: string) { super(409, "active_turn", `${operation} is unavailable while a Turn is active`); }
}

export class ActiveTurnIdentityError extends AppError {
  constructor() { super(409, "active_turn_unknown", "The active Turn could not be identified; refresh the Session and retry Interrupt"); }
}

export class ProjectUnavailableError extends AppError {
  constructor() { super(409, "project_unavailable", "Project directory is unavailable"); }
}

export class SessionDisconnectedError extends AppError {
  constructor(operation: string) { super(409, "session_disconnected", `${operation} is unavailable until the Session has been reconciled after reconnecting`); }
}

export class UncertainTurnAppliedError extends AppError {
  constructor() { super(409, "uncertain_turn_applied", "The previously unconfirmed Turn appeared in the Session; duplicate sending was cancelled"); }
}

export class SideChatCloseTimeoutError extends AppError {
  constructor() { super(409, "side_chat_still_running", "Side Chat is still running and could not be closed safely; retry after the current Turn finishes"); }
}

export class ReconciliationPendingError extends AppError {
  constructor() { super(500, null, "Observed Codex children are still materializing; reconnect reconciliation will retry"); }
}

export class UnknownSkillError extends AppError {
  constructor(readonly skillNames: string[]) {
    super(400, "unknown_skill", `Unknown or disabled Skill: ${skillNames.join(", ")}`, { skillNames });
  }
}

export function isUnmaterializedSessionReadError(error: unknown): boolean {
  return isThreadMaterializationRace(error);
}

export function isSteerTurnConflictError(error: unknown): boolean {
  if (!(error instanceof JsonRpcError)) return false;
  return /no active turn|active turn.*(?:not found|finished|completed)|expected.?turn.?id.*(?:mismatch|does not match)|turn\b.*\bis not active/i.test(error.message);
}
