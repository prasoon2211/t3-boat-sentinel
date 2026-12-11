/**
 * Daytona (daytona.io) sandboxes over the REST API with plain `fetch`.
 *
 * Two planes, both with the same bearer API key:
 * - control plane (`https://app.daytona.io/api`): sandboxes, start/stop, snapshots, preview links.
 * - toolbox (`<toolboxProxyUrl>/<sandboxId>`): command execution and file transfer inside a sandbox.
 *
 * How Sentinel's model maps onto Daytona:
 * - `pause`/`resume` are Daytona stop/start: the disk survives, processes do not. Daytona containers
 *   have no systemd (only a `systemctl` shim that answers 0), so every command forces
 *   `T3_SENTINEL_SUPERVISOR=1` and `provision-base.sh` runs T3 under its supervisor loops; the Hub
 *   re-runs provisioning after a resume, which restarts them.
 * - Named snapshots are Daytona snapshots taken from a sandbox. Daytona snapshot names are unique
 *   per organization and a bake must never overwrite the one running chats boot from, so each save
 *   creates `<prefix><name>--<timestamp>` and Sentinel's logical name resolves to the newest active one.
 * - Daytona's image runs as `daytona` (home `/home/daytona`), while Sentinel's paths assume `/home/user`.
 *   Each new sandbox gets a `user` account (passwordless sudo, home `/home/user`) and every exec,
 *   upload and download runs as that user, like on Boat.
 * - Preview URLs are private: each carries the sandbox's `x-daytona-preview-token` header, which
 *   Daytona's proxy strips before the request reaches the sandbox (T3's own bearer auth passes through).
 * - Ownership is label-based. Every sandbox Sentinel creates carries `t3-sentinel=<label>`; `list()` only
 *   returns those, and `delete()` refuses any sandbox without the label, so other workloads in the same
 *   Daytona organization are never touched.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type {
  CommandOptions,
  CreateSandboxOptions,
  ExecResult,
  ExposedEndpoint,
  ProviderCapability,
  ResumeResult,
  SandboxInfo,
  SandboxProvider,
} from "./types.ts";

export const DAYTONA_DEFAULT_BASE_URL = "https://app.daytona.io/api";
/** Daytona's general-purpose image for brand-new sandboxes (4 vCPU / 8 GiB / 10 GiB). Only base bakes start from it. */
export const DAYTONA_DEFAULT_SOURCE_SNAPSHOT = "daytona-large";
export const DAYTONA_DEFAULT_USER = "user";
export const DAYTONA_DEFAULT_SNAPSHOT_PREFIX = "t3s-";
export const DAYTONA_LABEL_KEY = "t3-sentinel";
export const DAYTONA_NAME_LABEL_KEY = "t3-sentinel-name";
export const DAYTONA_MISSING_KEY_MESSAGE =
  "Daytona provider needs an API key: set provider.apiKey or the DAYTONA_API_KEY environment variable";
/** File `provision-base.sh` writes in supervisor mode; `resume` checks it. */
export const DAYTONA_PROVISION_MARKER = "~/.t3-sentinel/provisioned";
/** Header Daytona's preview proxy checks (and strips) on private sandboxes. */
export const DAYTONA_PREVIEW_TOKEN_HEADER = "x-daytona-preview-token";

/** Scripts larger than this travel as an uploaded file instead of inline in the exec request. */
const MAX_INLINE_SCRIPT_BYTES = 32 * 1024;
/**
 * Execs longer than this run detached and are polled: one HTTP request held open for many minutes
 * through Daytona's proxy is fragile, and bakes run single commands for up to 20 minutes.
 */
const MAX_DIRECT_EXEC_SECS = 90;
const EXEC_FRAME = /@@T3S@@(-?\d+)@@([A-Za-z0-9+/=]*)@@([A-Za-z0-9+/=]*)@@END@@/;

export interface DaytonaResources {
  cpu: number;
  /** GiB */
  memory: number;
  /** GiB (Daytona caps this per organization; 10 GiB by default) */
  disk: number;
}

/** Image behind Daytona's `daytona-large` snapshot; used when `baseResources` builds the base sandbox. */
export const DAYTONA_DEFAULT_SOURCE_IMAGE = "daytonaio/sandbox:0.9.0";

export interface DaytonaProviderOptions {
  apiKey: string;
  /** Control-plane URL (default `https://app.daytona.io/api`). */
  baseUrl?: string;
  /** Daytona region (`us`, `eu`); default: the organization's default. */
  target?: string;
  /** Daytona snapshot that brand-new sandboxes (base bakes) start from (default `daytona-large`). */
  sourceSnapshot?: string;
  /** Account T3 and every exec run as (default `user`, home `/home/user`, like Boat). */
  user?: string;
  /** Prefix of the Daytona snapshots this Sentinel owns (default `t3s-`). */
  snapshotPrefix?: string;
  /** Value of the `t3-sentinel` label on every sandbox this Sentinel creates (default `1`). */
  label?: string;
  /**
   * Resources of the base sandbox. Daytona cannot resize a sandbox, and a sandbox made from a snapshot
   * takes the snapshot's resources, so every chat gets what the base bake had. Unset: the source
   * snapshot's (4 vCPU / 8 GiB / 10 GiB). Set: base bakes build `sourceImage` with these instead.
   * Sentinel's per-project `size` has no effect on Daytona.
   */
  baseResources?: DaytonaResources;
  /** Image base bakes build when `baseResources` is set (default `daytonaio/sandbox:0.9.0`). */
  sourceImage?: string;
  /** Minutes before Daytona archives a stopped sandbox to cold storage (default Daytona's 7 days). */
  autoArchiveMinutes?: number;
  /**
   * Safety net for when Sentinel is down: Daytona stops a chat sandbox after this many minutes without a lease
   * renewal. Sentinel renews on every watchdog heartbeat (about once a minute), so while it runs it alone decides
   * when to sleep. Armed on a sandbox's first heartbeat, so bake sandboxes never get it. 0 or unset: off.
   */
  autoStopMinutes?: number;
  /** Injected for tests. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
}

interface SandboxDto {
  id: string;
  name?: string;
  state?: string;
  labels?: Record<string, string>;
  cpu?: number;
  memory?: number;
  disk?: number;
  toolboxProxyUrl?: string;
  updatedAt?: string;
  errorReason?: string | null;
}

interface SnapshotDto {
  id: string;
  name: string;
  state?: string;
  createdAt?: string;
  errorReason?: string | null;
}

export class DaytonaHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "DaytonaHttpError";
  }
}

export class DaytonaProvider implements SandboxProvider {
  readonly name = "daytona";
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set<ProviderCapability>(["pause", "snapshots", "private-preview"]);

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly target?: string;
  private readonly sourceSnapshot: string;
  readonly user: string;
  readonly home: string;
  private readonly snapshotPrefix: string;
  private readonly label: string;
  private readonly baseResources?: DaytonaResources;
  private readonly sourceImage: string;
  private readonly autoArchiveMinutes?: number;
  private readonly autoStopMinutes: number;
  /** Sandboxes whose Daytona auto-stop this process armed, with the time of their last renewal. */
  private readonly leases = new Map<string, number>();
  private readonly fetchImpl: (input: string, init: RequestInit) => Promise<Response>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollMs: number;
  private readonly toolboxUrls = new Map<string, string>();

  constructor(opts: DaytonaProviderOptions) {
    // Checked lazily (`requireApiKey`) so CLI commands that never reach Daytona work without a key
    this.apiKey = (opts.apiKey ?? "").trim();
    this.baseUrl = (opts.baseUrl ?? DAYTONA_DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.target = opts.target;
    this.sourceSnapshot = opts.sourceSnapshot ?? DAYTONA_DEFAULT_SOURCE_SNAPSHOT;
    this.user = opts.user ?? DAYTONA_DEFAULT_USER;
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(this.user) || this.user === "root") {
      throw new Error(`Invalid Daytona run user "${this.user}" (a non-root Linux user name)`);
    }
    this.home = `/home/${this.user}`;
    this.snapshotPrefix = opts.snapshotPrefix ?? DAYTONA_DEFAULT_SNAPSHOT_PREFIX;
    if (!/^[a-z0-9][a-z0-9._-]{0,40}$/i.test(this.snapshotPrefix)) {
      throw new Error(`Invalid Daytona snapshotPrefix "${this.snapshotPrefix}"`);
    }
    this.label = opts.label ?? "1";
    this.baseResources = opts.baseResources;
    this.sourceImage = opts.sourceImage ?? DAYTONA_DEFAULT_SOURCE_IMAGE;
    this.autoArchiveMinutes = opts.autoArchiveMinutes;
    if (opts.autoStopMinutes !== undefined && (!Number.isInteger(opts.autoStopMinutes) || opts.autoStopMinutes < 0)) {
      throw new Error("daytona autoStopMinutes must be a whole number of minutes (0 disables)");
    }
    this.autoStopMinutes = opts.autoStopMinutes ?? 0;
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pollMs = opts.pollIntervalMs ?? 2_000;
  }

  // ---------------------------------------------------------------- HTTP

  requireApiKey(): void {
    if (!this.apiKey) throw new Error(DAYTONA_MISSING_KEY_MESSAGE);
  }

  private async request<T>(
    method: string,
    url: string,
    opts: { body?: unknown; form?: FormData; timeoutMs?: number; signal?: AbortSignal; raw?: boolean } = {},
  ): Promise<{ status: number; data: T; bytes?: Uint8Array }> {
    this.requireApiKey();
    const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
    const init: RequestInit & { timeout?: boolean } = {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(opts.raw ? {} : { Accept: "application/json" }),
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts.form ? { body: opts.form } : {}),
      signal: opts.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal,
      // Bun's socket idle timeout defaults to 5 minutes; a long direct exec can sit silent
      timeout: false,
    };
    const shortUrl = url.replace(/^https?:\/\/[^/]+/, "");
    let res: Response;
    try {
      res = await this.fetchImpl(url, init);
    } catch (err) {
      const reason = err instanceof Error ? (err.name === "TimeoutError" ? "timed out" : err.message) : String(err);
      // Never include the request body: exec commands can carry boot secrets
      throw new Error(`daytona ${method} ${shortUrl} failed: ${reason}`);
    }
    if (opts.raw && res.ok) {
      return { status: res.status, data: undefined as T, bytes: new Uint8Array(await res.arrayBuffer()) };
    }
    const text = await res.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
    if (!res.ok) {
      const msg = data && typeof data === "object" ? (data as { message?: unknown }).message : undefined;
      const detail = typeof msg === "string" ? msg.slice(0, 300) : Array.isArray(msg) ? msg.join("; ").slice(0, 300) : "";
      throw new DaytonaHttpError(`daytona ${method} ${shortUrl} failed: HTTP ${res.status}${detail ? ` (${detail})` : ""}`, res.status);
    }
    return { status: res.status, data: data as T };
  }

  private api<T>(method: string, path: string, opts: Parameters<DaytonaProvider["request"]>[2] = {}) {
    return this.request<T>(method, `${this.baseUrl}${path}`, opts);
  }

  private async toolboxUrl(id: string): Promise<string> {
    const cached = this.toolboxUrls.get(id);
    if (cached) return cached;
    let base = (await this.getSandbox(id)).toolboxProxyUrl;
    if (!base) {
      base = (await this.api<{ url?: string }>("GET", `/sandbox/${encodeURIComponent(id)}/toolbox-proxy-url`)).data?.url;
    }
    if (!base) throw new Error(`daytona returned no toolbox URL for sandbox ${id}`);
    const url = `${base.replace(/\/+$/, "")}/${encodeURIComponent(id)}`;
    this.toolboxUrls.set(id, url);
    return url;
  }

  private async getSandbox(id: string): Promise<SandboxDto> {
    const dto = (await this.api<SandboxDto>("GET", `/sandbox/${encodeURIComponent(id)}`)).data;
    if (dto?.toolboxProxyUrl) {
      this.toolboxUrls.set(id, `${dto.toolboxProxyUrl.replace(/\/+$/, "")}/${encodeURIComponent(id)}`);
    }
    return dto;
  }

  private owned(dto: SandboxDto | undefined): boolean {
    return Boolean(dto && dto.labels?.[DAYTONA_LABEL_KEY] === this.label);
  }

  // ------------------------------------------------------------ Snapshots

  /** Daytona snapshot name for a new save of logical snapshot `name`. */
  private versionedSnapshotName(name: string): string {
    return `${this.snapshotPrefix}${name}--${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
  }

  /** Logical Sentinel name of a Daytona snapshot this Sentinel owns, or null. */
  private logicalSnapshotName(daytonaName: string): string | null {
    if (!daytonaName.startsWith(this.snapshotPrefix)) return null;
    const rest = daytonaName.slice(this.snapshotPrefix.length);
    const i = rest.lastIndexOf("--");
    if (i <= 0) return null;
    return rest.slice(0, i);
  }

  private async ownedSnapshots(): Promise<SnapshotDto[]> {
    const out: SnapshotDto[] = [];
    for (let page = 1; page <= 50; page++) {
      const res = await this.api<{ items?: SnapshotDto[]; totalPages?: number }>(
        "GET",
        `/snapshots?name=${encodeURIComponent(this.snapshotPrefix)}&limit=100&page=${page}`,
      );
      for (const s of res.data?.items ?? []) {
        if (s?.name && this.logicalSnapshotName(s.name) !== null) out.push(s);
      }
      if (!res.data?.totalPages || page >= res.data.totalPages) break;
    }
    return out;
  }

  /** Newest active Daytona snapshot saved under logical `name`, newest first. */
  private async snapshotVersions(name: string): Promise<SnapshotDto[]> {
    const all = await this.ownedSnapshots();
    return all
      .filter((s) => this.logicalSnapshotName(s.name) === name)
      .sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "") || b.name.localeCompare(a.name));
  }

  private async resolveSnapshot(name: string): Promise<string> {
    const active = (await this.snapshotVersions(name)).find((s) => s.state === "active");
    if (!active) throw new Error(`Daytona has no active snapshot for "${name}" (prefix ${this.snapshotPrefix}); bake it first`);
    return active.name;
  }

  async listSnapshots(): Promise<string[]> {
    const names = new Set<string>();
    for (const s of await this.ownedSnapshots()) {
      if (s.state !== "active") continue;
      const logical = this.logicalSnapshotName(s.name);
      if (logical) names.add(logical);
    }
    return [...names];
  }

  async saveSnapshot(id: string, name: string): Promise<void> {
    const dto = await this.getSandbox(id);
    if (!this.owned(dto)) throw new Error(`Refusing to snapshot Daytona sandbox ${id}: it was not created by this Sentinel`);
    const daytonaName = this.versionedSnapshotName(name);
    await this.api("POST", `/sandbox/${encodeURIComponent(id)}/snapshot`, { body: { name: daytonaName }, timeoutMs: 60_000 });
    // The sandbox shows `snapshotting` until Daytona has captured it; the snapshot then becomes `active`
    const deadline = Date.now() + 30 * 60_000;
    for (;;) {
      const snap = (await this.snapshotVersions(name)).find((s) => s.name === daytonaName);
      if (snap?.state === "active") break;
      if (snap && (snap.state === "error" || snap.state === "build_failed")) {
        throw new Error(`Daytona snapshot ${daytonaName} failed: ${snap.errorReason ?? snap.state}`);
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for Daytona snapshot ${daytonaName} (last state ${snap?.state ?? "missing"})`);
      await this.sleep(Math.max(this.pollMs, 5_000));
    }
    // Keep the new version and the one before it (chats may still be booting from it); drop older ones
    const stale = (await this.snapshotVersions(name)).filter((s) => s.name !== daytonaName).slice(1);
    for (const s of stale) {
      await this.api("DELETE", `/snapshots/${encodeURIComponent(s.id)}`).catch((err) =>
        console.warn(`[daytona] could not delete old snapshot ${s.name}: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
  }

  // --------------------------------------------------------- Lifecycle

  async create(opts: CreateSandboxOptions): Promise<string> {
    this.requireApiKey();
    // Daytona refuses resources alongside a snapshot: a fresh sandbox with `baseResources` builds an image instead
    const source: Record<string, unknown> = opts.fromSnapshot
      ? { snapshot: await this.resolveSnapshot(opts.fromSnapshot) }
      : this.baseResources
        ? { buildInfo: { dockerfileContent: `FROM ${this.sourceImage}\n` }, ...this.baseResources }
        : { snapshot: this.sourceSnapshot };
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.labels ?? {})) labels[k] = String(v);
    labels[DAYTONA_LABEL_KEY] = this.label;
    labels[DAYTONA_NAME_LABEL_KEY] = opts.name;
    const body: Record<string, unknown> = {
      name: opts.name,
      ...source,
      labels,
      public: false,
      // Sentinel decides when a sandbox sleeps (watchdog) or goes away (reaper)
      autoStopInterval: 0,
      autoDeleteInterval: -1,
      ...(this.autoArchiveMinutes !== undefined ? { autoArchiveInterval: this.autoArchiveMinutes } : {}),
      ...(this.target ? { target: this.target } : {}),
    };
    const created = (await this.api<SandboxDto>("POST", "/sandbox", { body, timeoutMs: 120_000 })).data;
    const id = created?.id;
    if (!id) throw new Error("daytona POST /sandbox returned no id");
    try {
      // An image build (base bake with `baseResources`) can take several minutes
      await this.waitForState(id, ["started"], 900_000, `start ${opts.name}`);
      await this.prepareUser(id);
      return id;
    } catch (err) {
      // The caller never learns this id: clean it up now (the reaper would only see it as an orphan later)
      await this.delete(id).catch(() => {});
      throw err;
    }
  }

  /**
   * Creates the run user (home `/home/user`, passwordless sudo) and makes Daytona's tool paths
   * (nvm's node, bun) visible to its login shells. Idempotent; snapshots carry the result.
   */
  private async prepareUser(id: string): Promise<void> {
    const u = this.user;
    const script = [
      `set -e`,
      `if ! id -u ${u} >/dev/null 2>&1; then sudo -n useradd -m -d ${this.home} -s /bin/bash ${u}; fi`,
      `sudo -n mkdir -p ${this.home} && sudo -n chown ${u}: ${this.home} && sudo -n chmod 755 ${this.home}`,
      `echo '${u} ALL=(ALL) NOPASSWD:ALL' | sudo -n tee /etc/sudoers.d/90-t3-sentinel-${u} >/dev/null`,
      `sudo -n chmod 440 /etc/sudoers.d/90-t3-sentinel-${u}`,
      // Daytona's image restores a devcontainer PATH (`/etc/profile.d/00-restore-env.sh`) with nvm's node and an
      // older bun ahead of /usr/local/bin. Keep nvm's node reachable, but put /usr/local/bin first: the base
      // bake installs its pinned Bun there and refuses to snapshot when another bun wins on PATH.
      `p="$(dirname "$(command -v node 2>/dev/null || echo /usr/bin/node)")"`,
      `printf 'case ":$PATH:" in *":%s:"*) ;; *) PATH="$PATH:%s" ;; esac\\nexport PATH="/usr/local/bin:$PATH"\\n' "$p" "$p" | sudo -n tee /etc/profile.d/90-t3-sentinel-path.sh >/dev/null`,
    ].join("\n");
    await this.rawExecOk(id, script, 60);
  }

  async info(id: string): Promise<SandboxInfo> {
    return this.toInfo(await this.getSandbox(id));
  }

  /** Only sandboxes carrying this Sentinel's label, under their Sentinel names. */
  async list(): Promise<SandboxInfo[]> {
    const out: SandboxInfo[] = [];
    const labels = encodeURIComponent(JSON.stringify({ [DAYTONA_LABEL_KEY]: this.label }));
    let cursor: string | undefined;
    let page = 1;
    for (let i = 0; i < 100; i++) {
      const q = `labels=${labels}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : `&page=${page}`}`;
      const res = await this.api<{ items?: SandboxDto[]; nextCursor?: string | null; totalPages?: number } | SandboxDto[]>(
        "GET",
        `/sandbox?${q}`,
      );
      const data = res.data;
      const items = Array.isArray(data) ? data : (data?.items ?? []);
      for (const dto of items) {
        // Filter again here: never let a label-filter mismatch hand foreign sandboxes to the reaper
        if (!this.owned(dto)) continue;
        if (dto.state === "destroyed" || dto.state === "destroying") continue;
        out.push(this.toInfo(dto));
      }
      if (Array.isArray(data)) break;
      if (data?.nextCursor) {
        cursor = data.nextCursor;
        continue;
      }
      if (!cursor && data?.totalPages && page < data.totalPages) {
        page++;
        continue;
      }
      break;
    }
    return out;
  }

  private toInfo(dto: SandboxDto): SandboxInfo {
    const state = normalizeState(dto.state);
    return {
      id: dto.id,
      name: dto.labels?.[DAYTONA_NAME_LABEL_KEY] ?? dto.name,
      state,
      stoppedAt: state === "stopped" ? (dto.updatedAt ?? null) : null,
    };
  }

  async delete(id: string): Promise<void> {
    let dto: SandboxDto;
    try {
      dto = await this.getSandbox(id);
    } catch (err) {
      if (err instanceof DaytonaHttpError && err.status === 404) return;
      throw err;
    }
    if (!this.owned(dto)) throw new Error(`Refusing to delete Daytona sandbox ${id}: it was not created by this Sentinel`);
    if (dto.state === "destroyed" || dto.state === "destroying") return;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.api("DELETE", `/sandbox/${encodeURIComponent(id)}`, { timeoutMs: 60_000 });
        this.leases.delete(id);
        break;
      } catch (err) {
        if (err instanceof DaytonaHttpError && err.status === 404) break;
        // 409 / 400 while the sandbox is mid-transition (creating, snapshotting): retry for a while
        if (err instanceof DaytonaHttpError && (err.status === 409 || err.status === 400) && attempt < this.pollsFor(120_000)) {
          await this.sleep(this.pollMs);
          continue;
        }
        throw err;
      }
    }
    this.toolboxUrls.delete(id);
  }

  async renewLease(id: string): Promise<void> {
    if (this.autoStopMinutes <= 0) return;
    const now = Date.now();
    const last = this.leases.get(id);
    // A heartbeat comes about once a minute; renewing at most once a minute keeps API traffic flat
    if (last !== undefined && now - last < 55_000) return;
    this.leases.set(id, now);
    try {
      if (last === undefined) {
        // Idempotent, so re-arming after a Sentinel restart is harmless
        await this.api("POST", `/sandbox/${encodeURIComponent(id)}/autostop/${this.autoStopMinutes}`, { timeoutMs: 15_000 });
      }
      await this.api("POST", `/sandbox/${encodeURIComponent(id)}/last-activity`, { body: {}, timeoutMs: 15_000 });
    } catch (err) {
      if (last === undefined) this.leases.delete(id);
      else this.leases.set(id, last);
      throw err;
    }
  }

  async pause(id: string): Promise<void> {
    const state = (await this.getSandbox(id)).state;
    if (state === "stopped" || state === "archived") return;
    if (state !== "stopping") {
      await this.api("POST", `/sandbox/${encodeURIComponent(id)}/stop`, { timeoutMs: 120_000 });
    }
    await this.waitForState(id, ["stopped", "archived"], 300_000, `stop ${id}`);
  }

  /**
   * Moves a stopped sandbox to Daytona's archived state (filesystem in object storage, no disk quota).
   * Does not wait for the archive to finish: `resume` waits out `archiving` and starts it from cold storage.
   */
  async archive(id: string): Promise<void> {
    const state = (await this.getSandbox(id)).state;
    if (state === "archived" || state === "archiving") return;
    if (state !== "stopped") await this.pause(id);
    await this.api("POST", `/sandbox/${encodeURIComponent(id)}/archive`, { timeoutMs: 60_000 });
    this.leases.delete(id);
  }

  async resume(id: string, _size: string): Promise<ResumeResult> {
    let state: string | undefined;
    try {
      state = (await this.getSandbox(id)).state;
    } catch (err) {
      if (err instanceof DaytonaHttpError && err.status === 404) return "data_expired";
      throw err;
    }
    if (!state || state === "destroyed" || state === "destroying" || state === "error" || state === "build_failed") {
      return "data_expired";
    }
    if (state !== "started") {
      if (state === "stopping" || state === "archiving") {
        await this.waitForState(id, ["stopped", "archived"], 600_000, `stop ${id}`);
      }
      if (state !== "starting" && state !== "restoring") {
        await this.api("POST", `/sandbox/${encodeURIComponent(id)}/start`, { timeoutMs: 120_000 });
      }
      // An archived sandbox comes back from cold storage first, which can take minutes
      await this.waitForState(id, ["started"], 900_000, `start ${id}`);
    }
    // The disk survives a stop, processes do not. Sentinel's wake paths only re-provision when boot state changed
    // (on Boat, T3 survives a resume), so restart the supervisor loops provision-base.sh left on disk (each holds a
    // flock, so one already running is left alone) and wait for T3 to listen again.
    // A restore from Daytona's archive brings /var and /var/lib back as 0700 (a fresh sandbox of the same snapshot
    // has 0755), which locks the run user out of /var/run (the Docker socket) and /var/lib: put them back first.
    const check = await this.exec(
      id,
      [
        `for d in /var /var/lib; do [ "$(sudo -n stat -c %a "$d")" = 700 ] && sudo -n chmod 755 "$d"; done`,
        `if [ ! -f ${DAYTONA_PROVISION_MARKER} ]; then echo t3s-resume:missing; exit 0; fi`,
        `for s in ~/.t3-sentinel/*-supervisor.sh; do [ -f "$s" ] || continue`,
        `  nohup setsid bash "$s" </dev/null >/dev/null 2>&1 &`,
        `done`,
        `for i in $(seq 1 120); do (exec 3<>/dev/tcp/127.0.0.1/3773) 2>/dev/null && break; sleep 0.5; done`,
        `echo t3s-resume:ok`,
      ].join("\n"),
      90,
    );
    const verdict = check.stdout.match(/t3s-resume:(ok|missing)/)?.[1];
    if (verdict === "ok") return "resumed";
    if (verdict === "missing") return "data_expired";
    throw new Error(`daytona resume check on ${id} gave no verdict (exit ${check.exitCode})`);
  }

  private pollsFor(ms: number): number {
    return Math.max(1, Math.ceil(ms / Math.max(1, this.pollMs)));
  }

  private async waitForState(id: string, want: string[], timeoutMs: number, what: string): Promise<void> {
    const maxPolls = this.pollsFor(timeoutMs);
    let last: string | undefined;
    for (let poll = 0; ; poll++) {
      const dto = await this.getSandbox(id);
      last = dto?.state;
      if (last && want.includes(last)) return;
      if (last === "error" || last === "build_failed" || last === "destroyed" || last === "destroying") {
        throw new Error(`daytona sandbox ${id} is ${last}${dto.errorReason ? ` (${dto.errorReason})` : ""} (waiting to ${what})`);
      }
      if (poll >= maxPolls) break;
      await this.sleep(this.pollMs);
    }
    throw new Error(`Timed out waiting for daytona sandbox ${id} to ${what} (last state ${last ?? "unknown"})`);
  }

  async exposePort(id: string, port: number, _opts?: { visibility?: "private" | "public" }): Promise<ExposedEndpoint> {
    const res = await this.api<{ url?: string; token?: string }>(
      "GET",
      `/sandbox/${encodeURIComponent(id)}/ports/${encodeURIComponent(String(port))}/preview-url`,
    );
    const url = res.data?.url;
    if (!url) throw new Error(`daytona returned no preview URL for port ${port} on ${id}`);
    return {
      url: url.replace(/\/+$/, ""),
      headers: {
        ...(res.data?.token ? { [DAYTONA_PREVIEW_TOKEN_HEADER]: res.data.token } : {}),
        // Skips the interstitial warning page Daytona shows browsers on preview URLs
        "X-Daytona-Skip-Preview-Warning": "true",
      },
    };
  }

  // -------------------------------------------------------------- Exec

  /** One toolbox `/process/execute` call; the command runs as Daytona's image user (`daytona`). */
  private async toolboxExec(
    id: string,
    command: string,
    timeoutSecs: number,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number | null; result: string }> {
    const url = `${await this.toolboxUrl(id)}/process/execute`;
    const timeout = Math.max(1, Math.ceil(timeoutSecs));
    const res = await this.request<{ exitCode?: number | null; result?: string }>("POST", url, {
      body: { command: `bash -c ${shellQuote(command)}`, timeout },
      timeoutMs: (timeout + 30) * 1000,
      signal,
    });
    return { exitCode: res.data?.exitCode ?? null, result: res.data?.result ?? "" };
  }

  /** A command as Daytona's image user that must succeed (internal plumbing, before the run user exists). */
  private async rawExecOk(id: string, command: string, timeoutSecs: number): Promise<string> {
    const r = await this.toolboxExec(id, command, timeoutSecs);
    if (r.exitCode !== 0) {
      throw new Error(`daytona command failed (exit ${r.exitCode}): ${r.result.trim().slice(-600)}`);
    }
    return r.result;
  }

  /** Command line running `script` as the run user in a bash login shell from its home (like `boat exec`). */
  private asUser(scriptArg: string, isFile = false): string {
    // No systemd user manager in Daytona containers (its `systemctl` shim answers 0): always supervisor mode
    const inner = isFile
      ? `export T3_SENTINEL_SUPERVISOR=1; . ${scriptArg}`
      : `export T3_SENTINEL_SUPERVISOR=1\n${scriptArg}`;
    return `cd ${this.home} && sudo -n -u ${this.user} -H bash -lc ${shellQuote(inner)}`;
  }

  /**
   * Wraps a run-user command so stdout, stderr and the exit code come back separately in one
   * frame (the toolbox merges both streams into one `result`).
   */
  private framed(runCmd: string): string {
    return [
      `d="$(mktemp -d /tmp/t3s-x.XXXXXX)"`,
      `( ${runCmd} ) >"$d/o" 2>"$d/e" </dev/null`,
      `rc=$?`,
      `printf '@@T3S@@%s@@' "$rc"; base64 -w0 "$d/o"; printf '@@'; base64 -w0 "$d/e"; printf '@@END@@'`,
      `rm -rf "$d"`,
    ].join("\n");
  }

  private parseFrame(result: string, exitCode: number | null): ExecResult {
    const m = EXEC_FRAME.exec(result);
    if (!m && exitCode === 124) {
      return { exitCode: null, stdout: "", stderr: `${result.slice(-4096)}\n[daytona] command timed out`, timedOut: true };
    }
    if (!m) {
      return { exitCode: exitCode ?? null, stdout: "", stderr: result.slice(-4096) || `[daytona] exec returned no output frame (exit ${exitCode})` };
    }
    return {
      exitCode: Number(m[1]),
      stdout: Buffer.from(m[2], "base64").toString("utf8"),
      stderr: Buffer.from(m[3], "base64").toString("utf8"),
    };
  }

  async exec(id: string, script: string, timeoutSecs = 120, opts?: CommandOptions): Promise<ExecResult> {
    let staged: string | null = null;
    try {
      let runCmd: string;
      if (Buffer.byteLength(script, "utf8") > MAX_INLINE_SCRIPT_BYTES) {
        staged = `/tmp/t3s-script-${randomBytes(8).toString("hex")}.sh`;
        await this.uploadBytes(id, Buffer.from(script, "utf8"), staged, opts?.signal);
        runCmd = this.asUser(staged, true);
      } else {
        runCmd = this.asUser(script);
      }
      if (timeoutSecs <= MAX_DIRECT_EXEC_SECS) {
        const r = await this.toolboxExec(id, `timeout -k 5 ${Math.ceil(timeoutSecs)} bash -c ${shellQuote(this.framed(runCmd))}`, timeoutSecs + 10, opts?.signal);
        return this.parseFrame(r.result, r.exitCode);
      }
      return await this.detachedExec(id, runCmd, timeoutSecs, opts?.signal);
    } finally {
      if (staged) await this.toolboxExec(id, `rm -f ${staged}`, 30).catch(() => {});
    }
  }

  /** Runs `runCmd` detached (survives the exec call), then polls until it finishes or the deadline passes. */
  private async detachedExec(id: string, runCmd: string, timeoutSecs: number, signal?: AbortSignal): Promise<ExecResult> {
    const dir = `/tmp/t3s-job-${randomBytes(8).toString("hex")}`;
    const inner = `( ${runCmd} ) >${dir}/o 2>${dir}/e </dev/null; echo $? > ${dir}/rc.tmp; mv ${dir}/rc.tmp ${dir}/rc`;
    await this.rawExecOk(
      id,
      // Only the nohup command itself goes to the background: backgrounding the whole `&&` list would
      // leave a subshell holding the toolbox's stdout open, and the call would hang until its timeout.
      // The private umask applies to the job directory only (a subshell): the job itself must keep the
      // default umask, or every file it creates is owner-only (apt's unprivileged sqv then cannot read keys).
      `(umask 077 && mkdir -p ${dir}) || exit 1\nnohup setsid timeout -k 10 ${Math.ceil(timeoutSecs)} bash -c ${shellQuote(inner)} </dev/null >/dev/null 2>&1 &\necho $! > ${dir}/pid`,
      30,
    );
    const pollMs = Math.max(this.pollMs, 3_000);
    const deadline = Date.now() + (timeoutSecs + 30) * 1000;
    try {
      for (;;) {
        if (signal?.aborted) {
          await this.toolboxExec(id, `kill -TERM -- -"$(cat ${dir}/pid)" 2>/dev/null || true`, 30).catch(() => {});
          throw signal.reason instanceof Error ? signal.reason : new Error("daytona exec aborted");
        }
        const probe = await this.toolboxExec(
          id,
          `if [ -f ${dir}/rc ]; then printf '@@T3S@@%s@@' "$(cat ${dir}/rc)"; tail -c 1048576 ${dir}/o | base64 -w0; printf '@@'; tail -c 65536 ${dir}/e | base64 -w0; printf '@@END@@'; else echo running; fi`,
          60,
        );
        if (probe.result.includes("@@T3S@@")) return this.parseFrame(probe.result, probe.exitCode);
        if (Date.now() > deadline) {
          const tail = await this.toolboxExec(id, `tail -c 4096 ${dir}/e 2>/dev/null`, 30).then((r) => r.result).catch(() => "");
          return { exitCode: null, stdout: "", stderr: `${tail}\n[daytona] command timed out after ${timeoutSecs}s`, timedOut: true };
        }
        await this.sleep(pollMs);
      }
    } finally {
      await this.toolboxExec(id, `rm -rf ${dir}`, 30).catch(() => {});
    }
  }

  async execOk(id: string, script: string, timeoutSecs = 120, opts?: CommandOptions): Promise<string> {
    const r = await this.exec(id, script, timeoutSecs, opts);
    if (r.exitCode !== 0) {
      const detail = (r.stderr.trim() || r.stdout.trim()).slice(-600);
      throw new Error(`remote command failed (exit ${r.exitCode}): ${detail}`);
    }
    return r.stdout;
  }

  // -------------------------------------------------------------- Files

  private resolveRemotePath(remotePath: string): string {
    if (remotePath === "~") return this.home;
    if (remotePath.startsWith("~/")) return `${this.home}/${remotePath.slice(2)}`;
    if (!remotePath.startsWith("/")) return `${this.home}/${remotePath}`;
    return remotePath;
  }

  /**
   * Copies a local file into the sandbox through Daytona's file API (contents never travel in a
   * command), staged in a private directory and moved into place as the run user, mode 0600.
   */
  async upload(id: string, localPath: string, remotePath: string, opts?: CommandOptions): Promise<void> {
    await this.uploadBytes(id, new Uint8Array(readFileSync(localPath)), this.resolveRemotePath(remotePath), opts?.signal);
  }

  private async uploadBytes(id: string, bytes: Uint8Array, dest: string, signal?: AbortSignal): Promise<void> {
    const staging = `/tmp/t3s-up-${randomBytes(8).toString("hex")}`;
    await this.rawExecOk(id, `umask 077 && mkdir -p ${staging}`, 30);
    try {
      const form = new FormData();
      form.append("files[0].path", `${staging}/data`);
      form.append("files[0].file", new Blob([new Uint8Array(bytes)]), "data");
      await this.request("POST", `${await this.toolboxUrl(id)}/files/bulk-upload`, { form, timeoutMs: 300_000, signal });
      const q = shellQuote(dest);
      const u = this.user;
      await this.rawExecOk(
        id,
        [
          `parent="$(dirname ${q})"`,
          // Create missing parents as the run user when it can (keeps ~ owned by it), else as root
          `if [ ! -d "$parent" ]; then sudo -n -u ${u} mkdir -p "$parent" 2>/dev/null || sudo -n mkdir -p "$parent"; fi`,
          `tmp="$parent/.t3s-up.$$"`,
          `sudo -n install -m 600 -o ${u} -g "$(id -gn ${u})" ${staging}/data "$tmp"`,
          `sudo -n mv -f "$tmp" ${q}`,
        ].join(" && "),
        60,
      );
    } finally {
      await this.toolboxExec(id, `rm -rf ${staging}`, 30).catch(() => {});
    }
  }

  /** Copies one file out of the sandbox through Daytona's file API (never through command output). */
  async download(id: string, remotePath: string, localPath: string, timeoutSecs = 60): Promise<void> {
    const src = this.resolveRemotePath(remotePath);
    const staging = `/tmp/t3s-dl-${randomBytes(8).toString("hex")}`;
    await this.rawExecOk(
      id,
      `umask 077 && mkdir -p ${staging} && sudo -n cat ${shellQuote(src)} > ${staging}/data`,
      Math.min(timeoutSecs, 60),
    );
    try {
      const res = await this.request("GET", `${await this.toolboxUrl(id)}/files/download?path=${encodeURIComponent(`${staging}/data`)}`, {
        raw: true,
        timeoutMs: timeoutSecs * 1000,
      });
      writeFileSync(localPath, res.bytes ?? new Uint8Array(), { mode: 0o600 });
    } finally {
      await this.toolboxExec(id, `rm -rf ${staging}`, 30).catch(() => {});
    }
  }
}

/** Daytona states -> the states Sentinel acts on (`running`, `stopped`); others pass through. */
function normalizeState(state: string | undefined): string {
  switch (state) {
    case undefined:
    case null:
    case "":
      return "unknown";
    case "started":
      return "running";
    case "stopped":
    case "archived":
      return "stopped";
    case "build_failed":
      return "error";
    default:
      return state;
  }
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
