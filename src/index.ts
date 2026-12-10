import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentConfigSync } from "./agent-config-sync.ts";
import {
  CELESTO_MISSING_KEY_MESSAGE,
  INSTABOX_MISSING_KEY_MESSAGE,
  DAYTONA_MISSING_KEY_MESSAGE,
  asSandboxProvider,
  createSandboxProvider,
  type LegacyBoatClient,
  type SandboxProvider,
} from "./providers/index.ts";
import { createBoatOAuthManagerFromConfig, type BoatOAuthManager } from "./boat-oauth.ts";
import { effectiveSecretsMode, loadConfig, resolveEnvironmentConfigs, type SentinelConfig } from "./config.ts";
import { ControlPlane } from "./control.ts";
import { DashboardAuth } from "./dashboard-auth.ts";
import type { EnvironmentRuntime } from "./environment.ts";
import { HubServer, type HubMediaWsData, type HubSocketData, type HubTunnelWsData, type HubWsData } from "./hub.ts";
import type { PortGatewayWsData } from "./hub-port-gateway.ts";
import { JobManager } from "./jobs.ts";
import { KlavCliProvider, type KlavClient } from "./klav.ts";
import { LifecycleManager } from "./lifecycle.ts";
import { LlmProxy, type SandboxTokenState } from "./llm-proxy.ts";
import { createProviderSessionSharedState } from "./provider-sessions.ts";
import { runStdioMcp } from "./mcp.ts";
import { normalizeGitRemoteUrl } from "./repository-identity.ts";
import { UpstreamMcpProxy } from "./mcp-proxy.ts";
import { SlotProxy, type WsData } from "./proxy.ts";
import { AuthRateLimiter, applySecurityHeaders } from "./security.ts";
import { SelfUpdater, type CmdRunner } from "./self-update.ts";
import type { WebSocketUpgradeServer } from "./ws-upgrade.ts";
import { isVcsRefsResult, type SharedProjectTemplateLookup } from "./vcs-refs.ts";
import { StateStore } from "./state.ts";

export type ServerWsData = WsData | HubSocketData | PortGatewayWsData;

export type { EnvironmentRuntime } from "./environment.ts";

export interface SentinelServerHandle {
  server: Bun.Server<ServerWsData>;
  state: StateStore;
  lifecycle: LifecycleManager;
  proxy: SlotProxy;
  hub?: HubServer;
  environments: Map<string, EnvironmentRuntime>;
  defaultEnvironmentId: string;
  control: ControlPlane;
  jobs: JobManager;
  boatOAuth?: BoatOAuthManager;
  boatOAuthByEnv?: Map<string, BoatOAuthManager>;
  dashboardAuth?: DashboardAuth;
  selfUpdater?: SelfUpdater;
  agentConfigSync?: AgentConfigSync;
  stop: () => void;
}

export function hubT3VersionWarning(config: SentinelConfig): string | null {
  const offenders = resolveEnvironmentConfigs(config).filter((env) => env.config.hub && env.config.t3.version === "latest");
  if (offenders.length === 0) return null;
  const envNote = config.environments ? ` in environment(s) ${offenders.map((env) => env.id).join(", ")}` : "";
  return (
    `[sentinel] warning: t3.version is "latest"${envNote}. Pin an exact T3 version in sentinel.yaml ` +
    'matching your Desktop/Mobile clients; "latest" can change under existing Hub chats and makes bakes harder to reproduce.'
  );
}

export function klavAgentModeDeprecationWarning(config: SentinelConfig): string | null {
  if (config.klav?.mode !== "agent") return null;
  return (
    '[klav] warning: klav.mode "agent" is deprecated because it stores the Klav master password in sentinel.yaml. ' +
    'Migrate to klav.mode "proxy" with secretsMode "klav" so klav-proxy / Klav Sentinel owns secrets without a master password on sentinel.'
  );
}

export function secretsModeStartupLog(config: SentinelConfig): string {
  const mode = effectiveSecretsMode(config);
  const detail = mode === "klav" ? "LLM/MCP/project env secrets delegated to Klav" : "standalone secret ownership";
  const sessions = config.t3.persistProviderSessions ?? [];
  const sessionNote = sessions.length > 0 ? `; local CLI session persistence active for ${sessions.join(", ")}` : "";
  return `[sentinel] secrets mode: ${mode} (${detail}${sessionNote})`;
}

export function createSentinelServer(
  config: SentinelConfig,
  providerOrLegacy?: SandboxProvider | LegacyBoatClient,
  opts: {
    startBackgroundLoops?: boolean;
    klav?: KlavClient;
    boatOAuth?: BoatOAuthManager;
    dashboardAuth?: DashboardAuth;
    selfUpdater?: SelfUpdater;
    selfUpdateRunCmd?: CmdRunner;
    selfUpdateRepoDir?: string;
    agentConfigSync?: AgentConfigSync;
    providers?: Record<string, SandboxProvider | LegacyBoatClient>;
  } = {},
): SentinelServerHandle {
  const resolved = resolveEnvironmentConfigs(config);
  const boatApiEnvs = resolved.filter((env) => env.config.provider?.type === "boat-api");
  const primaryBoatApiEnv = boatApiEnvs.find((env) => env.isDefault) ?? boatApiEnvs[0];
  const boatOAuthByEnv = new Map<string, BoatOAuthManager>();
  if (opts.boatOAuth && primaryBoatApiEnv) {
    boatOAuthByEnv.set(primaryBoatApiEnv.id, opts.boatOAuth);
  } else if (!opts.boatOAuth) {
    for (const env of boatApiEnvs) {
      const manager = createBoatOAuthManagerFromConfig(env.config);
      if (manager) boatOAuthByEnv.set(env.id, manager);
    }
  }
  const boatOAuth = primaryBoatApiEnv ? boatOAuthByEnv.get(primaryBoatApiEnv.id) : undefined;
  // Dashboard auth storage stays at the root stateDir; only the boat-api provider descriptor is
  // borrowed from the preferred resolved environment so multi-environment layouts enable Boat OAuth.
  const dashboardAuthConfig = primaryBoatApiEnv ? { ...config, provider: primaryBoatApiEnv.config.provider } : config;
  const dashboardAuth =
    opts.dashboardAuth ??
    (config.security?.dashboardAuth?.enabled !== false ? new DashboardAuth(dashboardAuthConfig, { boatOAuth }) : undefined);
  if (boatOAuth && dashboardAuth) boatOAuth.setDisconnectHook(() => dashboardAuth.clearBoatAccountTokens());
  const klav = opts.klav ?? (config.klav ? new KlavCliProvider(config.klav) : undefined);
  const rateLimiter = config.security?.disableRateLimit ? undefined : new AuthRateLimiter();
  const multiEnvironment = resolved.length > 1;

  const environments = new Map<string, EnvironmentRuntime>();
  const sharedState = createProviderSessionSharedState();
  const normalizedRepoKey = (repo: string): string | null => {
    try {
      const normalized = normalizeGitRemoteUrl(repo).trim();
      return normalized || null;
    } catch {
      return null;
    }
  };
  const findSharedProjectTemplate = (repo: string, selfId: string): ReturnType<SharedProjectTemplateLookup> => {
    const wanted = normalizedRepoKey(repo);
    if (!wanted) return undefined;
    let defaultBranchOnly: ReturnType<SharedProjectTemplateLookup>;
    for (const other of environments.values()) {
      if (other.id === selfId) continue;
      for (const [projectKey, project] of Object.entries(other.state.getAllProjects(other.config))) {
        if (!project.repo || normalizedRepoKey(project.repo) !== wanted) continue;
        const template = other.state.getHub()?.projectTemplates[projectKey];
        if (!template) continue;
        const vcsRefs = isVcsRefsResult(template.vcsRefs) ? (template.vcsRefs as Record<string, unknown>) : undefined;
        const defaultBranch = typeof template.defaultBranch === "string" && template.defaultBranch.trim() ? template.defaultBranch : undefined;
        if (vcsRefs) {
          return {
            ...(defaultBranch ? { defaultBranch } : {}),
            vcsRefs,
          };
        }
        if (defaultBranch && !defaultBranchOnly) defaultBranchOnly = { defaultBranch };
      }
    }
    return defaultBranchOnly;
  };
  const externalSandboxOwner = (selfId: string, sandbox: { id: string; name?: string }): boolean => {
    for (const other of environments.values()) {
      if (other.id === selfId) continue;
      if (other.state.getHubSandbox(sandbox.id)) return true;
      if (other.state.listSlots().some((slot) => slot.sandboxId === sandbox.id)) return true;
      if (other.state.listPendingDeletes().some((pending) => pending.sandboxId === sandbox.id)) return true;
      if (other.lifecycle.ownsInFlightSandbox(sandbox.id)) return true;
      if (sandbox.name && sandbox.name.startsWith(other.config.boat.sandboxPrefix)) return true;
    }
    return false;
  };
  for (const entry of resolved) {
    const override = opts.providers?.[entry.id] ?? (entry.isDefault ? providerOrLegacy : undefined);
    const envOAuth = boatOAuthByEnv.get(entry.id);
    const provider = override ? asSandboxProvider(override) : createSandboxProvider(entry.config, { boatOAuth: envOAuth });
    const state = new StateStore(entry.config.stateDir, entry.config, {
      projectSnapshotNamespace: entry.isDefault ? undefined : entry.id,
      rootBaseSnapshot: entry.isDefault ? undefined : config.boat.baseSnapshot,
    });
    const lifecycle = new LifecycleManager(entry.config, state, provider, klav, {
      isExternalSandboxOwner: (sandbox) => externalSandboxOwner(entry.id, sandbox),
      credentialsDir: join(config.stateDir, "credentials"),
      sharedState,
    });
    const proxy = new SlotProxy(entry.config, state, lifecycle, rateLimiter);
    const hub = entry.config.hub
      ? new HubServer(entry.config, state, provider, lifecycle, klav, rateLimiter, {
          previewSlugSalt: multiEnvironment ? entry.id : undefined,
          envId: multiEnvironment ? entry.id : undefined,
          findSharedProjectTemplate: (repo) => findSharedProjectTemplate(repo, entry.id),
        })
      : undefined;
    environments.set(entry.id, {
      id: entry.id,
      label: entry.label,
      host: entry.host,
      isDefault: entry.isDefault,
      config: entry.config,
      provider,
      state,
      lifecycle,
      proxy,
      hub,
    });
  }
  const defaultEnvironmentId = resolved.find((env) => env.isDefault)?.id ?? resolved[0].id;
  const defaultEnv = environments.get(defaultEnvironmentId)!;
  const jobs = new JobManager();
  let stopFn: () => void = () => {};
  const busyAcrossEnvironments = (): string | null => {
    for (const env of environments.values()) {
      const busy = env.lifecycle.hasActiveWork() ?? env.hub?.hasInFlightActivity() ?? null;
      if (busy) return `[${env.id}] ${busy}`;
    }
    return null;
  };
  const selfUpdater =
    opts.selfUpdater ??
    new SelfUpdater(config.selfUpdate, {
      ...(opts.selfUpdateRepoDir ? { repoDir: opts.selfUpdateRepoDir } : {}),
      ...(opts.selfUpdateRunCmd ? { runCmd: opts.selfUpdateRunCmd } : {}),
      isBusy: busyAcrossEnvironments,
      onRestart: () => {
        stopFn();
        process.exit(0);
      },
    });
  const allSyncDirs = Array.from(
    new Map(
      resolved.flatMap((env) => env.config.boat.syncDirs ?? []).map((dir) => [`${dir.from}\0${dir.to}`, dir]),
    ).values(),
  );
  const agentConfigSync =
    opts.agentConfigSync ??
    new AgentConfigSync(config.agentConfig, { syncDirs: allSyncDirs });
  const control = new ControlPlane({
    config,
    state: defaultEnv.state,
    lifecycle: defaultEnv.lifecycle,
    proxy: defaultEnv.proxy,
    jobs,
    hub: defaultEnv.hub,
    rateLimiter,
    boatOAuth,
    dashboardAuth,
    selfUpdater,
    agentConfigSync,
    environments,
    boatOAuthByEnv,
  });

  // Token-bearing proxy hostnames are shared by the process, while their ephemeral token lookup
  // spans every isolated environment (single-environment behavior is unchanged).
  const tokenState: SandboxTokenState = {
    listSlots: () => Array.from(environments.values()).flatMap((env) => env.state.listSlots()),
    listHubSandboxes: () => Array.from(environments.values()).flatMap((env) => env.state.listHubSandboxes()),
  };
  const llmProxies = new Map<string, LlmProxy>();
  if (config.llmProxy) {
    llmProxies.set(config.llmProxy.host.toLowerCase(), new LlmProxy(config.llmProxy, tokenState, rateLimiter));
  }
  for (const extraProxy of config.extraLlmProxies ?? []) {
    llmProxies.set(extraProxy.host.toLowerCase(), new LlmProxy(extraProxy, tokenState, rateLimiter));
  }
  const mcpProxy = config.mcpProxy ? new UpstreamMcpProxy(config.mcpProxy, tokenState, rateLimiter) : null;

  if (opts.startBackgroundLoops !== false) {
    for (const env of environments.values()) {
      env.lifecycle.startBackgroundLoops();
      env.hub?.startBackgroundLoops();
    }
    selfUpdater.start();
    agentConfigSync.start();
  }

  let server!: Bun.Server<ServerWsData>;
  const upgradeServerFor = <T extends object>(envId: string): WebSocketUpgradeServer<T> => ({
    upgrade: (req, options) =>
      server.upgrade(req, {
        ...(options.headers ? { headers: options.headers } : {}),
        data: { ...options.data, envId } as unknown as ServerWsData,
      }),
  });
  const wsHandlersByEnv = new Map(
    Array.from(environments.values()).map((env) => [
      env.id,
      {
        proxy: env.proxy.wsHandlers(),
        portGateway: env.hub?.portGateway?.wsHandlers(),
      },
    ]),
  );
  const environmentForWs = (data: ServerWsData): EnvironmentRuntime => {
    const envId = (data as { envId?: unknown }).envId;
    return typeof envId === "string" ? (environments.get(envId) ?? defaultEnv) : defaultEnv;
  };

  const hubByHost = new Map<string, EnvironmentRuntime>();
  for (const env of environments.values()) {
    if (env.config.hub?.host) hubByHost.set(env.config.hub.host.toLowerCase(), env);
  }

  server = Bun.serve<ServerWsData>({
    hostname: config.listenHost,
    port: config.listenPort,
    // Bun defaults idleTimeout to 10s, which resets long proxy/control requests. Max is 255s.
    idleTimeout: 255,
    fetch(req) {
      const host = (req.headers.get("host") ?? "").split(":")[0].toLowerCase();
      const matchedLlmProxy = llmProxies.get(host);
      if (matchedLlmProxy) {
        return matchedLlmProxy.handle(req);
      }
      if (mcpProxy && config.mcpProxy && host === config.mcpProxy.host) {
        return mcpProxy.handle(req);
      }
      const hubEnv = hubByHost.get(host);
      if (hubEnv?.hub) {
        return hubEnv.hub.handleHttp(req, upgradeServerFor<HubSocketData>(hubEnv.id));
      }
      for (const env of environments.values()) {
        const gateway = env.hub?.portGateway;
        if (gateway?.resolveOwnedHost(req.headers.get("host"))) {
          return gateway.handleHttp(req, upgradeServerFor<PortGatewayWsData>(env.id));
        }
      }
      if (host === config.controlHost.toLowerCase() || host === "localhost" || host === "127.0.0.1") {
        return control.handle(req);
      }
      const slotName = defaultEnv.proxy.resolveSlotFromHost(req.headers.get("host"));
      if (slotName) {
        return defaultEnv.proxy.handleHttp(slotName, req, upgradeServerFor<WsData>(defaultEnv.id));
      }
      return applySecurityHeaders(new Response("Not found", { status: 404 }));
    },
    websocket: {
      // Compress large Hub RPC JSON frames when clients negotiate permessage-deflate.
      // Bun only compresses frames where `sendText(..., true)` is passed, so binary media
      // frames (JPEG/H.264) are never re-compressed.
      perMessageDeflate: true,
      sendPings: true,
      idleTimeout: 120,
      open(ws) {
        const env = environmentForWs(ws.data);
        const hub = env.hub;
        if (hub && "kind" in ws.data && ws.data.kind === "hub") {
          hub.onWsOpen(ws as Bun.ServerWebSocket<HubWsData>);
        } else if (hub && "kind" in ws.data && ws.data.kind === "hub-media") {
          hub.onMediaOpen(ws as Bun.ServerWebSocket<HubMediaWsData>);
        } else if (hub && "kind" in ws.data && ws.data.kind === "hub-tunnel") {
          hub.onTunnelOpen(ws as Bun.ServerWebSocket<HubTunnelWsData>);
        } else if (env.hub?.portGateway && "kind" in ws.data && ws.data.kind === "port-gateway") {
          wsHandlersByEnv.get(env.id)?.portGateway?.open?.(ws as Bun.ServerWebSocket<PortGatewayWsData>);
        } else {
          wsHandlersByEnv.get(env.id)?.proxy.open?.(ws as Bun.ServerWebSocket<WsData>);
        }
      },
      message(ws, msg) {
        const env = environmentForWs(ws.data);
        const hub = env.hub;
        if (hub && "kind" in ws.data && ws.data.kind === "hub") {
          hub.onWsMessage(ws as Bun.ServerWebSocket<HubWsData>, msg);
        } else if (hub && "kind" in ws.data && ws.data.kind === "hub-media") {
          hub.onMediaMessage(ws as Bun.ServerWebSocket<HubMediaWsData>, msg);
        } else if (hub && "kind" in ws.data && ws.data.kind === "hub-tunnel") {
          hub.onTunnelMessage(ws as Bun.ServerWebSocket<HubTunnelWsData>, msg);
        } else if (env.hub?.portGateway && "kind" in ws.data && ws.data.kind === "port-gateway") {
          wsHandlersByEnv.get(env.id)?.portGateway?.message?.(ws as Bun.ServerWebSocket<PortGatewayWsData>, msg);
        } else {
          wsHandlersByEnv.get(env.id)?.proxy.message?.(ws as Bun.ServerWebSocket<WsData>, msg);
        }
      },
      close(ws, code, reason) {
        const env = environmentForWs(ws.data);
        const hub = env.hub;
        if (hub && "kind" in ws.data && ws.data.kind === "hub") {
          hub.onWsClose(ws as Bun.ServerWebSocket<HubWsData>, code, reason);
        } else if (hub && "kind" in ws.data && ws.data.kind === "hub-media") {
          hub.onMediaClose(ws as Bun.ServerWebSocket<HubMediaWsData>, code, reason);
        } else if (hub && "kind" in ws.data && ws.data.kind === "hub-tunnel") {
          hub.onTunnelClose(ws as Bun.ServerWebSocket<HubTunnelWsData>, code, reason);
        } else if (env.hub?.portGateway && "kind" in ws.data && ws.data.kind === "port-gateway") {
          wsHandlersByEnv.get(env.id)?.portGateway?.close?.(ws as Bun.ServerWebSocket<PortGatewayWsData>, code, reason);
        } else {
          wsHandlersByEnv.get(env.id)?.proxy.close?.(ws as Bun.ServerWebSocket<WsData>, code, reason);
        }
      },
    },
  });

  stopFn = () => {
    agentConfigSync.stop();
    selfUpdater.stop();
    for (const env of environments.values()) {
      env.hub?.stop();
      env.lifecycle.stopBackgroundLoops();
    }
    dashboardAuth?.close();
    server.stop(true);
  };

  return {
    server,
    state: defaultEnv.state,
    lifecycle: defaultEnv.lifecycle,
    proxy: defaultEnv.proxy,
    hub: defaultEnv.hub,
    environments,
    defaultEnvironmentId,
    control,
    jobs,
    boatOAuth,
    boatOAuthByEnv,
    dashboardAuth,
    selfUpdater,
    agentConfigSync,
    stop: stopFn,
  };
}

function initConfigFile(targetPath = "./sentinel.yaml"): void {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    throw new Error(`${abs} already exists. Remove it first or edit it directly.`);
  }
  const examplePath = join(dirname(fileURLToPath(import.meta.url)), "..", "sentinel.example.yaml");
  const controlSecret = randomBytes(32).toString("hex");
  const content = readFileSync(examplePath, "utf8").replace("${CONTROL_SECRET}", controlSecret);
  writeFileSync(abs, content, { mode: 0o600 });
  console.log(`Created ${abs} with generated controlSecret.`);
  console.log("Edit `domain`, `controlHost`, and `projects`, then run `bun run start`.");
}

export function parseControlCliArgs(command: string, argv: string[]): { args: string[]; env?: string; force: boolean } {
  const args: string[] = [];
  let env: string | undefined;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--env") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`Missing value after --env for command "${command}"`);
      env = value;
      i++;
      continue;
    }
    if (arg.startsWith("--env=")) {
      const value = arg.slice("--env=".length).trim();
      if (!value) throw new Error(`Missing value after --env= for command "${command}"`);
      env = value;
      continue;
    }
    if (arg === "--force" && command === "self-update") {
      force = true;
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`Unknown flag "${arg}" for command "${command}"`);
    args.push(arg);
  }
  if (env && (command === "serve" || command === "self-update")) {
    throw new Error(`--env is not supported for command "${command}" because it operates on the whole Sentinel process`);
  }
  return { args, ...(env ? { env } : {}), force };
}

export function controlPathWithEnv(path: string, env?: string): string {
  if (!env) return path;
  return `${path}${path.includes("?") ? "&" : "?"}env=${encodeURIComponent(env)}`;
}

async function callControlApi(
  baseUrl: string,
  secret: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${secret}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.error ?? `HTTP ${res.status}`));
  }
  return data;
}

async function pollControlJob(baseUrl: string, secret: string, jobId: string): Promise<unknown> {
  while (true) {
    const job = (await callControlApi(baseUrl, secret, `/api/jobs/${encodeURIComponent(jobId)}`)) as {
      status: string;
      result?: unknown;
      error?: string;
    };
    if (job.status === "completed") return job.result;
    if (job.status === "failed") throw new Error(job.error ?? "Job failed");
    await Bun.sleep(1500);
  }
}

async function main(): Promise<void> {
  const [cmd = "serve", ...rest] = process.argv.slice(2);

  if (cmd === "init") {
    initConfigFile(rest[0]);
    return;
  }

  if (cmd === "mcp") {
    let baseUrl = process.env.SENTINEL_URL;
    let secret = process.env.CONTROL_SECRET;
    if (!baseUrl || !secret) {
      const cfg = loadConfig();
      baseUrl ??= `http://${cfg.listenHost}:${cfg.listenPort}`;
      secret ??= cfg.controlSecret;
    }
    await runStdioMcp({
      call: (path, body) => callControlApi(baseUrl!, secret!, path, body),
    });
    return;
  }

  const config = loadConfig();
  const localBase = process.env.SENTINEL_URL ?? `http://${config.listenHost}:${config.listenPort}`;
  const parsedCli = parseControlCliArgs(cmd, rest);
  const cliArgs = parsedCli.args;
  const cliEnv = parsedCli.env;
  const apiPath = (path: string) => controlPathWithEnv(path, cliEnv);

  switch (cmd) {
    case "serve": {
      if (cliArgs.length > 0) throw new Error(`Unknown arguments for serve: ${cliArgs.join(" ")}`);
      // The daemon reaches every configured provider on its own (reaper, chats), so keys are required from the start.
      for (const env of resolveEnvironmentConfigs(config)) {
        if (env.config.provider?.type === "celesto" && !env.config.provider.apiKey) {
          throw new Error(CELESTO_MISSING_KEY_MESSAGE);
        }
        if (env.config.provider?.type === "instabox" && !env.config.provider.apiKey) {
          throw new Error(INSTABOX_MISSING_KEY_MESSAGE);
        }
        if (env.config.provider?.type === "daytona" && !env.config.provider.apiKey) {
          throw new Error(DAYTONA_MISSING_KEY_MESSAGE);
        }
      }
      const versionWarning = hubT3VersionWarning(config);
      if (versionWarning) console.warn(versionWarning);
      const klavDeprecationWarning = klavAgentModeDeprecationWarning(config);
      if (klavDeprecationWarning) console.warn(klavDeprecationWarning);
      const handle = createSentinelServer(config);
      console.log(`[sentinel] listening on http://${handle.server.hostname}:${handle.server.port}`);
      console.log(secretsModeStartupLog(config));
      console.log(`[sentinel] control panel: https://${config.controlHost}`);
      const llmProxyHosts = [
        ...(config.llmProxy ? [config.llmProxy.host] : []),
        ...(config.extraLlmProxies ?? []).map((proxy) => proxy.host),
      ];
      if (llmProxyHosts.length > 0) {
        console.log(`[sentinel] llm proxies: ${llmProxyHosts.map((host) => `https://${host}`).join(", ")}`);
      }
      for (const env of resolveEnvironmentConfigs(config)) {
        if (env.config.hub) {
          console.log(
            `[sentinel] hub${env.isDefault ? "" : ` (${env.id})`}: https://${env.config.hub.host} (max ${env.config.hub.maxSandboxes} sandboxes, provider ${env.config.provider?.type ?? "boat"})`,
          );
        }
      }
      if (config.slots.length > 0) {
        console.log(
          `[sentinel] slots: ${config.slots.map((s) => `https://${s.name}.${config.domain}`).join(", ")}`,
        );
      }

      const shutdown = (sig: string) => {
        console.log(`[sentinel] received ${sig}, shutting down cleanly...`);
        handle.stop();
        process.exit(0);
      };
      process.on("SIGINT", () => shutdown("SIGINT"));
      process.on("SIGTERM", () => shutdown("SIGTERM"));
      break;
    }

    // All CLI commands talk to the running daemon (single writer of state.json!)
    case "bake": {
      const target = cliArgs[0] ?? "base";
      const started = await callControlApi(localBase, config.controlSecret, apiPath("/api/bake"), { target, async: true });
      console.log(`Baking "${target}" (job ${started.jobId})...`);
      const res = await pollControlJob(localBase, config.controlSecret, String(started.jobId));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "pair": {
      const slotName = cliArgs[0];
      if (!slotName) throw new Error("Usage: sentinel pair <slot-name>");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/pair"), { slot: slotName });
      console.log(`\nPair T3 Mobile / Desktop to slot "${slotName}" (valid 15 min):\n`);
      console.log(`  ${res.url}\n`);
      break;
    }

    case "token": {
      const [slotName = "hub", ...labelParts] = cliArgs;
      const label = labelParts.join(" ").trim() || "machine";
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/token"), {
        slot: slotName,
        label,
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "revoke": {
      const [slotName, clientId] = cliArgs;
      if (!slotName) throw new Error("Usage: sentinel revoke <slot-name> [client-id]");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/revoke"), {
        slot: slotName,
        ...(clientId ? { clientId } : {}),
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "forget-session": {
      const instanceId = cliArgs[0];
      if (!instanceId) throw new Error("Usage: sentinel forget-session <instanceId>");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/forget-session"), { instanceId });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "spawn": {
      const [project, slot] = cliArgs;
      if (!project) throw new Error("Usage: sentinel spawn <project> [slot]");
      const started = await callControlApi(localBase, config.controlSecret, apiPath("/api/spawn"), {
        project,
        ...(slot ? { slot } : {}),
        async: true,
      });
      const res = await pollControlJob(localBase, config.controlSecret, String(started.jobId));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "wake": {
      const slot = cliArgs[0];
      if (!slot) throw new Error("Usage: sentinel wake <slot>");
      const started = await callControlApi(localBase, config.controlSecret, apiPath("/api/wake"), { slot, async: true });
      const res = await pollControlJob(localBase, config.controlSecret, String(started.jobId));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "sleep": {
      const slot = cliArgs[0];
      if (!slot) throw new Error("Usage: sentinel sleep <slot>");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/sleep"), { slot });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "reset": {
      const slot = cliArgs[0];
      if (!slot) throw new Error("Usage: sentinel reset <slot>");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/reset"), { slot });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "status": {
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/status"));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "boat-login": {
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/boat/oauth/start"), {});
      console.log(`\nOpen this URL in your browser to Sign in with Boat:\n`);
      console.log(`  ${res.url}\n`);
      break;
    }

    case "self-update": {
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/self-update/apply"), { force: parsedCli.force });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    default:
      console.error(
        `Unknown command "${cmd}". Commands: init | serve | mcp | bake <target> | pair <slot> | boat-login | self-update | token <hub> [label] | revoke <slot> [clientId] | forget-session <instanceId> | spawn <project> [slot] | wake <slot> | sleep <slot> | reset <slot> | status`,
      );
      process.exit(1);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[sentinel] fatal:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
