import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SessionThread } from "@codex-web/shared-types";

interface SessionMetadata {
  idPrefix: string;
  idPattern: RegExp;
  invalidMetadataMessage: string;
}

const sessionFileSuffix = ".web.json";

export class FileSessionStore<T extends { thread: SessionThread }> {
  constructor(private readonly directory: string, private readonly metadata: SessionMetadata) {}

  load(migrate?: (session: T) => void): Map<string, T> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const records = new Map<string, T>();
    for (const name of readdirSync(this.directory).filter((name) => name.endsWith(sessionFileSuffix))) {
      const saved = JSON.parse(readFileSync(path.join(this.directory, name), "utf8")) as T;
      if (!this.metadata.idPattern.test(saved.thread?.id)) {
        throw new Error(`${this.metadata.invalidMetadataMessage}: ${name}`);
      }
      for (const turn of saved.thread.turns) {
        if (turn.status !== "inProgress") continue;
        turn.status = "interrupted";
        turn.completedAt = Math.floor(Date.now() / 1000);
        for (const item of turn.items) {
          if ("status" in item && item.status === "inProgress") item.status = "interrupted";
        }
      }
      migrate?.(saved);
      records.set(saved.thread.id, saved);
    }
    return records;
  }

  save(saved: T): void {
    const uuid = saved.thread.id.slice(this.metadata.idPrefix.length);
    const file = path.join(this.directory, `${uuid}${sessionFileSuffix}`);
    const tempFile = `${file}.tmp`;
    writeFileSync(tempFile, JSON.stringify(saved), { mode: 0o600 });
    renameSync(tempFile, file);
  }
}
