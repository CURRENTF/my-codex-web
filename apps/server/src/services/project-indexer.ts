import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Project } from "@codex-web/shared-types";
import type { AgentBackend } from "../backends/agent-backend.js";
import { Repositories } from "../persistence/database.js";
import { KeyedOperationLock } from "../infra/keyed-operation-lock.js";

export function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function longestProjectMatch(cwd: string, projects: Project[]): Project | null {
  return projects
    .filter((project) => isPathInside(cwd, project.canonicalPath))
    .sort((left, right) => right.canonicalPath.length - left.canonicalPath.length)[0] ?? null;
}

export class ProjectIndexer extends EventEmitter {
  private scanning: Promise<void> | null = null;
  private scanAgain = false;
  private readonly archivedSessions = new Set<string>();
  private readonly pendingThreadSources = new Set<string>();

  constructor(
    private readonly repositories: Repositories,
    private readonly adapter: AgentBackend,
    private readonly projectLocks = new KeyedOperationLock(),
  ) { super(); }

  async addProject(rootPath: string, displayName?: string): Promise<Project> {
    if (!path.isAbsolute(rootPath)) throw new Error("Project path must be absolute");
    if (!(await stat(rootPath)).isDirectory()) throw new Error("Project path must be a directory");
    const canonicalPath = await realpath(rootPath);
    const existing = this.repositories.getProjectByCanonicalPath(canonicalPath);
    if (existing) return existing;
    const projects = this.repositories.listProjects();
    const project: Project = {
      id: randomUUID(),
      name: displayName?.trim() || path.basename(canonicalPath),
      rootPath,
      canonicalPath,
      orderIndex: projects.reduce((maximum, project) => Math.max(maximum, project.orderIndex), -1) + 1,
      defaultModel: null,
      defaultReasoning: null,
      defaultAccessMode: "fullAccess",
      createdAt: Date.now(),
      lastOpenedAt: Date.now(),
      available: true,
    };
    this.repositories.insertProject(project);
    try {
      await this.scanRoot(project);
    } catch (error) {
      this.repositories.deleteProject(project.id);
      throw error;
    }
    this.scanAllInBackground();
    return project;
  }

  async scanRoot(project: Project): Promise<void> {
    return this.projectLocks.withKey(project.id, async () => {
      if (!this.repositories.getProject(project.id)) throw new Error("Project not found");
      const now = Date.now();
      let cursor: string | null = null;
      do {
        const response = await this.adapter.listSessions({ cwd: project.canonicalPath, cursor, limit: 100 });
        for (const thread of response.data) {
          if (this.discoveryBlocked(thread.id, thread.threadSource)) continue;
          const existing = this.repositories.getProjectSession(thread.id);
          if (existing?.origin === "manual" && existing.project_id !== project.id) continue;
          this.repositories.upsertProjectSession({
            thread_id: thread.id,
            project_id: project.id,
            cwd_snapshot: thread.cwd,
            source_kind: thread.sourceKind,
            origin: existing?.origin ?? "discovered",
            parent_thread_id: existing?.parent_thread_id ?? thread.forkedFromId,
            fork_turn_id: existing?.fork_turn_id ?? null,
            summary_title: thread.name || thread.preview || "Untitled session",
            summary_preview: thread.preview,
            summary_created_at: thread.createdAt * 1_000,
            summary_updated_at: thread.updatedAt * 1_000,
            added_at: existing?.added_at ?? now,
            last_seen_at: now,
          });
        }
        cursor = response.nextCursor;
      } while (cursor);
    });
  }

  async scanStartupRoots(): Promise<void> {
    const projects = this.repositories.listProjects().filter((project) => project.available);
    await Promise.all(projects.map((project) => this.scanRoot(project)));
  }

  async scanAll(): Promise<void> {
    if (this.scanning) {
      this.scanAgain = true;
      return this.scanning;
    }
    this.scanning = (async () => {
      do {
        this.scanAgain = false;
        await this.performScanAll();
        this.emit("scanComplete");
      } while (this.scanAgain);
    })().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  scanAllInBackground(): void {
    void this.scanAll().catch((error: unknown) => this.emit("scanError", error));
  }

  private async performScanAll(): Promise<void> {
    const projects = await Promise.all(this.repositories.listProjects().map(async (project) => ({
      ...project,
      canonicalPath: await realpath(project.canonicalPath).catch(() => project.canonicalPath),
    })));
    let cursor: string | null = null;
    const now = Date.now();
    do {
      const response = await this.adapter.listSessions({ cursor, limit: 100 });
      for (const thread of response.data) {
        if (this.discoveryBlocked(thread.id, thread.threadSource)) continue;
        const canonicalCwd = await realpath(thread.cwd).catch(() => thread.cwd);
        const project = longestProjectMatch(canonicalCwd, projects);
        if (!project) continue;
        const observedMapping = this.repositories.getProjectSession(thread.id);
        const observedTargetProjectId = observedMapping?.origin === "manual" ? observedMapping.project_id : project.id;
        await this.projectLocks.withKeys([project.id, observedTargetProjectId], async () => {
          if (this.discoveryBlocked(thread.id, thread.threadSource)) return;
          if (!this.repositories.getProject(project.id)) return;
          const existing = this.repositories.getProjectSession(thread.id);
          const targetProjectId = existing?.origin === "manual" ? existing.project_id : project.id;
          if (targetProjectId !== project.id && targetProjectId !== observedTargetProjectId) return;
          if (!this.repositories.getProject(targetProjectId)) return;
          this.repositories.upsertProjectSession({
            thread_id: thread.id,
            project_id: targetProjectId,
            cwd_snapshot: canonicalCwd,
            source_kind: thread.sourceKind,
            origin: existing?.origin ?? "discovered",
            parent_thread_id: existing?.parent_thread_id ?? thread.forkedFromId,
            fork_turn_id: existing?.fork_turn_id ?? null,
            summary_title: thread.name || thread.preview || "Untitled session",
            summary_preview: thread.preview,
            summary_created_at: thread.createdAt * 1_000,
            summary_updated_at: thread.updatedAt * 1_000,
            added_at: existing?.added_at ?? now,
            last_seen_at: now,
          });
        });
      }
      cursor = response.nextCursor;
    } while (cursor);
  }

  withProjectLock<T>(projectId: string, action: () => Promise<T>): Promise<T> {
    return this.projectLocks.withKey(projectId, action);
  }

  withProjectLocks<T>(projectIds: string[], action: () => Promise<T>): Promise<T> {
    return this.projectLocks.withKeys(projectIds, action);
  }

  markThreadSourcePending(threadSource: string): void {
    this.pendingThreadSources.add(threadSource);
  }

  restoreThreadSourceDiscovery(threadSource: string): void {
    this.pendingThreadSources.delete(threadSource);
  }

  markSessionArchived(threadId: string): void {
    this.archivedSessions.add(threadId);
  }

  restoreSessionDiscovery(threadId: string): void {
    this.archivedSessions.delete(threadId);
  }

  private discoveryBlocked(threadId: string, threadSource?: string | null): boolean {
    return this.archivedSessions.has(threadId)
      || (typeof threadSource === "string" && this.pendingThreadSources.has(threadSource));
  }
}
