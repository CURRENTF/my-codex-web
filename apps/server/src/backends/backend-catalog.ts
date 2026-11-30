import type { BackendOption } from "@codex-web/shared-types";

const CATALOG_TTL = 5 * 60_000;
const UNAVAILABLE_TTL = 10_000;

export class BackendCatalog {
  private cached?: { at: number; value: BackendOption; failed: boolean };
  private pending?: Promise<BackendOption>;
  private readonly unavailable: BackendOption;

  constructor(id: "pi" | "agy", private readonly probe: () => Promise<BackendOption>) {
    this.unavailable = { id, name: id, available: false, models: [] };
  }

  private fresh(cached: NonNullable<BackendCatalog["cached"]>): boolean {
    const ttl = cached.failed || !cached.value.available ? UNAVAILABLE_TTL : CATALOG_TTL;
    return Date.now() - cached.at < ttl;
  }

  describe(refresh: boolean): Promise<BackendOption> {
    const cached = this.cached;
    if (!refresh && cached && !cached.failed && cached.value.available && this.fresh(cached)) return Promise.resolve(cached.value);
    return this.refresh();
  }

  describeForBootstrap(): BackendOption {
    const cached = this.cached;
    if (!cached || !this.fresh(cached)) void this.refresh();
    return cached?.value ?? { ...this.unavailable, message: `${this.unavailable.name} 正在检查可用模型。` };
  }

  private refresh(): Promise<BackendOption> {
    const remember = (value: BackendOption, failed: boolean) => {
      this.cached = { at: Date.now(), value, failed };
      return value;
    };
    this.pending ??= this.probe().then(
      (value) => remember(value, false),
      (error: unknown) => remember({
        ...this.unavailable,
        message: error instanceof Error ? error.message : `${this.unavailable.name} 不可用`,
      }, true),
    ).finally(() => { this.pending = undefined; });
    return this.pending;
  }
}
