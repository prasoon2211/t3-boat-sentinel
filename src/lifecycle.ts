import { agentInstallScript } from "./daytona-updates.ts";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomToken } from "./auth.ts";
import {
  asSandboxProvider,
  hasCapability,
  type CreateSandboxOptions,
  type LegacyBoatClient,
  type SandboxProvider,
} from "./providers/types.ts";
import {
  effectiveProjectKlav,
  hasAnyLlmProxy,
  resolveAutoKillRunawayConfig,
  resolveGitIdentity,
  resolveKlavRouting,
  resolveProjectBashEnv,
  resolveProviderPortVisibility,
  type GitIdentityConfig,
  type ProjectConfig,
  type ResolvedAutoKillRunawayConfig,
  type ResolvedAutoUpsizeConfig,
  type SentinelConfig,
} from "./config.ts";
import { applySettingsOverlay, isFullServerSettings } from "./hub-settings.ts";
import { parseRunawayKilledDetail } from "./hub-vm-health.ts";
import { KLAV_FORWARD_PORT, buildKlavGitProxyCleanupScript, releaseVmForwarder, type KlavClient } from "./klav.ts";
import {
  ProviderSessionStore,
  STAGED_SESSIONS_DIR,
  type ProviderSessionSharedState,
  type StagedCredential,
} from "./provider-sessions.ts";
import {
  buildProvisionBundle,
  parseFailedGroups,
  placeDeferredScript,
  type BundleFile,
  type ProvisionBundle,
} from "./provision-bundle.ts";
import { buildVmMcpServersManifest } from "./mcp-proxy.ts";
import { buildRepoSyncScript, describeRepoSync, parseRepoSyncOutput, type RepoSyncResult } from "./repo-sync.ts";
import {
  buildRemoveSyncCacheFilesScript,
  buildRemoveSyncedFilesScript,
  buildSyncCacheFiles,
  buildSyncCacheMaterializeCommand,
  buildValidateSyncCacheScript,
  diffSyncDirs,
  parseSyncCacheValidation,
  scanSyncDirs,
  SYNC_CACHE_DIR,
  type LocalSyncEntry,
  type LocalSyncSnapshot,
  type SyncCacheValidation,
  type SyncDiff,
  type SyncedFilesManifest,
} from "./sync-dirs.ts";
import type { SlotRecord, StateStore } from "./state.ts";
import { T3ReleaseResolver, compareT3Versions, sameT3Version } from "./t3-release.ts";
import { ensureT3Project, launchT3Thread, type LaunchThreadOptions } from "./t3rpc.ts";
import { templateVcsRefs } from "./vcs-refs.ts";
import { BAKE_STEPS, formatElapsed, type BakeStep } from "./bake-progress.ts";

const SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const PROVISION_SCRIPT = join(SCRIPTS_DIR, "provision-base.sh");
const WATCHDOG_SCRIPT = join(SCRIPTS_DIR, "watchdog.mjs");
const DEVIN_AUTH_OPENER_SCRIPT = join(SCRIPTS_DIR, "devin-auth-xdg-open.mjs");
/** Bundle group of the staged provider sign-ins: all or none land in the VM. */
const SESSIONS_GROUP = "provider-sessions";

export interface WatchdogEventPayload {
  slot: string;
  sandboxId: string;
  event: "all-archived" | "idle" | "heartbeat" | "agent-done" | "needs-input" | "overloaded" | "runaway-killed" | "provider-auth-url";
  detail?: Record<string, unknown>;
}

export interface SpawnOptions {
  slot?: string;
  /** Must be true to destroy and replace an already-occupied slot. Default false. */
  replace?: boolean;
  /** Optional initial thread prompt — lets personal assistants (e.g. Zumith) start a chat immediately. */
  prompt?: string;
  title?: string;
  provider?: string;
  model?: string;
  runtimeMode?: LaunchThreadOptions["runtimeMode"];
}

export interface SpawnResult {
  slot: SlotRecord;
  projectId: string | null;
  threadId: string | null;
  launchError: string | null;
}

/** Create options for a project's brand-new chat VM; absent `boatEnvironment`, exactly the historic shape. */
export function createSandboxOptionsForProject(
  name: string,
  size: string,
  fromSnapshot: string | undefined,
  project: Pick<ProjectConfig, "boatEnvironment">,
): CreateSandboxOptions {
  return {
    name,
    size,
    fromSnapshot,
    ...(project.boatEnvironment ? { environment: project.boatEnvironment } : {}),
  };
}

/** Creates a project chat VM, surfacing Boat's unknown-environment rejection with its project and environment names. */
export async function createProjectSandbox(
  boat: SandboxProvider,
  projectKey: string,
  opts: CreateSandboxOptions,
): Promise<string> {
  try {
    return await boat.create(opts);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (opts.environment && detail.includes("unknown_environment")) {
      throw new Error(
        `Boat rejected environment "${opts.environment}" configured for project "${projectKey}". Create it in Boat or remove boatEnvironment from the project. Original error: ${detail}`,
      );
    }
    throw err;
  }
}

export interface AgentFilesSyncResult {
  manifest: SyncedFilesManifest;
  unchanged: boolean;
  changed: number;
  removed: number;
  totalFiles: number;
}

export interface ClaudeSettingsInput {
  llmProxyHost?: string;
  llmToken?: string | null;
  klavAnthropicProfile?: string;
}

/** `~/.claude/settings.json` for a VM: llmProxy when active, otherwise the local klav-forward profile. */
export function buildClaudeSettingsJson(input: ClaudeSettingsInput): string | null {
  const env: Record<string, string> = {
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
  };
  if (input.llmProxyHost && input.llmToken) {
    env.ANTHROPIC_BASE_URL = `https://${input.llmProxyHost}`;
    env.ANTHROPIC_AUTH_TOKEN = input.llmToken;
  } else if (input.klavAnthropicProfile) {
    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${KLAV_FORWARD_PORT}/${input.klavAnthropicProfile}`;
    env.ANTHROPIC_AUTH_TOKEN = "klav-placeholder";
  } else {
    return null;
  }
  return JSON.stringify({ env, skipDangerousModePermissionPrompt: true }, null, 2);
}

export class LifecycleManager {
  /** Single-flight per-slot locks for state transitions. */
  private locks = new Map<string, Promise<unknown>>();
  /** Synchronously reserved slot names so concurrent spawns never race on pickFreeSlot(). */
  private reservedSlots = new Set<string>();
  /** Temporary VM ids owned by active bakes or in-flight Hub spawns so reaperTick() never kills a booting VM. */
  private inFlightBakes = new Set<string>();
  private inFlightSpawns = new Set<string>();
  private reaperTimer: ReturnType<typeof setInterval> | null = null;
  private warnedNoSessionInject = false;
  private warnedKlavAnthropicPrecedence = false;
  /** How long a fresh chat VM may spend moving its checkout to the remote before booting anyway. */
  repoSyncTimeoutMs = 40_000;
  /** How long a bake waits for Boat to finish restoring a temp VM made from a snapshot before going on anyway. */
  snapshotRestoreWaitSecs = 300;
  private bakeTimer: ReturnType<typeof setInterval> | null = null;
  /** Tracks scheduled daily bake attempts by target -> YYYY-MM-DD so a failing bake doesn't retry every 15 min. */
  private scheduledBakeAttempted = new Map<string, string>();

  private readonly boat: SandboxProvider;
  private readonly isExternalSandboxOwner?: (sandbox: { id: string; name?: string }) => boolean;
  /** Provider sign-ins synced across chat VMs (`t3.persistProviderSessions`). */
  readonly providerSessions: ProviderSessionStore;
  /** Exact T3 versions for providers without snapshots (`t3.version: latest`). */
  private readonly t3Releases: T3ReleaseResolver;

  constructor(
    private readonly config: SentinelConfig,
    private readonly state: StateStore,
    provider: SandboxProvider | LegacyBoatClient,
    private readonly klav?: KlavClient,
    opts: {
      t3Releases?: T3ReleaseResolver;
      /** Multi-environment guard: true for a sandbox owned by (or named for) another environment in this process. */
      isExternalSandboxOwner?: (sandbox: { id: string; name?: string }) => boolean;
      credentialsDir?: string;
      sharedState?: ProviderSessionSharedState;
    } = {},
  ) {
    this.isExternalSandboxOwner = opts.isExternalSandboxOwner;
    this.boat = asSandboxProvider(provider);
    this.providerSessions = new ProviderSessionStore(config, this.boat, {
      credentialsDir: opts.credentialsDir,
      sharedState: opts.sharedState,
    });
    this.t3Releases = opts.t3Releases ?? new T3ReleaseResolver();
  }

  /**
   * `T3_VERSION` for `provision-base.sh`. Providers with snapshots get `t3.version` unchanged (the
   * baked image already carries T3). Providers without them install T3 on every VM, so `latest`
   * becomes an exact version looked up here once, keeping the VM off the rate-limited GitHub API.
   */
  async provisionT3Version(): Promise<string> {
    const version = this.config.t3.version;
    const supportsSnapshots = hasCapability(this.boat, "snapshots") && typeof this.boat.listSnapshots === "function";
    if (supportsSnapshots || version !== "latest") return version;
    return this.t3Releases.resolve(version, this.config.t3.channel);
  }

  getProvider(): SandboxProvider {
    return this.boat;
  }

  /** Set by the Hub: a parked VM Boat no longer lists; its chats become read only instead of vanishing. */
  onParkedHubSandboxGone?: (sandboxId: string) => Promise<void>;

  /** Set by the Hub: any other Hub VM Boat no longer lists; its chats leave the sidebar and the Hub forgets it. */
  onHubSandboxGone?: (sandboxId: string) => Promise<void>;
  /** Called when the reaper finds a Hub sandbox stopped outside the Hub (its watchdog's backstop). */
  onHubSandboxStopped?: (sandboxId: string) => void;
  onServerConfigSeeded?: () => void;

  /** Returns true while a snapshot bake or VM spawn is actively running (used to defer automatic self-updates). */
  hasActiveWork(): string | null {
    if (this.inFlightBakes.size > 0) return `${this.inFlightBakes.size} active bake(s)`;
    if (this.inFlightSpawns.size > 0) return `${this.inFlightSpawns.size} in-flight spawn(s)`;
    return null;
  }

  /** Protect a newly created Hub VM from orphan reaping while it is still provisioning. */
  trackInFlightSandbox(sandboxId: string): void {
    this.inFlightSpawns.add(sandboxId);
  }

  untrackInFlightSandbox(sandboxId: string): void {
    this.inFlightSpawns.delete(sandboxId);
  }

  /** True while this environment is actively creating or baking the sandbox (used by cross-environment reaper guards). */
  ownsInFlightSandbox(sandboxId: string): boolean {
    return this.inFlightSpawns.has(sandboxId) || this.inFlightBakes.has(sandboxId);
  }

  startBackgroundLoops(): void {
    if (!this.reaperTimer) {
      this.reaperTimer = setInterval(() => {
        void this.reaperTick().catch((e) => console.error("[reaper]", e));
      }, this.config.boat.reaperIntervalSecs * 1000);
      setTimeout(() => {
        void this.reaperTick().catch((e) => console.error("[reaper]", e));
      }, 10_000);
    }

    if (!this.bakeTimer) {
      this.bakeTimer = setInterval(() => {
        void this.scheduledBakeTick().catch((e) => console.error("[bake-cron]", e));
      }, 15 * 60_000);
    }
  }

  stopBackgroundLoops(): void {
    if (this.reaperTimer) clearInterval(this.reaperTimer);
    if (this.bakeTimer) clearInterval(this.bakeTimer);
    this.reaperTimer = null;
    this.bakeTimer = null;
    this.providerSessions.stop();
  }

  /**
   * Best-effort early restore used immediately after create/resume, before Klav or Sentinel writes runtime
   * agent settings. A missing/failed cache is not fatal here: provisioning validates it and uploads a full copy.
   */
  async materializeSyncCacheInSandbox(sandboxId: string): Promise<boolean> {
    if ((this.config.boat.syncDirs?.length ?? 0) === 0) return false;
    const res = await this.boat.exec(sandboxId, buildSyncCacheMaterializeCommand(), 30).catch(() => null);
    return res?.exitCode === 0;
  }

  /** Runs the snapshot cache restorer only when its root hash matches the manifest the VM is expected to carry. */
  private async validateAndMaterializeSyncCache(sandboxId: string, expectedRootHash: string): Promise<SyncCacheValidation> {
    const res = await this.boat.exec(sandboxId, buildValidateSyncCacheScript(expectedRootHash), 30).catch(() => null);
    if (!res || res.exitCode !== 0) return "failed";
    return parseSyncCacheValidation(res.stdout);
  }

  private static changedSyncEntries(scan: LocalSyncSnapshot, changed: BundleFile[]): LocalSyncEntry[] {
    const entries: LocalSyncEntry[] = [];
    for (const file of changed) {
      const entry = scan.entries.get(file.dest);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  private static fullSyncDiff(scan: LocalSyncSnapshot, removed: string[]) {
    return {
      unchanged: false,
      changed: Array.from(scan.entries.values()).map((entry) => ({ source: entry.localPath, dest: entry.remotePath, mode: entry.mode })),
      removed,
      totalFiles: scan.entries.size,
    };
  }

  private withSlotLock<T>(slotName: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(slotName) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tracked = next.finally(() => {
      if (this.locks.get(slotName) === tracked) {
        this.locks.delete(slotName);
      }
    });
    this.locks.set(slotName, tracked);
    // The lock chain intentionally retains failures for sequencing only; callers receive `next`.
    // Without this noop handler the internal `finally` derivative is an unhandled rejection.
    void tracked.catch(() => {});
    return next;
  }

  /** Synchronously reserve a free (or explicitly replaced) slot before any await. */
  private reserveSlot(requestedSlot?: string, replace = false): string {
    if (requestedSlot) {
      const slot = this.state.getSlot(requestedSlot);
      if (!slot) throw new Error(`Unknown slot "${requestedSlot}"`);
      if (this.reservedSlots.has(requestedSlot)) {
        throw new Error(`Slot "${requestedSlot}" is currently being provisioned`);
      }
      if (slot.phase !== "empty" && !replace) {
        throw new Error(
          `Slot "${requestedSlot}" is occupied (${slot.phase}, project=${slot.project ?? "none"}). Pass replace=true or reset it first.`,
        );
      }
      this.reservedSlots.add(requestedSlot);
      return requestedSlot;
    }

    const free = this.state.listSlots().find((s) => s.phase === "empty" && !this.reservedSlots.has(s.name));
    if (!free) {
      const summary = this.state
        .listSlots()
        .map((s) => `${s.name}:${s.phase}(${s.project ?? "-"})`)
        .join(", ");
      throw new Error(`No free slots available [${summary}]. Archive a chat or reset a slot first.`);
    }
    this.reservedSlots.add(free.name);
    return free.name;
  }

  /**
   * Spawn a brand-new disposable Boat VM for `projectName` from its immutable golden snapshot.
   * - Synchronously reserves the slot to prevent concurrent spawns from colliding.
   * - Verifies the immutable snapshot exists (never silently rebuilds `base` on error).
   * - Writes the slot's permanent `environmentId` into `~/.t3/userdata/environment-id` BEFORE `t3` starts.
   * - Provisions a per-sandbox `watchdogSecret` (uploaded via scp) and optional ephemeral Klav agent.
   * - Auto-registers `project.workdir` in T3 and optionally launches the initial prompt (non-fatal if prompt fails).
   */
  async spawn(projectName: string, requestedSlotOrOpts?: string | SpawnOptions): Promise<SpawnResult> {
    const opts: SpawnOptions =
      typeof requestedSlotOrOpts === "string" ? { slot: requestedSlotOrOpts } : (requestedSlotOrOpts ?? {});
    const allProjects = this.state.getAllProjects(this.config);
    const project = allProjects[projectName];
    if (!project) {
      throw new Error(`Unknown project "${projectName}". Available: ${Object.keys(allProjects).join(", ")}`);
    }

    // Reserve slot synchronously BEFORE any async call so concurrent spawns cannot pick the same slot
    const slotName = this.reserveSlot(opts.slot, opts.replace === true);

    try {
      const supportsSnapshots = hasCapability(this.boat, "snapshots") && typeof this.boat.listSnapshots === "function";
      let snapshotToUse: string | undefined = supportsSnapshots ? project.snapshot : undefined;
      let effectiveProject: ProjectConfig = project;
      if (supportsSnapshots) {
        // Fail fast if snapshot is missing (refresh cache once on miss; do NOT swallow listing errors!)
        let snapshots = await this.boat.listSnapshots!();
        if (!snapshots.includes(project.snapshot) && "invalidateSnapshotCache" in this.boat && typeof (this.boat as { invalidateSnapshotCache?: () => void }).invalidateSnapshotCache === "function") {
          (this.boat as { invalidateSnapshotCache: () => void }).invalidateSnapshotCache();
          snapshots = await this.boat.listSnapshots!();
        }
        if (!snapshots.includes(project.snapshot)) {
          const bakeTarget = project.snapshot === this.config.boat.baseSnapshot ? "base" : projectName;
          throw new Error(
            `Golden snapshot "${project.snapshot}" does not exist yet. Run \`sentinel bake ${bakeTarget}\` (or POST /api/bake) first.`,
          );
        }
      } else if (project.bakeCmd) {
        effectiveProject = {
          ...project,
          bootCmd: project.bootCmd ? `${project.bakeCmd}\n${project.bootCmd}` : project.bakeCmd,
        };
      }

      return await this.withSlotLock(slotName, async () => {
        const current = this.state.getSlot(slotName)!;
        if (current.sandboxId) {
          if (!opts.replace) {
            throw new Error(`Slot "${slotName}" is already occupied (${current.phase})`);
          }
          await this.destroyUnlocked(slotName, "replaced-by-spawn");
        }

        const size = project.size ?? current.size ?? this.config.boat.defaultSize;
        const sandboxName = `${this.config.boat.sandboxPrefix}${slotName}-${Date.now().toString(36)}`;
        const perSandboxWatchdogSecret = randomToken(32);
        const perSandboxLlmToken = hasAnyLlmProxy(this.config) ? `t3llm_${randomToken(24)}` : null;
        const perSandboxMcpToken = this.config.mcpProxy ? `t3mcp_${randomToken(24)}` : null;

        this.state.updateSlot(slotName, (s) => {
          s.phase = "provisioning";
          s.project = projectName;
          s.snapshot = snapshotToUse ?? null;
          s.size = size;
          s.lastError = null;
        });

        let sandboxId: string | null = null;
        let klavAgentName: string | null = null;
        let klavTask: Promise<unknown> | null = null;

        try {
          console.log(
            `[lifecycle] spawning ${slotName} via ${this.boat.name} (snapshot=${snapshotToUse ?? "base-image"}, size=${size})`,
          );
          sandboxId = await createProjectSandbox(
            this.boat,
            projectName,
            createSandboxOptionsForProject(sandboxName, size, snapshotToUse, effectiveProject),
          );
          await this.materializeSyncCacheInSandbox(sandboxId);

          const klavProject = effectiveProjectKlav(this.config.klav, effectiveProject);
          if (klavProject && this.klav) {
            // Runs alongside the file upload; provisioning waits for it before T3 starts
            klavTask = this.klav.provisionForSandbox(this.boat, sandboxId, klavProject).then((prov) => {
              klavAgentName = prov.agentName;
              return prov;
            });
            klavTask.catch(() => {});
          }

          await this.provisionRunningVm(
            slotName,
            sandboxId,
            effectiveProject,
            perSandboxWatchdogSecret,
            perSandboxLlmToken,
            true,
            true,
            !supportsSnapshots,
            klavTask ?? undefined,
            perSandboxMcpToken,
          );

          const endpoint = await this.boat.exposePort(sandboxId, 3773, {
            visibility: resolveProviderPortVisibility(this.config),
          });
          const now = new Date().toISOString();

          const live = this.state.updateSlot(slotName, (s) => {
            s.sandboxId = sandboxId;
            s.watchdogSecret = perSandboxWatchdogSecret;
            s.llmToken = perSandboxLlmToken;
            s.mcpToken = perSandboxMcpToken;
            s.klavAgentName = klavAgentName;
            s.upstreamUrl = endpoint.url;
            s.upstreamHeaders = endpoint.headers ?? null;
            s.generation += 1;
            s.phase = "running";
            s.createdAt = now;
            s.lastActiveAt = now;
            s.lastHeartbeatAt = now;
            s.sleepingSince = null;
            s.lastError = null;
          });

          // Auto-register project via HTTP fallback if CLI `t3 project add` wasn't available
          let projectId: string | null = null;
          if (effectiveProject.registerProject !== false && live.upstreamToken) {
            try {
              projectId = await ensureT3Project(
                endpoint.url,
                live.upstreamToken,
                projectName,
                effectiveProject.workdir,
                endpoint.headers,
              );
              this.state.updateSlot(slotName, (s) => {
                s.t3ProjectId = projectId;
              });
            } catch (err) {
              console.warn(`[lifecycle] non-fatal T3 project auto-register failed for ${slotName}:`, err);
            }
          }

          // Launch initial prompt in its own try/catch so a prompt error NEVER deletes a healthy VM
          let threadId: string | null = null;
          let launchError: string | null = null;
          if (opts.prompt) {
            if (!projectId || !live.upstreamToken) {
              launchError = "Could not register T3 project before launching prompt";
            } else {
              try {
                const launched = await launchT3Thread(
                  endpoint.url,
                  live.upstreamToken,
                  projectId,
                  {
                    prompt: opts.prompt,
                    title: opts.title,
                    provider: opts.provider ?? effectiveProject.defaultProvider,
                    model: opts.model ?? effectiveProject.defaultModel,
                    runtimeMode: opts.runtimeMode,
                  },
                  endpoint.headers,
                );
                threadId = launched.threadId;
              } catch (err) {
                launchError = err instanceof Error ? err.message : String(err);
                console.warn(`[lifecycle] initial prompt launch failed on healthy VM ${sandboxId}:`, launchError);
              }
            }
          }

          console.log(`[lifecycle] ${slotName} ready (sandbox=${sandboxId}, project=${projectName})`);
          return {
            slot: this.state.getSlot(slotName)!,
            projectId,
            threadId,
            launchError,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[lifecycle] spawn failed for ${slotName}:`, msg);
          // Klav may still be running (the upload failed first): let it settle so the agent it made is revoked
          if (klavTask) await klavTask.catch(() => {});
          if (sandboxId) {
            this.state.queueDelete(sandboxId, "failed-spawn", klavAgentName);
            void this.reaperTick();
          } else if (klavAgentName && this.klav) {
            await this.klav.revokeForSandbox(klavAgentName).catch(() => {});
          }
          this.state.updateSlot(slotName, (s) => {
            s.sandboxId = null;
            s.watchdogSecret = null;
            s.llmToken = null;
      s.mcpToken = null;
            s.klavAgentName = null;
            s.t3ProjectId = null;
            s.upstreamUrl = null;
            s.upstreamToken = null;
            s.syncManifest = undefined;
            s.phase = "empty";
            s.lastError = msg;
          });
          throw err;
        }
      });
    } finally {
      this.reservedSlots.delete(slotName);
    }
  }

  /** Wake a sleeping slot VM (`boat resume`) and refresh its public URL. */
  async wake(slotName: string): Promise<SlotRecord> {
    const slot = this.state.getSlot(slotName);
    if (!slot) throw new Error(`Unknown slot "${slotName}"`);
    if (slot.phase === "running" && slot.sandboxId && slot.upstreamUrl) return slot;

    return this.withSlotLock(slotName, async () => {
      const current = this.state.getSlot(slotName)!;
      if (current.phase === "running" && current.sandboxId && current.upstreamUrl) return current;
      if (!current.sandboxId) {
        throw new Error(`Slot "${slotName}" is empty (no active sandbox). Spawn a project first.`);
      }

      const sandboxId = current.sandboxId;
      this.state.updateSlot(slotName, (s) => {
        s.phase = "waking";
        s.lastError = null;
      });

      try {
        if (!hasCapability(this.boat, "pause") || !this.boat.resume) {
          throw new Error(`Provider "${this.boat.name}" does not support pause/resume`);
        }
        console.log(`[lifecycle] waking ${slotName} (sandbox=${sandboxId})`);
        const res = await this.boat.resume(sandboxId, current.size);
        if (res === "data_expired") {
          console.warn(`[lifecycle] sandbox ${sandboxId} disk expired (>14d stopped); resetting slot ${slotName}`);
          if (current.klavAgentName && this.klav) {
            await this.klav.revokeForSandbox(current.klavAgentName).catch(() => {});
          }
          this.state.updateSlot(slotName, (s) => {
            s.sandboxId = null;
            s.watchdogSecret = null;
            s.llmToken = null;
      s.mcpToken = null;
            s.klavAgentName = null;
            s.t3ProjectId = null;
            s.upstreamUrl = null;
            s.upstreamToken = null;
            s.syncManifest = undefined;
            s.project = null;
            s.snapshot = null;
            s.phase = "empty";
            s.sleepingSince = null;
            s.lastError = "Sandbox disk expired after 14 days stopped";
          });
          throw new Error("Sandbox disk expired; slot reset to empty");
        }

        await this.providerSessions.cleanupDanglingSessionsOnWake(sandboxId);

        const project = current.project ? this.state.getAllProjects(this.config)[current.project] : undefined;
        const syncBaseline = current.syncManifest;
        await this.materializeSyncCacheInSandbox(sandboxId);
        await this.syncAgentFilesToSandbox(sandboxId, syncBaseline).catch((err) => {
          console.warn(
            `[sync-dirs] wake sync failed for ${sandboxId}; continuing wake with the sandbox's existing files:`,
            err instanceof Error ? err.message : err,
          );
        });

        let nextKlavAgent = current.klavAgentName;
        const klavProject = this.config.klav?.mode === "proxy" ? effectiveProjectKlav(this.config.klav, project) : null;
        if (klavProject && this.klav) {
          if (current.klavAgentName) {
            await this.klav.revokeForSandbox(current.klavAgentName).catch(() => {});
          }
          const prov = await this.klav.provisionForSandbox(this.boat, sandboxId, klavProject);
          nextKlavAgent = prov.agentName;
        }

        if (this.config.t3.autoUpdateOnWake || !current.upstreamToken) {
          const wdSecret = current.watchdogSecret ?? randomToken(32);
          await this.provisionRunningVm(
            slotName,
            sandboxId,
            project,
            wdSecret,
            current.llmToken,
            !current.upstreamToken,
            false,
            false,
            undefined,
            null,
            true,
          );
        }

        const endpoint = await this.boat.exposePort(sandboxId, 3773, {
          visibility: resolveProviderPortVisibility(this.config),
        });
        const now = new Date().toISOString();
        const updated = this.state.updateSlot(slotName, (s) => {
          s.upstreamUrl = endpoint.url;
          s.upstreamHeaders = endpoint.headers ?? null;
          s.klavAgentName = nextKlavAgent;
          s.phase = "running";
          s.lastActiveAt = now;
          s.lastHeartbeatAt = now;
          s.sleepingSince = null;
          s.lastError = null;
        });
        console.log(`[lifecycle] ${slotName} awake`);
        return updated;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.state.updateSlot(slotName, (s) => {
          if (s.sandboxId === sandboxId) {
            s.phase = "sleeping";
            s.lastError = msg;
          }
        });
        throw err;
      }
    });
  }

  /** Sentinel-owned stop: pauses the disposable VM without modifying any saved snapshot. */
  async sleep(slotName: string): Promise<SlotRecord> {
    return this.withSlotLock(slotName, async () => {
      const slot = this.state.getSlot(slotName);
      if (!slot) throw new Error(`Unknown slot "${slotName}"`);
      if (!slot.sandboxId) return slot;

      if (!hasCapability(this.boat, "pause") || !this.boat.pause) {
        console.warn(`[lifecycle] provider "${this.boat.name}" does not support pause; leaving ${slotName} running`);
        return slot;
      }

      console.log(`[lifecycle] pausing ${slotName} (sandbox=${slot.sandboxId})`);
      const sandboxId = slot.sandboxId;
      // Pause first: if Boat refuses it, the slot must remain running with its forwarder and Klav
      // sandbox intact. Once paused the forwarder is frozen with the VM; wake reprovisions it.
      await this.boat.pause(sandboxId);
      const project = slot.project ? this.state.getAllProjects(this.config)[slot.project] : undefined;
      const klavProject = this.config.klav?.mode === "proxy" ? effectiveProjectKlav(this.config.klav, project) : null;
      if (klavProject && this.klav) {
        // Best-effort only: a paused VM normally cannot answer the forwarder's control socket, but
        // providers whose pause is asynchronous may still honor it. The issuer-side revoke is the
        // security boundary; on failure the name stays in state so the next wake retries it.
        await releaseVmForwarder(this.boat, sandboxId).catch((err) => {
          console.warn(`[lifecycle] klav-forward release after pause failed for ${sandboxId}:`, err);
        });
        const klavAgentName = slot.klavAgentName;
        if (klavAgentName) {
          const revoked = await this.klav.revokeForSandbox(klavAgentName).then(
            () => true,
            (err) => {
              console.warn(`[lifecycle] Klav revoke after pause failed for ${sandboxId}:`, err);
              return false;
            },
          );
          if (revoked) {
            this.state.updateSlot(slotName, (s) => {
              if (s.klavAgentName === klavAgentName) s.klavAgentName = null;
            });
          }
        }
      }
      return this.state.updateSlot(slotName, (s) => {
        s.phase = "sleeping";
        s.sleepingSince = new Date().toISOString();
      });
    });
  }

  /**
   * Permanently delete the disposable VM behind `slotName`, revoke its ephemeral Klav agent,
   * and return the slot to `empty` while preserving `environmentId` and hashed client credentials.
   * Never touches any immutable golden snapshot!
   */
  async destroy(slotName: string, reason = "manual-reset"): Promise<SlotRecord> {
    return this.withSlotLock(slotName, () => this.destroyUnlocked(slotName, reason));
  }

  private async destroyUnlocked(slotName: string, reason: string): Promise<SlotRecord> {
    const slot = this.state.getSlot(slotName);
    if (!slot) throw new Error(`Unknown slot "${slotName}"`);
    const sandboxId = slot.sandboxId;
    const klavAgentName = slot.klavAgentName;

    if (!sandboxId) {
      return this.state.updateSlot(slotName, (s) => {
        s.phase = "empty";
        s.watchdogSecret = null;
        s.project = null;
        s.snapshot = null;
        s.t3ProjectId = null;
        s.klavAgentName = null;
        s.upstreamUrl = null;
        s.upstreamToken = null;
        s.syncManifest = undefined;
        s.sleepingSince = null;
      });
    }

    console.log(`[lifecycle] destroying ${slotName} sandbox=${sandboxId} (reason=${reason})`);
    this.state.queueDelete(sandboxId, `${slotName}:${reason}`, klavAgentName);
    this.state.updateSlot(slotName, (s) => {
      s.phase = "destroying";
    });

    if (klavAgentName && this.klav) {
      await this.klav.revokeForSandbox(klavAgentName).catch((err) => {
        console.warn(`[lifecycle] Klav revoke failed for ${klavAgentName} (reaper will retry):`, err);
      });
    }

    try {
      await this.boat.delete(sandboxId);
    } catch (err) {
      console.warn(`[lifecycle] direct delete of ${sandboxId} failed (reaper will retry):`, err);
    }

    const updated = this.state.updateSlot(slotName, (s) => {
      s.sandboxId = null;
      s.watchdogSecret = null;
      s.llmToken = null;
      s.mcpToken = null;
      s.klavAgentName = null;
      s.t3ProjectId = null;
      s.project = null;
      s.snapshot = null;
      s.upstreamUrl = null;
      s.upstreamHeaders = null;
      s.upstreamToken = null;
      s.syncManifest = undefined;
      s.phase = "empty";
      s.createdAt = null;
      s.lastHeartbeatAt = null;
      s.sleepingSince = null;
      s.lastError = null;
    });

    void this.reaperTick();
    return updated;
  }

  async handleWatchdogEvent(payload: WatchdogEventPayload): Promise<void> {
    const slot = this.state.getSlot(payload.slot);
    if (!slot || slot.sandboxId !== payload.sandboxId) {
      console.log(`[watchdog-cb] ignoring stale event ${payload.event} for ${payload.slot}/${payload.sandboxId}`);
      return;
    }

    switch (payload.event) {
      case "heartbeat":
        this.state.updateSlot(payload.slot, (s) => {
          if (s.sandboxId === payload.sandboxId) {
            s.lastHeartbeatAt = new Date().toISOString();
          }
        });
        this.boat.renewLease?.(payload.sandboxId).catch((err) =>
          console.warn(`[lifecycle] could not renew the provider lease of ${payload.sandboxId}: ${err instanceof Error ? err.message : String(err)}`),
        );
        break;

      case "all-archived": {
        const dirty = Boolean(payload.detail?.dirty);
        const unpushed = Boolean(payload.detail?.unpushed);
        const gitWarning =
          dirty || unpushed
            ? ` (Warning: ${[dirty && "uncommitted changes", unpushed && "unpushed commits"].filter(Boolean).join(" & ")})`
            : "";

        if (this.config.boat.archiveAction === "stop") {
          console.log(`[watchdog-cb] all chats archived in ${payload.slot} -> pausing VM ${payload.sandboxId}`);
          await this.sleep(payload.slot);
          await this.sendNotify(`T3 Boat: ${slot.label}`, `Chat archived — sandbox paused${gitWarning}.`);
        } else {
          console.log(`[watchdog-cb] all chats archived in ${payload.slot} -> destroying VM ${payload.sandboxId}`);
          await this.destroy(payload.slot, "chat-archived");
          await this.sendNotify(`T3 Boat: ${slot.label}`, `Chat archived — sandbox deleted ($0)${gitWarning}.`);
        }
        break;
      }

      case "idle":
        console.log(`[watchdog-cb] ${payload.slot} reported idle -> sentinel stopping VM ${payload.sandboxId}`);
        await this.sleep(payload.slot);
        break;

      case "agent-done":
        await this.sendNotify(`T3 Boat: ${slot.label}`, `Agent finished turn in ${slot.project ?? slot.name}.`);
        break;

      case "needs-input":
        await this.sendNotify(`T3 Boat: ${slot.label}`, `Agent is waiting for approval or input.`);
        break;

      case "runaway-killed": {
        const detail = parseRunawayKilledDetail(payload.detail);
        console.log(
          `[lifecycle] sandbox ${payload.sandboxId} (${slot.project ?? slot.name}) killed ${detail.killedCount} runaway process(es) ` +
            `(sigkill=${detail.sigkillCount}) for chat ${detail.threadId} (${detail.reason}) top=${JSON.stringify(detail.topCommands)}`,
        );
        break;
      }
    }
  }

  private seedBakedServerConfig(serverConfig: Record<string, unknown>): boolean {
    if (!this.config.hub && !this.state.getHub()) return false;

    let changed = false;
    this.state.updateHub((h) => {
      const existing = h.serverConfig && typeof h.serverConfig === "object" && !Array.isArray(h.serverConfig) ? h.serverConfig : null;
      const bakedSettings = serverConfig.settings;
      const bakedFullSettings = isFullServerSettings(bakedSettings);
      const settingsWithOverlay = () =>
        h.settingsOverlay && bakedFullSettings ? applySettingsOverlay(bakedSettings, h.settingsOverlay) : bakedSettings;

      if (!existing) {
        const next = { ...serverConfig };
        if (bakedFullSettings) next.settings = settingsWithOverlay();
        else delete next.settings;
        if (Object.keys(next).length > 0) {
          h.serverConfig = next;
          changed = true;
        }
        return;
      }

      const next: Record<string, unknown> = { ...existing };
      const missing = (key: string) => !Object.hasOwn(next, key) || next[key] === undefined || next[key] === null;
      for (const [key, value] of Object.entries(serverConfig)) {
        if (key === "providers" || key === "settings") continue;
        if (missing(key)) next[key] = value;
      }
      // A bake VM's provider probe is throwaway: once any real config carries a provider list,
      // live VM statuses own it and a rebake must never downgrade them.
      if (!Array.isArray(existing.providers) && Array.isArray(serverConfig.providers)) {
        next.providers = serverConfig.providers;
      }
      // Only a complete ServerSettings object is seedable. Partial bake output (notably `{}`)
      // must never replace the Hub fallback or an existing settings object.
      if (!isFullServerSettings(existing.settings) && bakedFullSettings) {
        next.settings = settingsWithOverlay();
      }
      if (JSON.stringify(existing) !== JSON.stringify(next)) {
        h.serverConfig = next;
        changed = true;
      }
    });
    return changed;
  }

  /**
   * Build or cleanly refresh an immutable golden snapshot (`"base"` or a configured project name).
   * - Always builds `env-*` from `base-t3` so base tooling & T3 updates always propagate cleanly.
   * - Keeps temp VM out of `pendingDeletes` until `finally` so the reaper never kills a live bake.
   * - Runs a live T3 smoke check & captures real descriptor/session templates before wiping `~/.t3/userdata`.
   */
  async bake(
    target: string,
    opts?: {
      t3Version?: string;
      t3Channel?: "stable" | "nightly";
      /**
       * Project bakes from a freshly verified `base` snapshot: pass `BAKE_FAST=1` when the exact
       * target version is pinned and the Hub already has the project's template, skipping the
       * redundant `t3 serve` boot and provider re-probe. Falls back to full verify if T3 differs.
       */
      fastProjectBake?: boolean;
      /** Called as each step starts; a throwing listener never fails the bake. */
      onProgress?: (step: BakeStep) => void;
      /**
       * Cancels the bake before its snapshot is saved: the running step is abandoned (and its `boat` process
       * killed), the bake rejects with `BakeCancelledError` and the temp VM is deleted at once. Once the
       * "save" step has started the signal is ignored, so a half-written snapshot is never left behind.
       */
      signal?: AbortSignal;
    },
  ): Promise<{ snapshot: string; t3Version: string; descriptor?: Record<string, unknown>; authSession?: Record<string, unknown> }> {
    if (!hasCapability(this.boat, "snapshots") || !this.boat.saveSnapshot || !this.boat.listSnapshots) {
      throw new Error(`Provider "${this.boat.name}" does not support named snapshots (bake is unavailable).`);
    }
    const effectiveT3Version = opts?.t3Version?.trim() || this.config.t3.version;
    const effectiveT3Channel = opts?.t3Channel ?? this.config.t3.channel;
    const allProjects = this.state.getAllProjects(this.config);
    const isBase = target === "base" || target === this.config.boat.baseSnapshot;
    const project = isBase ? undefined : allProjects[target];
    if (!isBase && !project) {
      throw new Error(`Unknown bake target "${target}". Use "base" or one of: ${Object.keys(allProjects).join(", ")}`);
    }
    const bakeKlavProject = !isBase && this.config.klav?.mode === "proxy" && this.klav
      ? effectiveProjectKlav(this.config.klav, project)
      : null;
    const bakeGitProfile = bakeKlavProject ? resolveKlavRouting(this.config.klav, bakeKlavProject).gitProfile : undefined;

    const signal = opts?.signal;
    const existingSnapshots = await this.boat.listSnapshots();
    const snapshotName = isBase ? this.config.boat.baseSnapshot : project!.snapshot;
    const size = project?.size ?? this.config.boat.defaultSize;

    // Always build project snapshots from base-t3 so base OS/t3/klav updates always propagate
    let fromSnapshot: string | undefined;
    if (isBase) {
      if (this.config.boat.baseFrom && existingSnapshots.includes(this.config.boat.baseFrom)) {
        fromSnapshot = this.config.boat.baseFrom;
      } else if (existingSnapshots.includes(this.config.boat.baseSnapshot)) {
        fromSnapshot = this.config.boat.baseSnapshot;
      }
    } else if (existingSnapshots.includes(this.config.boat.baseSnapshot)) {
      fromSnapshot = this.config.boat.baseSnapshot;
    }

    // One `[bake]` line per finished step, with its duration and the bake's total so far
    const bakeStartedAt = Date.now();
    let current: { step: BakeStep; at: number } | null = null;
    const endStep = (outcome: "done" | "failed" | "cancelled") => {
      if (!current) return;
      const now = Date.now();
      console.log(
        `[bake] ${target}: ${current.step} (${BAKE_STEPS[current.step].label}) ${outcome} in ${formatElapsed(now - current.at)}` +
          ` · total ${formatElapsed(now - bakeStartedAt)}`,
      );
      current = null;
    };
    const beginStep = (step: BakeStep) => {
      endStep("done");
      current = { step, at: Date.now() };
      try {
        opts?.onProgress?.(step);
      } catch (err) {
        console.warn(`[bake] ${target}: progress listener failed:`, err);
      }
    };

    const tempName = `${this.config.boat.sandboxPrefix}bake-${target}-${Date.now().toString(36)}`;
    console.log(`[bake] creating temp VM ${tempName} (from=${fromSnapshot ?? "fresh-ubuntu"}) -> target snapshot "${snapshotName}"`);
    throwIfBakeCancelled(signal);
    beginStep("create");
    let tempId: string;
    try {
      // Never raced against the signal: losing the id would leak the VM. A cancel lands right after.
      tempId = await this.boat.create({ name: tempName, size, fromSnapshot });
    } catch (err) {
      endStep("failed");
      throw err;
    }
    this.inFlightBakes.add(tempId);
    let saving = false;
    const execOk = (script: string, timeoutSecs: number) =>
      abortable(this.boat.execOk(tempId, script, timeoutSecs, { signal }), signal);
    const upload = (localPath: string, remotePath: string) =>
      abortable(this.boat.upload(tempId, localPath, remotePath, { signal }), signal);

    try {
      // A VM made from a snapshot reports running while Boat still restores its home over FUSE: what the bake
      // writes there before Boat retires that mount can be missing from the snapshot. Wait first (bounded).
      if (fromSnapshot) {
        const waitSecs = this.snapshotRestoreWaitSecs;
        const [outcome, secs] = (await execOk(snapshotRestoreWaitScript(waitSecs), waitSecs + 30)).trim().split(" ");
        if (outcome === "restored") console.log(`[bake] ${target}: Boat finished restoring the home of ${tempId} (waited ${secs}s)`);
        else if (outcome === "timeout") {
          console.warn(
            `[bake] ${target}: Boat is still restoring the home of ${tempId} after ${waitSecs}s (no /var/lib/ascii-lazy/hydration-done, or /home/user still on FUSE); baking anyway, the snapshot may miss what is written now`,
          );
        }
      }
      throwIfBakeCancelled(signal);
      beginStep("upload");
      const hasForwardBin = isBase && Boolean(this.config.klav?.forwardBinaryPath && existsSync(this.config.klav.forwardBinaryPath));
      const hasTailnetUp = isBase && Boolean(this.config.klav?.tailnetUpScriptPath && existsSync(this.config.klav.tailnetUpScriptPath));
      const hasLinuxBin = isBase && Boolean(this.config.klav?.linuxBinaryPath && existsSync(this.config.klav.linuxBinaryPath));
      const hasSkill = isBase && Boolean(this.config.klav?.skillPath && existsSync(this.config.klav.skillPath));
      const hasSettingsFile = Boolean(this.config.t3.settingsFile && existsSync(this.config.t3.settingsFile));

      await execOk(
        hasSkill
          ? "mkdir -p ~/.t3-sentinel ~/.claude/skills/klav && chmod 700 ~/.t3-sentinel"
          : "mkdir -p ~/.t3-sentinel && chmod 700 ~/.t3-sentinel",
        30,
      );

      // Upload all bake files in parallel to avoid N sequential scp round-trips.
      // Uploading t3-settings.json here also ensures it is present if a fast project bake falls back to full verify.
      const uploads: Array<Promise<void>> = [
        upload(PROVISION_SCRIPT, "~/.t3-sentinel/provision-base.sh"),
        upload(WATCHDOG_SCRIPT, "~/.t3-sentinel/watchdog.mjs"),
      ];
      if (hasSettingsFile) uploads.push(upload(this.config.t3.settingsFile!, "~/.t3-sentinel/t3-settings.json"));
      if (hasForwardBin) uploads.push(upload(this.config.klav!.forwardBinaryPath!, "/tmp/klav-forward-bin"));
      if (hasTailnetUp) uploads.push(upload(this.config.klav!.tailnetUpScriptPath!, "/tmp/klav-tailnet-up"));
      if (hasLinuxBin) uploads.push(upload(this.config.klav!.linuxBinaryPath!, "/tmp/klav-bin"));
      if (hasSkill) uploads.push(upload(this.config.klav!.skillPath!, "~/.claude/skills/klav/SKILL.md"));
      await Promise.all(uploads);

      const klavInstalls: string[] = [];
      if (hasForwardBin) {
        klavInstalls.push("sudo install -m 755 -o root -g root /tmp/klav-forward-bin /usr/local/bin/klav-forward && rm -f /tmp/klav-forward-bin");
      }
      if (hasTailnetUp) {
        klavInstalls.push("sudo install -m 755 -o root -g root /tmp/klav-tailnet-up /usr/local/sbin/klav-tailnet-up && rm -f /tmp/klav-tailnet-up");
      }
      if (hasLinuxBin) {
        klavInstalls.push("sudo install -m 755 /tmp/klav-bin /usr/local/bin/klav && rm -f /tmp/klav-bin");
      }
      if (klavInstalls.length > 0) {
        await execOk(klavInstalls.join(" && "), 60);
      }

      // Bake content-hashed syncDirs into the snapshot-safe ~/.t3-sentinel cache, then materialize them
      // into the agent config locations Boat may strip out of the snapshot itself.
      let bakedSyncManifest: SyncedFilesManifest | undefined;
      if (isBase && (this.config.boat.syncDirs?.length ?? 0) > 0) {
        const scanned = scanSyncDirs(this.config.boat.syncDirs!);
        const prevManifest = this.state.getBake("base")?.syncManifest;
        const syncDiff = diffSyncDirs(scanned, prevManifest);
        const cacheState = await this.validateAndMaterializeSyncCache(tempId, scanned.manifest.rootHash);
        if (cacheState !== "ok") {
          const cacheBundle = buildProvisionBundle(buildSyncCacheFiles(scanned));
          const localDir = mkdtempSync(join(tmpdir(), "t3-sentinel-syncbake-"));
          try {
            chmodSync(localDir, 0o700);
            const localArchive = join(localDir, "sync-cache.tar");
            writeFileSync(localArchive, cacheBundle.archive, { mode: 0o600 });
            await upload(localArchive, cacheBundle.remoteArchive);
          } finally {
            rmSync(localDir, { recursive: true, force: true });
          }
          await execOk(`rm -rf ${SYNC_CACHE_DIR} || exit 1\n${cacheBundle.placeScript}`, 120);
          await execOk(buildSyncCacheMaterializeCommand(), 30);
          console.log(
            `[bake] refreshed sync cache with ${scanned.entries.size} file(s) and materialized syncDirs into base (hash=${scanned.manifest.rootHash.slice(0, 12)})`,
          );
        } else if (scanned.entries.size > 0) {
          console.log(`[bake] sync cache unchanged (${scanned.entries.size} files, hash=${scanned.manifest.rootHash.slice(0, 12)})`);
        }
        if (syncDiff.removed.length > 0) {
          await execOk(buildRemoveSyncedFilesScript(syncDiff.removed), 30);
          console.log(`[bake] removed ${syncDiff.removed.length} deleted syncDirs file(s) from base`);
        }
        bakedSyncManifest = scanned.manifest;
      }

      if ((isBase && this.config.boat.baseBakeCmd) || project?.bakeCmd) beginStep("install");
      if (isBase && this.config.boat.baseBakeCmd) {
        console.log(`[bake] running baseBakeCmd...`);
        await execOk(this.config.boat.baseBakeCmd, 600);
      }

      if (project?.bakeCmd) {
        let bakeKlavSandbox: string | null = null;
        if (bakeGitProfile && this.klav) {
          console.log(`[bake] starting ephemeral Klav Git proxy sandbox for ${target} (profile=${bakeGitProfile})...`);
          const prov = await this.klav.provisionForSandbox(
            this.boat,
            tempId,
            {
              profiles: [bakeGitProfile],
              gitProfile: bakeGitProfile,
            },
            undefined,
            { exclusiveProfiles: [bakeGitProfile] },
          );
          bakeKlavSandbox = prov.agentName;
        }

        const cleanupBakeKlav = async (handle: string) => {
          const failures: string[] = [];
          try {
            // Deliberately not abortable: even a cancelled/failed bake must not freeze the proxy into a snapshot.
            await this.boat.execOk(tempId, buildKlavGitProxyCleanupScript(), 60);
          } catch (err) {
            failures.push(`klav-forward/git cleanup: ${err instanceof Error ? err.message : String(err)}`);
          }
          try {
            await this.klav!.revokeForSandbox(handle);
          } catch (err) {
            failures.push(`Klav sandbox revoke: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (failures.length > 0) throw new Error(`could not fully clean up the ephemeral Klav Git proxy: ${failures.join("; ")}`);
        };

        let bakeFailure: unknown = null;
        let bakeFailed = false;
        // `injectFiles` marked `bake: true` (e.g. git credentials for a private clone) exist only while bakeCmd runs
        let bakeFiles: string[] = [];
        try {
          bakeFiles = await this.stageBakeInjectFiles(tempId);
          console.log(`[bake] running bakeCmd for ${target}...`);
          await execOk(project.bakeCmd, project.bakeTimeoutSecs ?? 900);
        } catch (err) {
          bakeFailed = true;
          bakeFailure = err;
        }
        if (bakeFiles.length > 0) {
          // Deliberately not abortable, and fatal when it fails: the snapshot must never carry these files
          await this.removeBakeInjectFiles(tempId, bakeFiles);
        }
        if (bakeKlavSandbox) {
          try {
            await cleanupBakeKlav(bakeKlavSandbox);
          } catch (cleanupErr) {
            if (!bakeFailed) throw cleanupErr;
            console.warn(`[bake] ${target}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
          }
        }
        if (bakeFailed) throw bakeFailure;
      }
      if (project?.workdir) {
        // With a repo, a folder is not enough: chats boot from this checkout (and skip it silently without .git)
        await execOk(
          project.repo
            ? `git -C ${shellQuote(project.workdir)} rev-parse --git-dir >/dev/null 2>&1 || { echo "[bake] project workdir ${project.workdir} is not a git repository after bakeCmd; refusing to save broken snapshot" >&2; exit 1; }`
            : `test -d ${shellQuote(project.workdir)} || { echo "[bake] project workdir ${project.workdir} is missing after bakeCmd; refusing to save broken snapshot" >&2; exit 1; }`,
          15,
        );
      }

      beginStep("verify");
      const pins = this.state.getHub()?.agentPins;
      if (this.config.provider?.type === "daytona" && pins) await execOk(agentInstallScript(pins), 180);
      const hubState = this.state.getHub();
      const useFastProjectBake =
        !isBase &&
        opts?.fastProjectBake === true &&
        fromSnapshot === this.config.boat.baseSnapshot &&
        effectiveT3Version !== "latest" &&
        (!hubState || Boolean(hubState.projectTemplates[target]?.shell));

      // Update t3, smoke-test t3 serve, optionally pre-prepare ACP agents & provider runtimes, capture templates, then wipe per-VM userdata
      const bakeEnv = [
        `T3_VERSION=${shellQuote(effectiveT3Version)}`,
        `T3_CHANNEL=${shellQuote(effectiveT3Channel)}`,
        `BAKE_CLEAN=1`,
      ];
      if (useFastProjectBake) bakeEnv.push(`BAKE_FAST=1`);
      // base-t3 carries the Bun that project bakes and chats run `bun install --frozen-lockfile` with
      if (isBase) bakeEnv.push(`BAKE_PIN_BUN=1`);
      if (isBase && this.config.t3.preinstallBrowser === true) bakeEnv.push(`T3_PREINSTALL_BROWSER=1`);
      if (isBase && this.config.klav?.mode === "proxy") {
        bakeEnv.push(`KLAV_PROXY_MODE=1`);
        if (this.config.klav.forwarderUrl && this.config.klav.forwarderSha256) {
          bakeEnv.push(`KLAV_FORWARDER_URL=${shellQuote(this.config.klav.forwarderUrl)}`);
          bakeEnv.push(`KLAV_FORWARDER_SHA256=${shellQuote(this.config.klav.forwarderSha256)}`);
        }
      }
      // Project bakes also report the project's refs and default branch (see provision-base.sh)
      if (project) bakeEnv.push(`BAKE_PROJECT_WORKDIR=${shellQuote(project.workdir)}`);
      // Base bakes install the runtimes; project bakes (built from base-t3) only verify them. Either way the
      // script waits until the provider status caches report installed before the snapshot is taken.
      const acpAgents = this.config.t3.prepareAcpAgents ?? [];
      const providers = this.config.t3.installProviders ?? [];
      if (acpAgents.length > 0) {
        const name = isBase ? "T3_PREPARE_ACP_AGENTS" : "T3_VERIFY_ACP_AGENTS";
        bakeEnv.push(`${name}=${shellQuote(acpAgents.join(","))}`);
      }
      if (providers.length > 0) {
        const name = isBase ? "T3_INSTALL_PROVIDERS" : "T3_VERIFY_PROVIDERS";
        bakeEnv.push(`${name}=${shellQuote(providers.join(","))}`);
      }
      const hasProviderWork = acpAgents.length > 0 || providers.length > 0;
      // Verification itself can take up to ~180s (Antigravity validation alone up to 90s)
      const bakeProvisionTimeout = hasProviderWork ? (isBase ? 1200 : 600) : 300;
      // Ensure zero ephemeral Klav keys ever leak into a golden snapshot, then run provision-base.sh
      // The snapshot carries the git identity (base: top-level `git`; project: its override wins)
      const setGitIdentity = gitIdentityScript(resolveGitIdentity(this.config, project));
      const out = await execOk(
        `rm -rf ~/.config/klav/agents && ${setGitIdentity ? `${setGitIdentity} && ` : ""}${bakeEnv.join(" ")} bash ~/.t3-sentinel/provision-base.sh`,
        bakeProvisionTimeout,
      );
      const parsed = lastJsonLine<{
        t3Version?: string;
        descriptor?: Record<string, unknown>;
        authSession?: Record<string, unknown>;
        projectShell?: Record<string, unknown>;
        vcsRefs?: unknown;
        defaultBranch?: string;
        serverConfig?: Record<string, unknown>;
      }>(out);

      // Only base bakes (or the very first bake before any template exists) refresh the global
      // descriptor/auth templates so a background project bake never clobbers base's serverVersion.
      if ((isBase || !this.state.getTemplates().descriptor) && (parsed.descriptor || parsed.authSession)) {
        this.state.setTemplates(parsed.descriptor ?? null, parsed.authSession ?? null);
      }
      if (isBase && parsed.serverConfig && this.seedBakedServerConfig(parsed.serverConfig)) {
        this.onServerConfigSeeded?.();
      }
      // The project as the bake VM's T3 reported it: the Hub's no-VM answers start from these
      if (!isBase && this.state.getHub() && (parsed.projectShell || parsed.vcsRefs || parsed.defaultBranch)) {
        this.state.updateHub((h) => {
          h.projectTemplates[target] = {
            ...(h.projectTemplates[target] ?? {}),
            ...(parsed.projectShell && typeof parsed.projectShell === "object" ? { shell: parsed.projectShell } : {}),
            ...(templateVcsRefs(parsed.vcsRefs) ? { vcsRefs: templateVcsRefs(parsed.vcsRefs)! } : {}),
            ...(parsed.defaultBranch ? { defaultBranch: parsed.defaultBranch } : {}),
          };
        });
      }

      // Flush every write of the bake to the VM's disk before it stops and the snapshot is taken
      await execOk("sync", 120);
      if (hasCapability(this.boat, "pause") && this.boat.pause) {
        beginStep("stop");
        await abortable(this.boat.pause(tempId), signal);
        // `boat stop` transitions through `archiving` before reaching `stopped`; wait until snapshotable. Through
        // the REST API that covers the whole disk archive: 2m38s for t3code's deps, over 3 min on another try.
        await this.waitUntilStopped(tempId, 600_000, signal);
      }
      // Last point a cancel can land: from "save" on (no await in between) the snapshot is finished, not abandoned
      throwIfBakeCancelled(signal);
      console.log(`[bake] saving immutable snapshot "${snapshotName}"...`);
      saving = true;
      beginStep("save");
      await this.boat.saveSnapshot(tempId, snapshotName);
      endStep("done");

      const t3Version = parsed.t3Version ?? "unknown";
      const bakeRecord = {
        snapshot: snapshotName,
        t3Version,
        bakedAt: new Date().toISOString(),
        ...(bakedSyncManifest ? { syncManifest: bakedSyncManifest } : {}),
      };
      this.state.setBake(target, bakeRecord);
      // Projects that share this snapshot (e.g. sibling repos baked into one workspace) are baked by this run too:
      // record it for them, so the daily schedule and version checks do not bake the same snapshot again
      if (!isBase) {
        for (const [name, other] of Object.entries(allProjects)) {
          if (name !== target && other.snapshot === snapshotName) this.state.setBake(name, { ...bakeRecord });
        }
      }
      console.log(`[bake] snapshot "${snapshotName}" ready (${t3Version})`);
      return { snapshot: snapshotName, t3Version, descriptor: parsed.descriptor, authSession: parsed.authSession };
    } finally {
      endStep(signal?.aborted && !saving ? "cancelled" : "failed");
      this.inFlightBakes.delete(tempId);
      this.state.queueDelete(tempId, `bake-temp:${target}`);
      console.log(`[bake] deleting temporary VM ${tempId}`);
      await this.boat.delete(tempId).catch((e) => console.warn(`[bake] cleanup delete deferred to reaper:`, e));
      void this.reaperTick();
    }
  }

  /** Places the `injectFiles` marked `bake: true` into a bake VM; returns their remote paths. */
  private async stageBakeInjectFiles(sandboxId: string): Promise<string[]> {
    const placed: string[] = [];
    for (const file of this.config.boat.injectFiles) {
      if (!file.bake || !existsSync(file.from)) continue;
      const remoteDir = file.to.includes("/") ? file.to.slice(0, file.to.lastIndexOf("/")) : ".";
      await this.boat.execOk(sandboxId, `mkdir -p ${remoteDir}`, 30);
      placed.push(file.to);
      await this.boat.upload(sandboxId, file.from, file.to);
      await this.boat.execOk(sandboxId, `chmod ${file.mode ?? "600"} ${file.to}`, 30);
    }
    if (placed.length > 0) console.log(`[bake] placed ${placed.length} bake-time inject file(s) for bakeCmd`);
    return placed;
  }

  /** Deletes the bake-time inject files again and checks they are gone, so no snapshot carries them. */
  private async removeBakeInjectFiles(sandboxId: string, paths: string[]): Promise<void> {
    const quoted = paths.map((p) => (p.startsWith("~/") ? `"$HOME"/${shellQuote(p.slice(2))}` : shellQuote(p)));
    await this.boat.execOk(
      sandboxId,
      `rm -f ${quoted.join(" ")}\nfor f in ${quoted.join(" ")}; do [ ! -e "$f" ] || { echo "bake-time inject file $f still present" >&2; exit 1; }; done`,
      30,
    );
    console.log(`[bake] removed ${paths.length} bake-time inject file(s) before saving`);
  }

  async reaperTick(): Promise<void> {
    let liveList;
    // A Hub VM recorded after this moment may be missing from the list below without being gone
    const listedAt = Date.now();
    try {
      liveList = await this.boat.list();
    } catch (err) {
      console.warn("[reaper] boat list failed:", err);
      return;
    }

    const liveIds = new Set(liveList.map((s) => s.id));
    const liveById = new Map(liveList.map((s) => [s.id, s]));

    // 1. Drain pending delete queue (skip anything still actively baking!)
    for (const pending of this.state.listPendingDeletes()) {
      if (this.inFlightBakes.has(pending.sandboxId)) continue;
      if (!liveIds.has(pending.sandboxId)) {
        this.state.removePendingDelete(pending.sandboxId);
        console.log(`[reaper] confirmed gone: ${pending.sandboxId}`);
      } else {
        if (pending.klavAgentName && this.klav) {
          await this.klav.revokeForSandbox(pending.klavAgentName).catch(() => {});
        }
        console.log(`[reaper] retrying delete of ${pending.sandboxId} (${pending.reason})`);
        await this.boat.delete(pending.sandboxId).catch((e) => console.warn(`[reaper] delete retry failed:`, e));
      }
    }

    // 2. Reconcile slot states in BOTH directions & enforce optional maxSleepingHours
    const activeIds = new Set<string>();
    for (const hubSb of this.state.listHubSandboxes()) {
      activeIds.add(hubSb.sandboxId);
      const remote = liveById.get(hubSb.sandboxId);
      if (!remote && hubSb.phase === "sleeping" && hubSb.parkedAt && this.onParkedHubSandboxGone) {
        // A parked VM Boat no longer lists (its disk expired): its settled chat stays, read only
        console.warn(`[reaper] parked hub sandbox ${hubSb.sandboxId} disappeared remotely -> its chat stays read only`);
        await this.onParkedHubSandboxGone(hubSb.sandboxId).catch((e) => console.warn("[reaper] parked expiry failed:", e));
      } else if (!remote && hubSb.phase !== "provisioning" && !(Date.parse(hubSb.createdAt) >= listedAt)) {
        console.warn(`[reaper] hub sandbox ${hubSb.sandboxId} disappeared remotely -> removing`);
        if (this.onHubSandboxGone) {
          // The Hub drops its bridge, routes and chat rows too, and revokes Klav
          await this.onHubSandboxGone(hubSb.sandboxId).catch((e) => console.warn("[reaper] hub cleanup failed:", e));
        } else {
          if (hubSb.klavAgentName && this.klav) {
            await this.klav.revokeForSandbox(hubSb.klavAgentName).catch(() => {});
          }
          this.state.removeHubSandbox(hubSb.sandboxId);
        }
      } else if (remote && remote.state === "stopped" && hubSb.phase === "running") {
        // Stopped outside the Hub (watchdog backstop): end its Klav proxy sandbox too; the wake mints a new one
        // On failure the name stays, so the wake's revoke of a previous sandbox retries it
        const endKlav =
          this.config.klav?.mode === "proxy" &&
          !!this.klav &&
          !!hubSb.klavAgentName &&
          (await this.klav.revokeForSandbox(hubSb.klavAgentName).then(
            () => true,
            () => false,
          ));
        this.state.updateHubSandbox(hubSb.sandboxId, (s) => {
          s.phase = "sleeping";
          s.llmToken = null;
      s.mcpToken = null;
          // Stopped by its own watchdog (idle backstop), not parked by the Hub
          s.parkedAt = null;
          if (endKlav) s.klavAgentName = null;
          s.sleepingSince = remote.stoppedAt ?? new Date().toISOString();
          s.sleepReason = "Stopped externally in Boat (or by watchdog backstop)";
        });
        this.onHubSandboxStopped?.(hubSb.sandboxId);
      }
    }
    const maxSleepMs = this.config.boat.maxSleepingHours > 0 ? this.config.boat.maxSleepingHours * 3600_000 : 0;

    for (const slot of this.state.listSlots()) {
      if (!slot.sandboxId) continue;
      activeIds.add(slot.sandboxId);

      const remote = liveById.get(slot.sandboxId);
      if (!remote && slot.phase !== "provisioning") {
        console.warn(`[reaper] slot ${slot.name} sandbox ${slot.sandboxId} disappeared remotely -> resetting to empty`);
        if (slot.klavAgentName && this.klav) {
          await this.klav.revokeForSandbox(slot.klavAgentName).catch(() => {});
        }
        this.state.updateSlot(slot.name, (s) => {
          s.sandboxId = null;
          s.watchdogSecret = null;
          s.klavAgentName = null;
          s.t3ProjectId = null;
          s.upstreamUrl = null;
          s.upstreamToken = null;
          s.syncManifest = undefined;
          s.project = null;
          s.snapshot = null;
          s.phase = "empty";
          s.sleepingSince = null;
        });
        continue;
      }

      if (remote && remote.state === "stopped" && slot.phase === "running") {
        this.state.updateSlot(slot.name, (s) => {
          s.phase = "sleeping";
          s.sleepingSince = remote.stoppedAt ?? new Date().toISOString();
        });
      } else if (remote && remote.state === "running" && slot.phase === "sleeping") {
        // Reconcile the reverse direction: if VM is still running despite local "sleeping" state, fix phase!
        this.state.updateSlot(slot.name, (s) => {
          s.phase = "running";
          s.sleepingSince = null;
        });
      }

      if (maxSleepMs > 0 && slot.phase === "sleeping" && slot.sleepingSince) {
        const asleepFor = Date.now() - Date.parse(slot.sleepingSince);
        if (asleepFor > maxSleepMs) {
          console.log(`[reaper] ${slot.name} slept >${this.config.boat.maxSleepingHours}h -> destroying`);
          await this.destroy(slot.name, "max-sleeping-hours");
        }
      }
    }

    // 3. Kill orphan sandboxes matching our prefix (never touch in-flight bakes, in-flight Hub spawns, or active slots)
    for (const sb of liveList) {
      if (!sb.name?.startsWith(this.config.boat.sandboxPrefix)) continue;
      if (this.isExternalSandboxOwner?.({ id: sb.id, ...(sb.name ? { name: sb.name } : {}) })) continue;
      if (activeIds.has(sb.id) || this.inFlightBakes.has(sb.id) || this.inFlightSpawns.has(sb.id)) continue;
      if (this.state.listPendingDeletes().some((d) => d.sandboxId === sb.id)) continue;
      if (this.locks.size > 0 || this.reservedSlots.size > 0 || this.inFlightSpawns.size > 0) continue;
      console.warn(`[reaper] found orphan sentinel sandbox ${sb.id} (${sb.name}) -> queueing delete`);
      this.state.queueDelete(sb.id, "orphan");
      await this.boat.delete(sb.id).catch((e) => console.warn("[reaper] orphan delete failed:", e));
    }
  }

  private async scheduledBakeTick(): Promise<void> {
    const now = new Date();
    const hourUtc = now.getUTCHours();
    const todayKey = now.toISOString().slice(0, 10);

    if (this.config.boat.baseBakeHourUtc !== undefined && this.config.boat.baseBakeHourUtc === hourUtc) {
      const last = this.state.getBake("base")?.bakedAt;
      if ((!last || !last.startsWith(todayKey)) && this.scheduledBakeAttempted.get("base") !== todayKey) {
        this.scheduledBakeAttempted.set("base", todayKey);
        console.log("[bake-cron] running scheduled daily bake for base snapshot");
        try {
          await this.bake("base");
        } catch (err) {
          console.error("[bake-cron] scheduled base bake failed (will not retry today):", err instanceof Error ? err.message : err);
        }
      }
    }

    for (const [name, proj] of Object.entries(this.state.getAllProjects(this.config))) {
      if (proj.bakeHourUtc === undefined || proj.bakeHourUtc !== hourUtc) continue;
      const last = this.state.getBake(name)?.bakedAt;
      if ((last && last.startsWith(todayKey)) || this.scheduledBakeAttempted.get(name) === todayKey) continue;
      this.scheduledBakeAttempted.set(name, todayKey);
      console.log(`[bake-cron] running scheduled daily bake for "${name}"`);
      try {
        await this.bake(name);
      } catch (err) {
        console.error(`[bake-cron] scheduled bake failed for "${name}" (will not retry today):`, err instanceof Error ? err.message : err);
      }
    }
  }

  /**
   * Reusable VM provisioning for both Slot mode and Hub mode:
   * uploads scripts, watchdog secrets, ephemeral LLM proxy token, T3 settings, optional files/.env,
   * runs `provision-base.sh`, and returns `{ descriptor, authSession, upstreamToken }`.
   */
  async provisionStandaloneVm(opts: {
    sandboxId: string;
    watchdogSlotKey: string;
    environmentId: string;
    label: string;
    projectName: string;
    project: ProjectConfig | undefined;
    watchdogSecret: string;
    llmToken: string | null;
    mcpToken?: string | null;
    mintToken: boolean;
    /** Resolved overload thresholds for the in-VM watchdog; omitted when disabled or already at target size. */
    autoUpsize?: ResolvedAutoUpsizeConfig | null;
    /** Resolved runaway auto-kill thresholds for the in-VM watchdog, or false when explicitly disabled. */
    autoKillRunaway?: ResolvedAutoKillRunawayConfig | false | null;
    /**
     * Fresh VMs only: stage stored provider sign-ins (`t3.persistProviderSessions`) so T3 starts
     * signed in. Never set on wake, where the VM's own copy may be newer.
     */
    injectProviderSessions?: boolean;
    /**
     * Fresh VMs on providers without snapshots: install `t3.prepareAcpAgents` / `t3.installProviders`
     * at boot, since no baked base image carries those runtimes.
     */
    installProviderRuntimes?: boolean;
    /**
     * Fresh VMs from a project snapshot only: move `project.workdir` to the remote's default branch
     * (discarding what the bake left), before `envFile`, `bootCmd` and T3. Never on wake.
     */
    syncRepoToRemote?: boolean;
    /**
     * Work that must finish before `bootCmd` and `provision-base.sh` start (Klav, which writes
     * `~/.klav-forward` and the shell env both read). Started by the caller right after create, so it
     * runs while the files upload and the repo syncs; its rejection fails provisioning.
     */
    beforeBoot?: Promise<unknown>;
    /** Hub chat VMs only: install the sentinel xdg-open shim that reports Devin sign-in links. */
    installDevinAuthOpener?: boolean;
    /** Omit syncDirs from this provisioning pass (wake paths refresh them separately as non-fatal). */
    skipSyncDirs?: boolean;
  }): Promise<{
    descriptor?: Record<string, unknown>;
    authSession?: Record<string, unknown>;
    upstreamToken?: string;
    t3Version?: string;
    /** Instance IDs whose stored sign-in was staged into this VM. */
    injectedProviderSessions?: string[];
    /** Outcome of `syncRepoToRemote`, when it ran. */
    repoSync?: RepoSyncResult;
    /** How long `syncRepoToRemote` took, when it ran. */
    repoSyncMs?: number;
    /** How long putting the provisioning files in place took (the bundle, or one upload per file). */
    uploadMs?: number;
    /** How long provisioning waited on `beforeBoot` (Klav still running after the files were placed). */
    klavWaitMs?: number;
    /** Current host `boat.syncDirs` manifest once its delta was placed in this VM. */
    syncManifest?: SyncedFilesManifest;
  }> {
    const { sandboxId, watchdogSlotKey, environmentId, label, projectName, project, watchdogSecret, llmToken, mcpToken, mintToken } = opts;
    // Stored sign-ins are only staged on providers with a file transfer (`download`): elsewhere the
    // upload would carry the token inside the provider's exec request bodies
    const canStageSessions = typeof this.boat.download === "function";
    if (opts.injectProviderSessions && !canStageSessions && this.providerSessions.enabledInstances().length > 0) {
      if (!this.warnedNoSessionInject) {
        this.warnedNoSessionInject = true;
        console.warn(
          `[sessions] provider ${this.boat.name} has no file download; stored provider sign-ins are not copied into its VMs`,
        );
      }
    }
    const staged = opts.injectProviderSessions && canStageSessions ? this.providerSessions.stagedCredentials() : [];
    const bootSecrets = JSON.stringify(
      {
        slot: watchdogSlotKey,
        sandboxId,
        callbackUrl: `https://${this.config.controlHost}/internal/watchdog`,
        watchdogSecret,
        sleepAfterSecs: this.config.boat.sleepAfterSecs,
        archiveGraceSecs: this.config.boat.archiveGraceSecs,
        deleteWhen: this.config.boat.deleteWhen,
        projectWorkdir: project?.workdir ?? null,
        ...(opts.autoUpsize ? { autoUpsize: opts.autoUpsize } : {}),
        ...(opts.autoKillRunaway !== undefined && opts.autoKillRunaway !== null ? { autoKillRunaway: opts.autoKillRunaway } : {}),
      },
      null,
      2,
    );
    const klavProject = this.config.klav?.mode === "proxy" ? effectiveProjectKlav(this.config.klav, project) : null;
    const klavRouting = klavProject ? resolveKlavRouting(this.config.klav, klavProject) : null;
    const llmProxyActive = !!(this.config.llmProxy && llmToken);
    if (llmProxyActive && klavRouting?.anthropicProfile && !this.warnedKlavAnthropicPrecedence) {
      this.warnedKlavAnthropicPrecedence = true;
      console.warn(
        "[klav] llmProxy takes precedence over klav.anthropicProfile for Anthropic routing; remove llmProxy to route Claude through klav-forward",
      );
    }
    const claudeSettings = buildClaudeSettingsJson({
      ...(llmProxyActive ? { llmProxyHost: this.config.llmProxy!.host, llmToken } : {}),
      ...(!llmProxyActive && klavRouting?.anthropicProfile ? { klavAnthropicProfile: klavRouting.anthropicProfile } : {}),
    });
    const mcpServersManifest =
      this.config.mcpProxy && mcpToken && Object.keys(this.config.mcpProxy.servers).length > 0
        ? JSON.stringify(buildVmMcpServersManifest(this.config.mcpProxy, mcpToken), null, 2)
        : null;
    const syncDirs = this.config.boat.syncDirs ?? [];
    const syncScan = !opts.skipSyncDirs && syncDirs.length > 0 ? scanSyncDirs(syncDirs) : null;
    let syncDiff: SyncDiff | null = null;
    let syncCacheFiles: BundleFile[] = [];
    let resetSyncCache = false;
    if (syncScan) {
      const bakedManifest = this.state.getBake("base")?.syncManifest;
      const bakedDiff = diffSyncDirs(syncScan, bakedManifest);
      const cacheState = bakedManifest?.rootHash ? await this.validateAndMaterializeSyncCache(sandboxId, bakedManifest.rootHash) : "missing";
      if (cacheState !== "ok" && (syncScan.entries.size > 0 || bakedDiff.removed.length > 0)) {
        syncDiff = LifecycleManager.fullSyncDiff(syncScan, bakedDiff.removed);
        resetSyncCache = true;
      } else {
        syncDiff = bakedDiff;
      }
      if (!syncDiff.unchanged) {
        syncCacheFiles = buildSyncCacheFiles(syncScan, LifecycleManager.changedSyncEntries(syncScan, syncDiff.changed));
      }
      if (syncDiff.unchanged && syncDiff.totalFiles > 0) {
        console.log(`[sync-dirs] ${sandboxId}: unchanged (${syncDiff.totalFiles} files in snapshot; 0 bytes uploaded)`);
      } else if (!syncDiff.unchanged) {
        console.log(
          `[sync-dirs] ${sandboxId}: ${resetSyncCache ? "snapshot cache missing/stale; full refresh" : "delta"} +${syncDiff.changed.length} changed, -${syncDiff.removed.length} removed (of ${syncDiff.totalFiles} files)`,
        );
      }
    }
    const runsRepoSync = !!(opts.syncRepoToRemote && project);
    const envFile =
      project?.envFile && existsSync(project.envFile)
        ? { from: project.envFile, to: project.envTarget ?? `${project.workdir}/.env` }
        : null;

    const uploadStartedAt = Date.now();
    let injected: Set<string>;
    let placeEnvAfterSync: (() => Promise<void>) | null = null;
    if (canStageSessions) {
      // Providers with a file transfer: every file in one archive, one upload, one place exec
      const res = await this.uploadProvisionBundle(sandboxId, {
        installDevinAuthOpener: opts.installDevinAuthOpener === true,
        staged,
        bootSecrets,
        claudeSettings,
        mcpServersManifest,
        extraFiles: syncDiff?.changed ?? [],
        removedFiles: syncDiff?.removed ?? [],
        syncCacheFiles,
        resetSyncCache,
        envFile,
        deferEnv: runsRepoSync,
      });
      injected = res.injected;
      const deferred = res.deferred;
      if (deferred.length > 0) {
        placeEnvAfterSync = async () => {
          await this.boat.execOk(sandboxId, placeDeferredScript(deferred), 30);
        };
      }
    } else {
      injected = await this.uploadProvisionFilesOneByOne(sandboxId, {
        installDevinAuthOpener: opts.installDevinAuthOpener === true,
        bootSecrets,
        claudeSettings,
        mcpServersManifest,
        extraFiles: syncDiff?.changed ?? [],
        removedFiles: syncDiff?.removed ?? [],
        syncCacheFiles,
        resetSyncCache,
      });
      if (envFile) {
        placeEnvAfterSync = async () => {
          await this.boat.upload(sandboxId, envFile.from, envFile.to);
        };
      }
    }
    const uploadMs = Date.now() - uploadStartedAt;

    // Klav (started by the caller alongside the upload) must be in place before anything runs with its env.
    // With a Git profile it must additionally be in place before `git fetch`/`git clone` in repo sync.
    let klavWaitMs = 0;
    let beforeBootSettled = false;
    const waitForBeforeBoot = async () => {
      if (!opts.beforeBoot || beforeBootSettled) return;
      const waitStartedAt = Date.now();
      await opts.beforeBoot;
      beforeBootSettled = true;
      klavWaitMs += Date.now() - waitStartedAt;
    };
    if (klavRouting?.gitProfile) await waitForBeforeBoot();

    // After `injectFiles` (which may carry git credentials), before the `.env` and `bootCmd` that use the tree
    const repoSyncStartedAt = Date.now();
    const repoSync = runsRepoSync ? await this.syncRepoToRemote(sandboxId, projectName, project!) : undefined;
    const repoSyncMs = Date.now() - repoSyncStartedAt;

    // Self-heal if a project snapshot somehow missed `project.workdir` (prevents T3 project.create HTTP 500), or
    // kept the folder without its `.git` (a snapshot that lost the bake's early writes, its Bun cache truncated too)
    const lostCheckout = repoSync?.status === "skipped" && repoSync.reason === "not-a-repository" && !!project?.repo;
    if (repoSync?.status === "skipped" && (repoSync.reason === "no-workdir" || lostCheckout) && project) {
      if (project.repo) {
        console.warn(
          `[sync] ${projectName} on ${sandboxId}: ${project.workdir} ${lostCheckout ? "is not a git repository" : "missing"} in snapshot; cloning ${project.repo} as fallback`,
        );
        await this.boat.execOk(
          sandboxId,
          `rm -rf ${shellQuote(project.workdir)} ~/.bun/install/cache && mkdir -p "$(dirname ${shellQuote(project.workdir)})" && git clone ${shellQuote(project.repo)} ${shellQuote(project.workdir)}`,
          180,
        );
      } else {
        await this.boat.execOk(sandboxId, `mkdir -p ${shellQuote(project.workdir)}`, 15);
      }
    }

    if (placeEnvAfterSync) await placeEnvAfterSync();

    await waitForBeforeBoot();

    if (project?.bootCmd && !(repoSync?.status === "synced" && isRedundantAutoGitFetchBootCmd(project.bootCmd, project.workdir))) {
      await this.boat.execOk(sandboxId, project.bootCmd, 180);
    }

    const resolvedT3Version = await this.provisionT3Version();
    const supportsSnapshots = hasCapability(this.boat, "snapshots") && typeof this.boat.listSnapshots === "function";
    const canDownload = typeof this.boat.download === "function";
    const envVars = [
      `T3_VERSION=${shellQuote(resolvedT3Version)}`,
      `T3_CHANNEL=${shellQuote(this.config.t3.channel)}`,
      `SLOT_ENV_ID=${shellQuote(environmentId)}`,
      `SLOT_LABEL=${shellQuote(label)}`,
      `MINT_UPSTREAM_TOKEN=${mintToken ? "1" : "0"}`,
      `UPSTREAM_TOKEN_STDOUT_FALLBACK=${!canDownload && mintToken ? "1" : "0"}`,
    ];
    if (supportsSnapshots && resolvedT3Version === "latest" && !this.config.t3.autoUpdateOnWake) {
      envVars.push(`T3_SKIP_LATEST_UPDATE=1`);
    }
    const pins = this.state.getHub()?.agentPins;
    if (this.config.provider?.type === "daytona" && pins) await this.boat.execOk(sandboxId, agentInstallScript(pins), 180);
    const bootAcpAgents = opts.installProviderRuntimes ? (this.config.t3.prepareAcpAgents ?? []) : [];
    const bootProviders = opts.installProviderRuntimes ? (this.config.t3.installProviders ?? []) : [];
    if (bootAcpAgents.length > 0) envVars.push(`T3_PREPARE_ACP_AGENTS=${shellQuote(bootAcpAgents.join(","))}`);
    if (bootProviders.length > 0) envVars.push(`T3_INSTALL_PROVIDERS=${shellQuote(bootProviders.join(","))}`);
    if (project && project.registerProject !== false) {
      envVars.push(`PROJECT_WORKDIR=${shellQuote(project.workdir)}`);
      envVars.push(`PROJECT_TITLE=${shellQuote(projectName)}`);
    }
    const bashEnv = resolveProjectBashEnv(project);
    if (bashEnv) {
      envVars.push(`T3_BASH_ENV=${shellQuote(bashEnv)}`);
    }
    const previewAllowedHosts = defaultPreviewAllowedHosts(this.config);
    if (previewAllowedHosts) {
      envVars.push(`T3_PREVIEW_ALLOWED_HOSTS=${shellQuote(previewAllowedHosts)}`);
    }

    // Runtime installs at boot can take minutes (Antigravity validation alone up to 90s)
    const provisionTimeout = bootAcpAgents.length > 0 || bootProviders.length > 0 ? 900 : 300;
    // The git identity goes in first, in the same exec, so T3 and its agents start with it
    const setGitIdentity = gitIdentityScript(resolveGitIdentity(this.config, project));
    const out = await this.boat.execOk(
      sandboxId,
      `${setGitIdentity ? `${setGitIdentity} && ` : ""}${envVars.join(" ")} bash ~/.t3-sentinel/provision-base.sh`,
      provisionTimeout,
    );
    const parsed = lastJsonLine<{
      descriptor?: Record<string, unknown>;
      authSession?: Record<string, unknown>;
      upstreamToken?: string;
      upstreamTokenFile?: string;
      t3Version?: string;
    }>(out);
    if (canDownload && parsed.upstreamToken) {
      // Boat/InstaBox keep exec output in command history; treat stdout token delivery there as a
      // provisioning bug rather than accepting and persisting the leaked value.
      throw new Error(`provision-base.sh exposed upstreamToken on stdout for file-transfer provider ${this.boat.name}`);
    }
    if (parsed.upstreamTokenFile) {
      parsed.upstreamToken = await this.downloadUpstreamToken(sandboxId, parsed.upstreamTokenFile);
      delete parsed.upstreamTokenFile;
    }

    const templates = this.state.getTemplates();
    const parsedServerVersion = typeof parsed.descriptor?.serverVersion === "string" ? parsed.descriptor.serverVersion : null;
    const templateServerVersion = typeof templates.descriptor?.serverVersion === "string" ? templates.descriptor.serverVersion : null;
    // `latest` accepts a newer boot, never an older one; a pinned config accepts only its exact target.
    const refreshTemplates =
      parsedServerVersion !== null &&
      (this.config.t3.version === "latest"
        ? !templateServerVersion || compareT3Versions(parsedServerVersion, templateServerVersion) >= 0
        : sameT3Version(parsedServerVersion, this.config.t3.version));
    const descriptor = !templates.descriptor || refreshTemplates ? (parsed.descriptor ?? null) : null;
    const authSession = !templates.authSession || refreshTemplates ? (parsed.authSession ?? null) : null;
    if (descriptor || authSession) {
      this.state.setTemplates(descriptor, authSession);
    }
    if (injected.size > 0) {
      console.log(`[sessions] copied stored ${[...injected].join(", ")} session(s) into ${sandboxId}`);
    }
    return {
      ...parsed,
      injectedProviderSessions: [...injected],
      uploadMs,
      klavWaitMs,
      ...(syncScan ? { syncManifest: syncScan.manifest } : {}),
      ...(repoSync ? { repoSync, repoSyncMs } : {}),
    };
  }

  /**
   * Lightweight `boat.syncDirs` refresh for an already provisioned sandbox. The delta is calculated
   * against that sandbox's own manifest when present (falling back to the base bake manifest for
   * pre-existing state), uploads only changed files plus deletions, and records the resulting manifest
   * on the sandbox's slot/Hub record. Returns null when no syncDirs are configured.
   */
  async syncAgentFilesToSandbox(sandboxId: string, baseline?: SyncedFilesManifest): Promise<AgentFilesSyncResult | null> {
    const syncDirs = this.config.boat.syncDirs ?? [];
    if (syncDirs.length === 0) return null;

    const slot = this.state.listSlots().find((s) => s.sandboxId === sandboxId);
    const sandboxManifest = slot?.syncManifest ?? this.state.getHubSandbox(sandboxId)?.syncManifest;
    const scan = scanSyncDirs(syncDirs);
    const baselineManifest = baseline ?? sandboxManifest ?? this.state.getBake("base")?.syncManifest;
    const baselineDiff = diffSyncDirs(scan, baselineManifest);
    const cacheState = baselineManifest?.rootHash ? await this.validateAndMaterializeSyncCache(sandboxId, baselineManifest.rootHash) : "missing";
    let diff = baselineDiff;
    let resetSyncCache = false;
    if (cacheState !== "ok" && (scan.entries.size > 0 || baselineDiff.removed.length > 0)) {
      diff = LifecycleManager.fullSyncDiff(scan, baselineDiff.removed);
      resetSyncCache = true;
    }
    if (!diff.unchanged) {
      await this.uploadSyncDelta(sandboxId, scan, diff.changed, diff.removed, resetSyncCache);
    }

    if (slot) {
      this.state.updateSlot(slot.name, (s) => {
        if (s.sandboxId === sandboxId) s.syncManifest = scan.manifest;
      });
    } else {
      this.state.updateHubSandbox(sandboxId, (s) => {
        s.syncManifest = scan.manifest;
      });
    }

    return {
      manifest: scan.manifest,
      unchanged: diff.unchanged,
      changed: diff.changed.length,
      removed: diff.removed.length,
      totalFiles: diff.totalFiles,
    };
  }

  /** Uploads a syncDirs delta as one small tar bundle and keeps the snapshot-safe cache in the same state. */
  private async uploadSyncDelta(
    sandboxId: string,
    scan: LocalSyncSnapshot,
    changed: BundleFile[],
    removed: string[],
    resetSyncCache = false,
  ): Promise<void> {
    const cacheFiles = buildSyncCacheFiles(scan, LifecycleManager.changedSyncEntries(scan, changed));
    const bundle = buildProvisionBundle([...changed, ...cacheFiles]);
    const localDir = mkdtempSync(join(tmpdir(), "t3-sentinel-sync-"));
    try {
      chmodSync(localDir, 0o700);
      const localArchive = join(localDir, "sync.tar");
      writeFileSync(localArchive, bundle.archive, { mode: 0o600 });
      try {
        try {
          await this.boat.upload(sandboxId, localArchive, bundle.remoteArchive);
        } catch {
          await this.boat.execOk(sandboxId, "mkdir -p ~/.t3-sentinel && chmod 700 ~/.t3-sentinel", 30);
          await this.boat.upload(sandboxId, localArchive, bundle.remoteArchive);
        }
      } catch (err) {
        await this.boat.exec(sandboxId, `rm -f ${bundle.remoteArchive}`, 30).catch(() => {});
        throw err;
      }
    } finally {
      rmSync(localDir, { recursive: true, force: true });
    }

    const removeScripts = [buildRemoveSyncedFilesScript(removed), buildRemoveSyncCacheFilesScript(removed)].filter(Boolean);
    const scriptToRun = [
      ...(resetSyncCache ? [`rm -rf ${SYNC_CACHE_DIR} || exit 1`] : []),
      bundle.placeScript,
      ...removeScripts,
    ].join("\n");
    await this.boat.execOk(sandboxId, scriptToRun, 60);
  }

  /**
   * Sends every provisioning file in one tar archive: one `upload` (a file transfer, so no secret ever
   * travels in an exec body or output), then one exec that extracts it and places each file. The exec
   * script holds paths and modes only. Local staging is a fresh 0700 dir with the 0600 archive, removed
   * afterwards; the remote archive and extraction dir live under the 0700 `~/.t3-sentinel` and are
   * removed by the place script.
   */
  private async uploadProvisionBundle(
    sandboxId: string,
    input: {
      installDevinAuthOpener: boolean;
      staged: StagedCredential[];
      bootSecrets: string;
      claudeSettings: string | null;
      mcpServersManifest: string | null;
      extraFiles: BundleFile[];
      removedFiles: string[];
      syncCacheFiles: BundleFile[];
      resetSyncCache: boolean;
      envFile: { from: string; to: string } | null;
      /** Hold the `.env` in VM staging until `placeDeferredScript` (it must land after the repo sync). */
      deferEnv: boolean;
    },
  ): Promise<{ injected: Set<string>; deferred: ProvisionBundle["deferred"] }> {
    const encode = (s: string) => new TextEncoder().encode(s);
    const files: BundleFile[] = [
      { source: PROVISION_SCRIPT, dest: "~/.t3-sentinel/provision-base.sh" },
      { source: WATCHDOG_SCRIPT, dest: "~/.t3-sentinel/watchdog.mjs" },
      ...(input.installDevinAuthOpener
        ? [{ source: DEVIN_AUTH_OPENER_SCRIPT, dest: "~/.t3-sentinel/devin-auth-xdg-open.mjs", mode: "700", forceMode: "700" } satisfies BundleFile]
        : []),
      ...input.extraFiles,
      ...input.syncCacheFiles,
    ];

    // Read stored sign-ins up front: one unreadable file drops them all (no partial session), boot signed out
    const credFiles: BundleFile[] = [];
    try {
      for (const cred of input.staged) {
        credFiles.push({ source: readFileSync(cred.localPath), dest: cred.remotePath, mode: "600", group: SESSIONS_GROUP });
      }
    } catch {
      console.warn(`[sessions] could not read a stored session for ${sandboxId}; continuing signed out`);
      credFiles.length = 0;
    }
    files.push(...credFiles);

    files.push({ source: encode(input.bootSecrets), dest: "~/.t3-sentinel/boot-secrets.json", mode: "600" });
    if (input.claudeSettings !== null) {
      files.push({ source: encode(input.claudeSettings), dest: "~/.claude/settings.json", mode: "600", forceMode: "600" });
    }
    if (input.mcpServersManifest !== null) {
      files.push({ source: encode(input.mcpServersManifest), dest: "~/.t3-sentinel/mcp-servers.json", mode: "600", forceMode: "600" });
    }
    if (this.config.t3.settingsFile && existsSync(this.config.t3.settingsFile)) {
      files.push({ source: this.config.t3.settingsFile, dest: "~/.t3-sentinel/t3-settings.json" });
    }
    for (const file of this.config.boat.injectFiles) {
      if (!existsSync(file.from)) continue;
      const mode = file.mode ?? "600";
      files.push({ source: file.from, dest: file.to, mode, forceMode: mode });
    }
    const deferredFiles: BundleFile[] = [];
    if (input.envFile) {
      (input.deferEnv ? deferredFiles : files).push({ source: input.envFile.from, dest: input.envFile.to });
    }

    const bundle = buildProvisionBundle(files, {
      deferred: deferredFiles,
      groups: credFiles.length > 0 ? { [SESSIONS_GROUP]: { cleanupDir: STAGED_SESSIONS_DIR } } : {},
    });

    const localDir = mkdtempSync(join(tmpdir(), "t3-sentinel-bundle-"));
    try {
      chmodSync(localDir, 0o700);
      const localArchive = join(localDir, "bundle.tar");
      writeFileSync(localArchive, bundle.archive, { mode: 0o600 });
      // Snapshot VMs already have ~/.t3-sentinel (0700): upload directly to save a round-trip exec,
      // and only fall back to mkdir + retry on a fresh image that lacks the directory.
      try {
        try {
          await this.boat.upload(sandboxId, localArchive, bundle.remoteArchive);
        } catch {
          await this.boat.execOk(sandboxId, "mkdir -p ~/.t3-sentinel && chmod 700 ~/.t3-sentinel", 30);
          await this.boat.upload(sandboxId, localArchive, bundle.remoteArchive);
        }
      } catch (err) {
        // A partial archive must not stay behind (a failed wake keeps its VM)
        await this.boat.exec(sandboxId, `rm -f ${bundle.remoteArchive}`, 30).catch(() => {});
        throw err;
      }
    } finally {
      rmSync(localDir, { recursive: true, force: true });
    }

    const removeScripts = [buildRemoveSyncedFilesScript(input.removedFiles), buildRemoveSyncCacheFilesScript(input.removedFiles)].filter(Boolean);
    const scriptToRun = [
      ...(input.resetSyncCache ? [`rm -rf ${SYNC_CACHE_DIR} || exit 1`] : []),
      bundle.placeScript,
      ...removeScripts,
    ].join("\n");
    const out = await this.boat.execOk(sandboxId, scriptToRun, 120);
    const injected = new Set(credFiles.length > 0 ? input.staged.map((c) => c.instanceId) : []);
    if (parseFailedGroups(out).includes(SESSIONS_GROUP)) {
      // Never block a launch on a missing sign-in: the place script dropped every staged file
      console.warn(`[sessions] could not place stored sessions into ${sandboxId}; continuing signed out`);
      injected.clear();
    }
    return { injected, deferred: bundle.deferred };
  }

  /** Providers without a file transfer (their `upload` goes through exec): one upload per file, as before. */
  private async uploadProvisionFilesOneByOne(
    sandboxId: string,
    input: {
      installDevinAuthOpener: boolean;
      bootSecrets: string;
      claudeSettings: string | null;
      mcpServersManifest: string | null;
      extraFiles: BundleFile[];
      removedFiles: string[];
      syncCacheFiles: BundleFile[];
      resetSyncCache: boolean;
    },
  ): Promise<Set<string>> {
    await this.boat.execOk(sandboxId, "mkdir -p ~/.t3-sentinel && chmod 700 ~/.t3-sentinel", 30);
    if (input.resetSyncCache) {
      await this.boat.execOk(sandboxId, `rm -rf ${SYNC_CACHE_DIR}`, 30);
    }
    await this.boat.upload(sandboxId, PROVISION_SCRIPT, "~/.t3-sentinel/provision-base.sh");
    await this.boat.upload(sandboxId, WATCHDOG_SCRIPT, "~/.t3-sentinel/watchdog.mjs");
    if (input.installDevinAuthOpener) {
      await this.boat.upload(sandboxId, DEVIN_AUTH_OPENER_SCRIPT, "~/.t3-sentinel/devin-auth-xdg-open.mjs");
      await this.boat.execOk(sandboxId, "chmod 700 ~/.t3-sentinel/devin-auth-xdg-open.mjs", 30);
    }

    const tmpDir = mkdtempSync(join(tmpdir(), "t3-sentinel-boot-"));
    try {
      const syncFiles = [...input.extraFiles, ...input.syncCacheFiles];
      for (let i = 0; i < syncFiles.length; i++) {
        const file = syncFiles[i]!;
        let localPath: string;
        if (typeof file.source === "string") {
          if (!existsSync(file.source)) continue;
          localPath = file.source;
        } else {
          localPath = join(tmpDir, `sync-${i}`);
          writeFileSync(localPath, file.source, { mode: 0o600 });
        }
        const remoteDir = file.dest.includes("/") ? file.dest.slice(0, file.dest.lastIndexOf("/")) : ".";
        await this.boat.execOk(sandboxId, `mkdir -p ${remoteDir}`, 30);
        await this.boat.upload(sandboxId, localPath, file.dest);
        const mode = file.forceMode ?? file.mode;
        if (mode) await this.boat.execOk(sandboxId, `chmod ${mode} ${file.dest}`, 30);
      }

      const bootSecretsPath = join(tmpDir, "boot-secrets.json");
      writeFileSync(bootSecretsPath, input.bootSecrets, { mode: 0o600 });
      await this.boat.upload(sandboxId, bootSecretsPath, "~/.t3-sentinel/boot-secrets.json");

      if (input.claudeSettings !== null) {
        const claudeSettingsPath = join(tmpDir, "claude-settings.json");
        writeFileSync(claudeSettingsPath, input.claudeSettings, { mode: 0o600 });
        await this.boat.execOk(sandboxId, "mkdir -p ~/.claude", 30);
        await this.boat.upload(sandboxId, claudeSettingsPath, "~/.claude/settings.json");
        await this.boat.execOk(sandboxId, "chmod 600 ~/.claude/settings.json", 30);
      }

      if (input.mcpServersManifest !== null) {
        const mcpPath = join(tmpDir, "mcp-servers.json");
        writeFileSync(mcpPath, input.mcpServersManifest, { mode: 0o600 });
        await this.boat.upload(sandboxId, mcpPath, "~/.t3-sentinel/mcp-servers.json");
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    if (this.config.t3.settingsFile && existsSync(this.config.t3.settingsFile)) {
      await this.boat.upload(sandboxId, this.config.t3.settingsFile, "~/.t3-sentinel/t3-settings.json");
    }

    for (const file of this.config.boat.injectFiles) {
      if (!existsSync(file.from)) continue;
      const remoteDir = file.to.includes("/") ? file.to.slice(0, file.to.lastIndexOf("/")) : ".";
      await this.boat.execOk(sandboxId, `mkdir -p ${remoteDir}`, 30);
      await this.boat.upload(sandboxId, file.from, file.to);
      await this.boat.execOk(sandboxId, `chmod ${file.mode ?? "600"} ${file.to}`, 30);
    }
    if (input.removedFiles.length > 0) {
      await this.boat.execOk(
        sandboxId,
        [buildRemoveSyncedFilesScript(input.removedFiles), buildRemoveSyncCacheFilesScript(input.removedFiles)].filter(Boolean).join("\n"),
        30,
      );
    }
    // Stored sign-ins are never staged here: these providers have no `download`
    return new Set<string>();
  }

  /** Bounded and non-fatal: a failure or timeout boots the chat on the snapshot's code, with one log line. */
  private async syncRepoToRemote(sandboxId: string, projectName: string, project: ProjectConfig): Promise<RepoSyncResult> {
    const ms = Math.max(1, this.repoSyncTimeoutMs);
    // The script stops changing the tree 5s before the Hub stops waiting
    const script = buildRepoSyncScript(
      project.workdir,
      Math.max(1, Math.floor(ms / 1000) - 5),
      this.config.boat.injectFiles.map((f) => f.to),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<RepoSyncResult>((resolve) => {
      timer = setTimeout(() => resolve({ status: "failed", reason: "timeout" }), ms);
    });
    const run = this.boat
      .exec(sandboxId, script, Math.ceil(ms / 1000))
      .then((r): RepoSyncResult => (r.exitCode === 0 ? parseRepoSyncOutput(r.stdout) : { status: "failed", reason: "exec-failed" }))
      // Never log the provider's message: it can echo the script or git's output
      .catch((): RepoSyncResult => ({ status: "failed", reason: "exec-failed" }));
    const result = await Promise.race([run, timedOut]);
    clearTimeout(timer);
    const line = describeRepoSync(projectName, sandboxId, result);
    if (result.status === "failed") console.warn(line);
    else console.log(line);
    return result;
  }

  /**
   * Copies the one-time upstream-token file out of a VM without ever putting the token in exec
   * stdout, then removes the remote copy. Errors are deliberately constant: provider errors can echo
   * command output, and this file's contents are a 10-year bearer token.
   */
  private async downloadUpstreamToken(sandboxId: string, remotePath: string): Promise<string> {
    if (!this.boat.download) throw new Error(`Provider ${this.boat.name} cannot copy the upstream token file out of ${sandboxId}`);
    const expectedTokenFile = /^\/(?:dev\/shm|tmp)\/\.t3s-upstream-token(?:\.json|\.[A-Za-z0-9]+\.json)$/;
    if (!expectedTokenFile.test(remotePath)) {
      throw new Error(`provision-base.sh reported an unexpected upstream token path for ${sandboxId}`);
    }
    const localDir = mkdtempSync(join(tmpdir(), "t3-sentinel-upstream-token-"));
    const cleanupRemote = `{ shred -u ${shellQuote(remotePath)} 2>/dev/null || rm -f ${shellQuote(remotePath)} 2>/dev/null || true; }`;
    try {
      chmodSync(localDir, 0o700);
      const localPath = join(localDir, "upstream-token.json");
      await this.boat.download(sandboxId, remotePath, localPath, 30);
      let token: unknown;
      try {
        token = (JSON.parse(readFileSync(localPath, "utf8")) as { upstreamToken?: unknown }).upstreamToken;
      } catch {
        token = null;
      }
      if (typeof token !== "string" || token.length === 0 || token.length > 4096) {
        throw new Error("invalid token file");
      }
      return token;
    } catch {
      throw new Error(`provision-base.sh upstream token could not be copied out of ${sandboxId}`);
    } finally {
      await this.boat.exec(sandboxId, cleanupRemote, 30).catch(() => {});
      rmSync(localDir, { recursive: true, force: true });
    }
  }

  private async provisionRunningVm(
    slotName: string,
    sandboxId: string,
    project: ProjectConfig | undefined,
    watchdogSecret: string,
    llmToken: string | null,
    mintToken: boolean,
    injectProviderSessions = false,
    installProviderRuntimes = false,
    beforeBoot?: Promise<unknown>,
    mcpToken: string | null = null,
    skipSyncDirs = false,
  ): Promise<void> {
    const slot = this.state.getSlot(slotName)!;
    const parsed = await this.provisionStandaloneVm({
      sandboxId,
      watchdogSlotKey: slotName,
      environmentId: slot.environmentId,
      label: slot.label,
      projectName: slot.project ?? project?.snapshot ?? slotName,
      project,
      watchdogSecret,
      llmToken,
      mcpToken,
      mintToken,
      injectProviderSessions,
      installProviderRuntimes,
      ...(beforeBoot ? { beforeBoot } : {}),
      autoKillRunaway: resolveAutoKillRunawayConfig(this.config, project) ?? false,
      ...(skipSyncDirs ? { skipSyncDirs } : {}),
    });

    this.state.updateSlot(slotName, (s) => {
      if (parsed.upstreamToken) s.upstreamToken = parsed.upstreamToken;
      if (parsed.descriptor) {
        s.descriptor = {
          ...parsed.descriptor,
          environmentId: s.environmentId,
          label: s.label,
        };
      }
      if (parsed.authSession && Object.keys(parsed.authSession).length > 0) {
        s.authSession = parsed.authSession;
      }
      if (parsed.syncManifest) s.syncManifest = parsed.syncManifest;
    });
  }

  private async waitUntilStopped(sandboxId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const info = await abortable(this.boat.info(sandboxId), signal);
      if (info.state === "stopped" || info.state === "archived") return;
      await abortable(Bun.sleep(2_000), signal);
    }
    throw new Error(`Timed out waiting for sandbox ${sandboxId} to finish stopping before snapshot`);
  }

  private async sendNotify(title: string, message: string): Promise<void> {
    if (!this.config.notifyUrl) return;
    try {
      await fetch(this.config.notifyUrl, {
        method: "POST",
        headers: { Title: title },
        body: message,
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      // non-fatal
    }
  }
}

/** A bake's `signal` fired: the bake stopped before saving its snapshot and deleted its temp VM. */
export class BakeCancelledError extends Error {
  constructor() {
    super("Bake cancelled");
    this.name = "BakeCancelledError";
  }
}

function throwIfBakeCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new BakeCancelledError();
}

/**
 * Settles with `promise`, or rejects with `BakeCancelledError` as soon as `signal` fires. The abandoned
 * promise keeps running (providers that honor the signal stop it) and its rejection is swallowed.
 */
async function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  promise.catch(() => {});
  throwIfBakeCancelled(signal);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new BakeCancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function defaultPreviewAllowedHosts(config: SentinelConfig): string | null {
  if (config.hub?.preview?.mode !== "desktop-proxy") return null;
  const provider = config.provider;
  if (!provider || provider.type === "boat" || provider.type === "boat-api") return ".on.boat.dev";
  if (provider.type === "celesto") return ".celesto.ai";
  if (provider.type === "instabox") return ".instabox.tech";
  if (provider.type === "daytona") return ".daytonaproxy01.net";
  if (provider.type === "sandbox-sdk") {
    const known: Record<string, string> = {
      e2b: ".e2b.app",
      daytona: ".daytona.works",
      modal: ".modal.run",
      railway: ".up.railway.app",
      vercel: ".vercel.run",
      freestyle: ".freestyle.sh",
    };
    return known[provider.adapter.toLowerCase()] ?? `.${config.domain}`;
  }
  return null;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Shell prefix that sets the VM user's global git identity (`git` config), or `null` when none is
 * configured. One self-contained group that always succeeds (a VM without `git` boots without an
 * identity), so chaining it with `&&` never changes how the commands around it fail.
 */
export function gitIdentityScript(identity: GitIdentityConfig | null): string | null {
  if (!identity) return null;
  const cmds: string[] = [];
  if (identity.userName) cmds.push(`git config --global user.name ${shellQuote(identity.userName)}`);
  if (identity.userEmail) cmds.push(`git config --global user.email ${shellQuote(identity.userEmail)}`);
  if (cmds.length === 0) return null;
  return `{ { ${cmds.join(" && ")}; } || echo "[provision] could not set the git identity" >&2; }`;
}

/**
 * Matches the auto-generated `bootCmd` from `buildAutoProjectConfig` (a single `git fetch origin --prune`),
 * which is completely redundant right after `syncRepoToRemote` has already fetched and reset `origin`.
 */
export function isRedundantAutoGitFetchBootCmd(bootCmd: string, workdir: string): boolean {
  const qDir = shellQuote(workdir);
  return bootCmd.trim() === `if [ -d ${qDir}/.git ]; then cd ${qDir} && git fetch origin --prune || true; fi`;
}

/**
 * Waits until Boat's `ascii-lazyfs` has restored the VM's home: `/var/lib/ascii-lazy/hydration-done` exists
 * and `$HOME` itself is no longer a FUSE mount (an open SQLite file may stay on the old mount below it).
 * Without the marker dir (another provider or Boat version) it returns at once. Prints one line:
 * `no-markers`, `restored <secs>` or `timeout <secs>`; always exits 0.
 */
function snapshotRestoreWaitScript(timeoutSecs: number): string {
  return `d=/var/lib/ascii-lazy
[ -d "$d" ] || { echo no-markers; exit 0; }
SECONDS=0
while [ "$SECONDS" -lt ${Math.max(1, Math.floor(timeoutSecs))} ]; do
  if [ -e "$d/hydration-done" ] && ! awk -v h="$HOME" '$2 == h && $3 ~ /^fuse/ { f = 1 } END { exit !f }' /proc/mounts; then
    echo "restored $SECONDS"; exit 0
  fi
  sleep 1
done
echo "timeout $SECONDS"`;
}

function lastJsonLine<T>(stdout: string): T {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trimStart();
    if (trimmed.startsWith("{")) return JSON.parse(trimmed) as T;
  }
  return {} as T;
}
