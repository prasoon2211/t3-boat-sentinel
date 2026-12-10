// Sandbox-side watchdog for t3-sentinel (Node built-ins only, 0 npm deps).
//
// Design (sentinel owns stop/delete, watchdog reports + acts as dead-man safety net):
// 1. Persists `saw-thread` on disk so restarts never forget a chat existed.
// 2. Archive detection (`deleteWhen: "archived" | "archived-or-settled"`):
//    Once >=1 top-level thread existed and ALL top-level threads are archived/deleted
//    (or settled) with no running agents for `archiveGraceSecs`, keeps posting
//    `event: "all-archived"` (including dirty git check) on EVERY tick until sentinel
//    stops/deletes this VM. If sentinel is unreachable past `sleepAfterSecs`, falls back
//    to `boat stop self` so the VM never bills forever.
// 3. Idle detection: reports `event: "idle"` to sentinel (which runs `boat stop`).
//    If sentinel is unreachable or `inspectShell` fails for > `maxUnreachableSecs`,
//    falls back to `boat stop self` as a billing backstop.
//    Hosts without the `boat` CLI (Celesto) have no backstop: the VM keeps running until
//    sentinel is reachable again and stops it. That is logged once, not on every tick.
// 4. NEVER modifies or overwrites any saved snapshot!

import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import { availableParallelism, homedir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const HOME = homedir();
const SENTINEL_DIR = join(HOME, ".t3-sentinel");
const CONFIG_PATH = join(SENTINEL_DIR, "watchdog.json");
const SAW_THREAD_PATH = join(SENTINEL_DIR, "saw-thread");
const DB_PATH = join(HOME, ".t3", "userdata", "statev2.sqlite");
const T3_ORIGIN = "http://127.0.0.1:3773";
const TICK_MS = 5_000;
const HEARTBEAT_EVERY_MS = 60_000;
const CPU_BUSY_CORES = 0.5;
const CPU_HOLD_MS = 30 * 60_000;
const MAX_SHELL_FAIL_MS = 20 * 60_000;
const UPSIZE_NOTIFY_RETRY_MS = 15_000;
const DEFAULT_MIN_AVAILABLE_MEM_PCT = 15;
const DEFAULT_MIN_LOAD_PER_CPU = 2.0;
const DEFAULT_HIGH_LOAD_PER_CPU = 3.0;
const DEFAULT_SUSTAIN_SECS = 180;
// Health facts in the heartbeat (observational only: nothing here decides idle, sleep or archive)
const CLK_TCK = 100;
const PAGE_KB = 4;
// The agent's helpers (sh, python3 -> cua-driver, node-MainThread) start within 1 s of it and idle forever
const COMMAND_AFTER_SECS = 60;
const HEALTH_MAX_CHATS = 20;
const HEALTH_MAX_TASKS = 10;
const HEALTH_TOP = 3;
const HEALTH_TIMEOUT_MS = 20_000;
// An older sample (a sleep gap, or heartbeats that did not go out) gives no CPU window
const CPU_WINDOW_MAX_MS = 5 * 60_000;
const LIVE_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);
const ORPHAN_CHILD_GRACE_SECS = 120;
const ORPHAN_COMMAND_GRACE_SECS = 300;
const ORPHAN_COMMAND_CONFIRM_SCANS = 2;
const DEFAULT_AUTO_KILL_RUNAWAY = { saturatedIoSomeAvg300: 80, saturatedMemAvailPct: 10, saturatedLoadPerCpu: 3.0, confirmScans: 3, noProgressSecs: 900, termGraceMs: 5000, cooldownSecs: 300 };
const PROTECTED_RUNAWAY_COMMS = new Set(["t3", "klav-forward", "Xorg", "tailscaled", "systemd", "sshd", "dbus-daemon"]);
const PROVIDER_AGENT_CLIS = new Set(["claude", "claude-code", "devin", "codex", "cursor", "cursor-agent", "grok", "opencode", "antigravity", "gemini", "kiro", "pi", "fx", "muse"]);
const DEFAULT_RETIRED_HOME_PREFIX = "/var/lib/ascii-lazy/retired/home";
const AUTO_KILL_RUNAWAY_KEYS = ["saturatedIoSomeAvg300", "saturatedMemAvailPct", "saturatedLoadPerCpu", "confirmScans", "noProgressSecs", "termGraceMs", "cooldownSecs"];
const NON_PROVIDER_AGENT_COMMS = new Set(["t3", "t3-server", "t3-code", "bash", "zsh", "sh", "systemd", "sshd", "dbus-daemon", "klav-forward", "supervisord"]);
const AGENT_RUNTIME_TOKENS = new Set(["node", "node-mainthread", "mainthread", "bun", "bun-mainthread", "deno", "python", "python3"]);
const RUNTIME_FLAGS_WITH_VALUE = new Set(["--require", "-r", "--import", "--loader", "--experimental-loader", "--inspect-port", "--cpu-prof-name", "--diagnostic-dir"]);

function validAutoKillRunawayValue(key, value) {
  switch (key) {
    case "saturatedIoSomeAvg300":
      return value >= 0 && value <= 100;
    case "saturatedMemAvailPct":
      return value >= 0 && value <= 95;
    case "saturatedLoadPerCpu":
      return value >= 0;
    case "confirmScans":
      return Number.isInteger(value) && value >= 1;
    case "noProgressSecs":
      return value >= 60;
    case "termGraceMs":
      return value >= 500 && value <= 60_000;
    case "cooldownSecs":
      return value >= 30;
  }
}

// Mirror of normalizeAutoKillRunawayConfig in src/watchdog-runaway.ts (keep both in step).
function normalizeAutoKillRunawayConfig(raw) {
  const out = { ...DEFAULT_AUTO_KILL_RUNAWAY };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const key of AUTO_KILL_RUNAWAY_KEYS) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value) && validAutoKillRunawayValue(key, value)) out[key] = value;
  }
  return out;
}

// Mirror of normalizeRetiredHomePath in src/watchdog-runaway.ts (keep both in step).
function normalizeRetiredHomePath(path, homeDir, extraRetiredPrefixes = []) {
  const home = homeDir.replace(/\/+$/, "") || "/";
  const prefixes = [...new Set([DEFAULT_RETIRED_HOME_PREFIX, ...extraRetiredPrefixes])]
    .filter((prefix) => typeof prefix === "string" && prefix.startsWith("/"))
    .map((prefix) => prefix.replace(/\/+$/, "") || "/")
    .sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (path === prefix) return home;
    if (path.startsWith(`${prefix}/`)) {
      const suffix = path.slice(prefix.length);
      return home === "/" ? suffix : `${home}${suffix}`;
    }
  }
  return path;
}

function commandTokenBasename(token) {
  const clean = token.trim().replace(/^["']+|["']+$/g, "");
  return (clean.split("/").pop() ?? clean).toLowerCase();
}

function commandLineTokens(cmdline) {
  return cmdline.replaceAll("\0", " ").split(/\s+/).filter((token) => token.length > 0);
}

function isProviderAgentToken(token) {
  const clean = token.trim().replace(/^["']+|["']+$/g, "").toLowerCase();
  const base = commandTokenBasename(token);
  if (PROVIDER_AGENT_CLIS.has(base)) return true;
  if (!["cli.js", "cli.mjs", "index.js", "index.mjs"].includes(base)) return false;
  const parts = clean.split("/");
  const nodeModulesIndex = parts.lastIndexOf("node_modules");
  return nodeModulesIndex >= 0 && parts.slice(nodeModulesIndex + 1).some((part) => PROVIDER_AGENT_CLIS.has(part));
}

// Mirror of isT3ServerCommandLine in src/watchdog-runaway.ts (keep both in step).
function isT3ServerCommandLine(cmdline) {
  if (!cmdline) return false;
  const tokens = commandLineTokens(cmdline);
  for (let i = 0; i < tokens.length; i++) {
    const base = commandTokenBasename(tokens[i]);
    if (base === "t3-server" || base === "t3-code") return true;
    if (
      base === "t3" &&
      tokens.slice(i + 1).some((token) => {
        const subcommand = commandTokenBasename(token);
        return subcommand === "serve" || subcommand === "__process-launcher";
      })
    ) {
      return true;
    }
  }
  return false;
}

// Mirror of isProviderAgentCli in src/watchdog-runaway.ts (keep both in step).
function isProviderAgentCli(comm, cmdline = null) {
  if (!comm) return false;
  if (isT3ServerCommandLine(cmdline)) return false;
  const normalizedComm = comm.trim().toLowerCase();
  if (NON_PROVIDER_AGENT_COMMS.has(normalizedComm)) return false;
  if (PROVIDER_AGENT_CLIS.has(normalizedComm)) return true;
  if (!cmdline) return false;
  const tokens = commandLineTokens(cmdline);
  if (tokens.length === 0) return false;
  const first = commandTokenBasename(tokens[0]);
  if (isProviderAgentToken(tokens[0])) return true;
  if (!AGENT_RUNTIME_TOKENS.has(normalizedComm) && !AGENT_RUNTIME_TOKENS.has(first)) return false;
  let skipFlagValue = false;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (skipFlagValue) {
      skipFlagValue = false;
      continue;
    }
    if (token.startsWith("-")) {
      const flag = token.split("=", 1)[0].toLowerCase();
      if (RUNTIME_FLAGS_WITH_VALUE.has(flag) && !token.includes("=")) skipFlagValue = true;
      continue;
    }
    return isProviderAgentToken(token);
  }
  return false;
}

const SELF_SETTLED = new Set(["auth_refresh", "dynamic_tool_call"]);
const PERSON_EVENTS = [
  "thread.created",
  "thread.visit-recorded",
  "thread.visited",
  "thread.marked-unread",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.pinned",
  "thread.unpinned",
  "thread.snoozed",
  "thread.unsnoozed",
];

const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
// Enabled with defaults even when an older boot payload omitted it; only explicit false disables it.
const autoKillRunawayConfig = config.autoKillRunaway === false ? null : normalizeAutoKillRunawayConfig(config.autoKillRunaway);
const log = (...args) => console.log(new Date().toISOString(), "[watchdog]", ...args);
// Lines that would otherwise repeat every tick while sentinel or T3 is down: at most one per key per window
const THROTTLE_MS = 5 * 60_000;
const lastLoggedAt = new Map();
const logThrottled = (key, ...args) => {
  const now = Date.now();
  const last = lastLoggedAt.get(key);
  if (last !== undefined && now - last < THROTTLE_MS) return;
  lastLoggedAt.set(key, now);
  log(...args);
};
// `boat stop self` needs the boat CLI, which only Boat VMs have
const BOAT_BIN = (() => {
  const ascii = join(HOME, ".ascii", "bin", "boat");
  if (existsSync(ascii)) return ascii;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, "boat"))) return join(dir, "boat");
  }
  return null;
})();
let warnedNoBackstop = false;

let everHadTopLevelThread = existsSync(SAW_THREAD_PATH);
let allArchivedSince = null;
let lastActivityAt = Date.now();
let lastUsedAt = Date.now();
let lastTickAt = Date.now();
let lastHeartbeatAt = 0;
let shellFailingSince = null;
let idleUnheldSince = null;
let overloadedSince = null;
let upsizeNotified = false;
let lastUpsizeNotifyAttemptAt = 0;
let prevEffectiveLiveIds = new Set();
let procSample = null;
let healthCollection = null;
let eventCursor = null;
let orphanCommandScanState = null;
let runawayKillState = null;
let runawayKillInFlight = false;

// Container sandboxes (e.g. Daytona) see the HOST in /proc/stat, /proc/loadavg, /proc/meminfo, /proc/pressure and
// /proc/vmstat: dozens of cores, shared load and memory. Their cgroup v2 files describe the sandbox itself, so the
// watchdog reads those whenever the cgroup sets a CPU quota. A full VM (Boat) has no quota on its root cgroup and
// keeps reading /proc as before.
const CGROUP_DIR = "/sys/fs/cgroup";
const CGROUP_CPUS = readCgroupCpuQuota();
const USE_CGROUP = CGROUP_CPUS !== null && existsSync(`${CGROUP_DIR}/cpu.stat`);
const CPU_COUNT = USE_CGROUP ? Math.max(1, Math.round(CGROUP_CPUS)) : availableParallelism();
let cpuPrev = readCpu();
let cpuLoad = 0;
let baselineOomKill = readOomKill();

function markSawThread() {
  if (!everHadTopLevelThread) {
    everHadTopLevelThread = true;
    try {
      writeFileSync(SAW_THREAD_PATH, new Date().toISOString(), { mode: 0o600 });
    } catch {
      // ignore
    }
  }
}

/** CPUs the cgroup's `cpu.max` quota allows (e.g. "400000 100000" -> 4), or null without a quota. */
function readCgroupCpuQuota() {
  try {
    const [quota, period] = readFileSync(`${CGROUP_DIR}/cpu.max`, "utf8").trim().split(/\s+/);
    if (quota === "max") return null;
    const cpus = Number(quota) / Number(period);
    return Number.isFinite(cpus) && cpus > 0 ? cpus : null;
  } catch {
    return null;
  }
}

function readCgroupNumber(file) {
  try {
    const value = readFileSync(`${CGROUP_DIR}/${file}`, "utf8").trim();
    const n = Number(value);
    return value !== "max" && Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function readCgroupKey(file, key) {
  try {
    const match = new RegExp(`^${key}\\s+(\\d+)$`, "m").exec(readFileSync(`${CGROUP_DIR}/${file}`, "utf8"));
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function readCpu() {
  if (USE_CGROUP) {
    // busy: CPU time this cgroup used; total: wall time across its CPUs (same units: microseconds)
    const usage = readCgroupKey("cpu.stat", "usage_usec");
    if (usage !== null) return { busy: usage, total: (Number(process.hrtime.bigint()) / 1000) * CPU_COUNT };
  }
  const fields = readFileSync("/proc/stat", "utf8").split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = fields[3] + (fields[4] ?? 0);
  const total = fields.reduce((a, b) => a + b, 0);
  return { busy: total - idle, total };
}

function sampleCpu() {
  const now = readCpu();
  const total = now.total - cpuPrev.total;
  const usage = total > 0 ? ((now.busy - cpuPrev.busy) / total) * CPU_COUNT : 0;
  cpuPrev = now;
  cpuLoad = cpuLoad * 0.8 + usage * 0.2;
}

function readMemInfo() {
  if (USE_CGROUP) {
    const max = readCgroupNumber("memory.max");
    const current = readCgroupNumber("memory.current");
    if (max !== null && current !== null) {
      // Page cache the kernel can drop counts as available, as MemAvailable does
      const reclaimable = readCgroupKey("memory.stat", "inactive_file") ?? 0;
      const used = Math.max(0, current - reclaimable);
      return { totalKb: Math.round(max / 1024), availableKb: Math.round(Math.max(0, max - used) / 1024) };
    }
  }
  try {
    const text = readFileSync("/proc/meminfo", "utf8");
    const total = /^MemTotal:\s+(\d+)\s+kB/m.exec(text);
    const available = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
    if (!total || !available) return null;
    return { totalKb: Number(total[1]), availableKb: Number(available[1]) };
  } catch {
    return null;
  }
}

function readLoadAvg() {
  // A cgroup has no load average of its own: the CPUs it keeps busy (smoothed) stand in for it
  if (USE_CGROUP) return Math.round(cpuLoad * 100) / 100;
  try {
    const load1 = Number(readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/)[0]);
    return Number.isFinite(load1) ? load1 : null;
  } catch {
    return null;
  }
}

function readOomKill() {
  if (USE_CGROUP) {
    const kills = readCgroupKey("memory.events", "oom_kill");
    if (kills !== null) return kills;
  }
  try {
    const match = /^oom_kill\s+(\d+)$/m.exec(readFileSync("/proc/vmstat", "utf8"));
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

// Mirror of src/watchdog-overload.ts (this file must stay self-contained inside the VM).
function evaluateOverload(auto, input) {
  const minAvailableMemPct = auto.minAvailableMemPct ?? DEFAULT_MIN_AVAILABLE_MEM_PCT;
  const minLoadPerCpu = auto.minLoadPerCpu ?? DEFAULT_MIN_LOAD_PER_CPU;
  const highLoadPerCpu = auto.highLoadPerCpu ?? Math.max(DEFAULT_HIGH_LOAD_PER_CPU, minLoadPerCpu);
  const sustainSecs = auto.sustainSecs ?? DEFAULT_SUSTAIN_SECS;
  const onOomKill = auto.onOomKill !== false;

  const memAvailPct =
    input.memTotalKb !== null && input.memTotalKb > 0 && input.memAvailableKb !== null
      ? (input.memAvailableKb / input.memTotalKb) * 100
      : null;
  const memAvailMb = input.memAvailableKb !== null ? input.memAvailableKb / 1024 : null;

  let baseline = input.baselineOomKill;
  if (baseline === null && input.oomKill !== null) {
    // The first readable value is the baseline: OOM kills that predate this watchdog never trigger.
    baseline = input.oomKill;
  }
  const oomKillsDelta = input.oomKill !== null && baseline !== null ? input.oomKill - baseline : 0;
  if (onOomKill && oomKillsDelta > 0) {
    return {
      baselineOomKill: baseline,
      overloadedSince: input.overloadedSince,
      memAvailPct,
      memAvailMb,
      pressure: false,
      trigger: {
        reason: "oom-kill",
        detail: {
          reason: "oom-kill",
          oomKillsDelta,
          memAvailPct,
          memAvailMb,
          load1: input.load1,
          cpus: input.cpus,
        },
      },
    };
  }

  const lowMemory = memAvailPct !== null && memAvailPct < minAvailableMemPct;
  const saturatedLoad = input.cpus > 0 && input.load1 !== null && input.load1 >= minLoadPerCpu * input.cpus;
  const highLoad =
    highLoadPerCpu > 0 && input.cpus > 0 && input.load1 !== null && input.load1 >= highLoadPerCpu * input.cpus;
  const lowMemPressure = lowMemory && (saturatedLoad || input.shellFailingSince !== null);
  const pressure = lowMemPressure || highLoad;
  if (!pressure) return { baselineOomKill: baseline, overloadedSince: null, memAvailPct, memAvailMb, pressure, trigger: null };

  const nextOverloadedSince = input.overloadedSince ?? input.now;
  const sustainedMs = input.now - nextOverloadedSince;
  if (sustainedMs < sustainSecs * 1000) {
    return { baselineOomKill: baseline, overloadedSince: nextOverloadedSince, memAvailPct, memAvailMb, pressure, trigger: null };
  }

  const reason =
    lowMemory && input.shellFailingSince !== null
      ? "shell-unresponsive-low-mem"
      : lowMemPressure
        ? "sustained-pressure"
        : "sustained-high-load";
  return {
    baselineOomKill: baseline,
    overloadedSince: nextOverloadedSince,
    memAvailPct,
    memAvailMb,
    pressure,
    trigger: {
      reason,
      detail: {
        reason,
        sustainedSecs: Math.floor(sustainedMs / 1000),
        memAvailPct,
        memAvailMb,
        load1: input.load1,
        cpus: input.cpus,
      },
    },
  };
}

async function checkOverload(now) {
  const auto = config.autoUpsize;
  if (!auto || upsizeNotified) return;
  const mem = readMemInfo();
  const evaluation = evaluateOverload(auto, {
    now,
    cpus: CPU_COUNT,
    memTotalKb: mem?.totalKb ?? null,
    memAvailableKb: mem?.availableKb ?? null,
    load1: readLoadAvg(),
    oomKill: readOomKill(),
    baselineOomKill,
    shellFailingSince,
    overloadedSince,
  });
  baselineOomKill = evaluation.baselineOomKill;
  overloadedSince = evaluation.overloadedSince;
  if (!evaluation.trigger) return;
  if (lastUpsizeNotifyAttemptAt > 0 && now - lastUpsizeNotifyAttemptAt < UPSIZE_NOTIFY_RETRY_MS) return;
  lastUpsizeNotifyAttemptAt = now;
  const ok = await notifySentinel("overloaded", evaluation.trigger.detail);
  if (ok) {
    upsizeNotified = true;
    log(`overload reported to sentinel (${evaluation.trigger.reason}); waiting for upsize stop/resume`);
  } else {
    logThrottled("overloaded-failed", `overload callback failed (${evaluation.trigger.reason}); retrying`);
  }
}

function waitsOnPerson(thread) {
  const req = thread.pendingRuntimeRequest;
  if (!req || req.blocking === false) return false;
  if (SELF_SETTLED.has(req.kind)) return false;
  if (req.userOnly) return false;
  const delegated = thread.lineage?.relationshipToParent === "subagent" || thread.delegatedFrom != null;
  return !(delegated && req.kind === "user_input");
}

function readDbActivity() {
  if (!existsSync(DB_PATH)) return { personActed: false, sawCreatedEvent: false };
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    let table = "orchestration_events";
    try {
      const hasV2 = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_v2_events'")
        .get();
      if (hasV2?.ok) table = "orchestration_v2_events";
    } catch {
      // fall back to v1 table name
    }

    let sawCreatedEvent = false;
    try {
      const created = db
        .prepare(`SELECT 1 AS ok FROM ${table} WHERE event_type = 'thread.created' LIMIT 1`)
        .get();
      sawCreatedEvent = Boolean(created?.ok);
    } catch {
      // table may not exist yet
    }

    if (eventCursor === null) {
      try {
        eventCursor = db.prepare(`SELECT MAX(sequence) AS s FROM ${table}`).get()?.s ?? 0;
      } catch {
        eventCursor = 0;
      }
      return { personActed: false, sawCreatedEvent };
    }

    try {
      const placeholders = PERSON_EVENTS.map(() => "?").join(",");
      const row = db
        .prepare(
          `SELECT MAX(sequence) AS last, SUM(event_type IN (${placeholders})) AS person
           FROM ${table} WHERE sequence > ?`,
        )
        .get(...PERSON_EVENTS, eventCursor);
      eventCursor = row?.last ?? eventCursor;
      return { personActed: (row?.person ?? 0) > 0, sawCreatedEvent };
    } catch {
      return { personActed: false, sawCreatedEvent };
    }
  } finally {
    db.close();
  }
}

function isThreadSettled(t) {
  if (t.settled === true) return true;
  if (t.settledOverride === "settled") return true;
  if (t.settledOverride === "unsettled") return false;
  return t.settledAt != null;
}

function isLiveThreadRow(t) {
  return t.activeRunId != null || t.activityRunStatus != null || LIVE_STATUSES.has(String(t.status));
}

// The thread's background tasks that are work, as `pendingBackgroundTasks` in src/hub-park-guard.ts
// (the Hub's park guard; keep both in step). Tasks left on a cancelled chat with no live run, leaked
// command tasks on a failed/interrupted chat with no live run, and terminal local child-thread tasks
// past their grace are orphans T3 kept on the row: they never keep this VM up.
function pendingBackgroundWork(t, ctx) {
  if (!Array.isArray(t.pendingBackgroundTasks)) return [];
  if (t.status === "cancelled" && t.activeRunId == null && t.activityRunStatus == null) return [];
  const failedWithoutRun = (t.status === "failed" || t.status === "interrupted") && t.activeRunId == null && t.activityRunStatus == null;
  return t.pendingBackgroundTasks.filter((task) => {
    if (failedWithoutRun && task.kind === "command") return false;
    return !isOrphanChildThreadTask(t, task, ctx);
  });
}

function isOrphanChildThreadTask(row, task, ctx) {
  if (typeof task.childThreadId !== "string") return false;
  const threadById = ctx?.threadById;
  const nowMs = ctx?.nowMs;
  if (!threadById || typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
  const child = threadById.get(task.childThreadId);
  if (!child) return false;
  if (!TERMINAL_STATUSES.has(String(child.status)) || isLiveThreadRow(child)) return false;
  const updatedAt = typeof child.updatedAt === "string" ? Date.parse(child.updatedAt) : NaN;
  if (!Number.isFinite(updatedAt) || (nowMs - updatedAt) / 1000 < ORPHAN_CHILD_GRACE_SECS) return false;

  const visited = new Set(ctx?.visited ?? []);
  visited.add(String(row.id ?? ""));
  // A cycle is not proof of orphanhood: keep the task rather than dropping live mutual work forever.
  if (visited.has(task.childThreadId)) return false;
  visited.add(task.childThreadId);
  return !hasPendingBackgroundWork(child, { ...ctx, threadById, nowMs, visited });
}

function hasPendingBackgroundWork(t, ctx) {
  return pendingBackgroundWork(t, ctx).some((task) => !(String(task.taskId ?? "").startsWith("pull-request-watch:") && task.awaited !== true));
}

// Heartbeat tasks are observational, not a liveness decision: apply the terminal-row command filter
// but never the Rule A2 terminal-child grace filter, so the Hub can diagnose orphanChildTasks.
function heartbeatBackgroundTasks(t) {
  if (!Array.isArray(t.pendingBackgroundTasks)) return [];
  if (t.status === "cancelled" && t.activeRunId == null && t.activityRunStatus == null) return [];
  const failedWithoutRun = (t.status === "failed" || t.status === "interrupted") && t.activeRunId == null && t.activityRunStatus == null;
  return t.pendingBackgroundTasks.filter((task) => !(failedWithoutRun && task.kind === "command"));
}

// ---- Pure orphan/runaway evaluators mirrored from src/watchdog-runaway.ts ----

function createOrphanCommandScanState() {
  return { scans: new Map(), verified: new Map() };
}

function isWorkBackgroundTask(task) {
  return !(String(task.taskId ?? "").startsWith("pull-request-watch:") && task.awaited !== true);
}

// One health scan of `/proc`-verified orphan command rows. Verification needs the same fact on two
// consecutive scans because a command can legitimately exit moments before T3 removes its task.
function updateOrphanCommandScan(state, input) {
  if (input.sleepGap) return createOrphanCommandScanState();
  const graceSecs = input.graceSecs ?? ORPHAN_COMMAND_GRACE_SECS;
  const confirmScans = input.confirmScans ?? ORPHAN_COMMAND_CONFIRM_SCANS;
  const rows = input.threads ?? input.liveRows;
  const threadById = new Map(rows.map((row) => [String(row.id ?? ""), row]));
  const chatById = new Map(input.chats.map((chat) => [chat.threadId, chat]));
  const scans = new Map();
  const verified = new Map();

  for (const row of input.liveRows) {
    const threadId = String(row.id ?? "");
    const chat = chatById.get(threadId);
    if (!chat) continue;
    if (isLiveThreadRow(row) || !TERMINAL_STATUSES.has(String(row.status))) continue;
    const tasks = pendingBackgroundWork(row, { threadById, nowMs: input.nowMs, visited: new Set([threadId]) }).filter(isWorkBackgroundTask);
    if (tasks.length === 0) continue;
    if (!tasks.every((task) => task.kind === "command" && typeof task.childThreadId !== "string")) continue;
    if (chat.updatedAgeSecs === null || chat.updatedAgeSecs < graceSecs) continue;
    if ("unknown" in chat.commands || chat.commands.count !== 0) continue;
    // Orphan proof is stronger than the heartbeat's command count: the count deliberately ignores
    // helper-age descendants, while verification must see zero descendants at all. With no agent,
    // any non-system process at or below the chat path (raw or canonical) is enough to reject it.
    if (chat.commands.agentPid !== null) {
      if (!isProviderAgentCli(chat.commands.agentComm, chat.agentCmdline ?? null)) continue;
      if (chat.totalDescendants !== 0) continue;
      if (chat.otherProcUnderPath !== false) continue;
    } else if (chat.anyProcUnderPath !== false || chat.hasUnmappedRetiredMountProc) {
      continue;
    }

    const updatedAt = typeof row.updatedAt === "string" ? row.updatedAt : null;
    const prior = state.scans.get(threadId);
    const count = prior && prior.updatedAt === updatedAt ? prior.count + 1 : 1;
    scans.set(threadId, { count, updatedAt });
    // Verification survives only while the exact same row keeps matching: a continuation, row update
    // or new process fact must earn its confirmation scans again rather than being hidden from idle detection.
    if (typeof updatedAt === "string" && ((state.verified.get(threadId) === updatedAt && prior?.updatedAt === updatedAt) || count >= confirmScans)) {
      verified.set(threadId, updatedAt);
    }
  }
  return { scans, verified };
}

// Mirror of filterVerifiedOrphans in src/watchdog-runaway.ts (keep both in step).
function filterVerifiedOrphans(liveRows, verifiedMap) {
  const effectiveLiveRows = [];
  const ignoredThreadIds = [];
  const revokedThreadIds = [];
  for (const row of liveRows) {
    const threadId = String(row.id ?? "");
    const verifiedUpdatedAt = verifiedMap.get(threadId);
    if (verifiedUpdatedAt === undefined) {
      effectiveLiveRows.push(row);
      continue;
    }
    const stillVerified =
      !isLiveThreadRow(row) &&
      TERMINAL_STATUSES.has(String(row.status)) &&
      typeof row.updatedAt === "string" &&
      row.updatedAt === verifiedUpdatedAt;
    if (stillVerified) {
      ignoredThreadIds.push(threadId);
    } else {
      revokedThreadIds.push(threadId);
      effectiveLiveRows.push(row);
    }
  }
  return { effectiveLiveRows, ignoredThreadIds, revokedThreadIds };
}

function createRunawayKillState() {
  return { saturatedScans: 0, chatProgress: new Map(), lastKilledByThread: new Map() };
}

function copyRunawayKillState(state) {
  return {
    saturatedScans: state.saturatedScans,
    chatProgress: new Map([...state.chatProgress].map(([id, progress]) => [id, { ...progress }])),
    lastKilledByThread: new Map(state.lastKilledByThread),
  };
}

function waitingOnThreadOrWatch(chat) {
  if (chat.blockedOnThreadWait) return true;
  for (const task of chat.tasks) {
    if (task.childThreadId) {
      // Not in this VM's shell: it may run in another environment
      if (!task.child) return true;
      const child = task.child;
      if (child.activeRun || child.activityRunStatus !== null || LIVE_STATUSES.has(child.status ?? "")) return true;
    }
    if (task.id.startsWith("pull-request-watch:") && task.awaited) return true;
  }
  return false;
}

function deepestFirst(processes) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const depth = (start) => {
    let depth = 0;
    let current = start;
    const seen = new Set([start.pid]);
    for (;;) {
      const parent = byPid.get(current.ppid);
      if (!parent || seen.has(parent.pid)) return depth;
      seen.add(parent.pid);
      depth++;
      current = parent;
    }
  };
  return [...processes].sort((a, b) => depth(b) - depth(a) || b.rssKb - a.rssKb || (b.cpuTicks ?? 0) - (a.cpuTicks ?? 0) || b.pid - a.pid);
}

// Select at most one runaway agent command tree to kill. Every guard fails safe: a VM that can still
// upsize, missing shell/chat facts, an advancing chat, a legitimate wait, an ambiguous process mapping,
// or only protected/system PIDs all mean no action.
function evaluateRunawayKill(cfg, state, input) {
  const nextState = copyRunawayKillState(state);
  if (!cfg) {
    nextState.saturatedScans = 0;
    return { nextState, action: null };
  }
  for (const [threadId, killedAt] of nextState.lastKilledByThread) {
    if (input.nowMs - killedAt >= cfg.cooldownSecs * 1000) nextState.lastKilledByThread.delete(threadId);
  }
  if (input.canUpsize) {
    nextState.saturatedScans = 0;
    return { nextState, action: null };
  }
  if (!input.chats) {
    // A shell-unavailable scan breaks the consecutive-saturation streak instead of letting it span the gap.
    nextState.saturatedScans = 0;
    return { nextState, action: null };
  }

  const liveIds = new Set(input.chats.map((chat) => chat.threadId));
  for (const threadId of nextState.chatProgress.keys()) {
    if (!liveIds.has(threadId)) nextState.chatProgress.delete(threadId);
  }
  const priorProgress = new Map(nextState.chatProgress);
  for (const chat of input.chats) {
    nextState.chatProgress.set(chat.threadId, {
      lastItemCount: chat.itemCount,
      lastUpdatedAt: typeof chat.row.updatedAt === "string" ? chat.row.updatedAt : null,
    });
  }

  const saturation = [];
  if (cfg.saturatedIoSomeAvg300 > 0 && input.vm.ioSomeAvg300 !== null && input.vm.ioSomeAvg300 >= cfg.saturatedIoSomeAvg300) {
    saturation.push(`io some avg300 ${input.vm.ioSomeAvg300} >= ${cfg.saturatedIoSomeAvg300}`);
  }
  if (cfg.saturatedMemAvailPct > 0 && input.vm.memAvailPct !== null && input.vm.memAvailPct <= cfg.saturatedMemAvailPct) {
    saturation.push(`memory available ${input.vm.memAvailPct}% <= ${cfg.saturatedMemAvailPct}%`);
  }
  if (cfg.saturatedLoadPerCpu > 0 && input.vm.load1PerCpu !== null && input.vm.load1PerCpu >= cfg.saturatedLoadPerCpu) {
    saturation.push(`load ${input.vm.load1PerCpu}/cpu >= ${cfg.saturatedLoadPerCpu}`);
  }
  if (saturation.length === 0) {
    nextState.saturatedScans = 0;
    return { nextState, action: null };
  }
  nextState.saturatedScans += 1;
  if (nextState.saturatedScans < cfg.confirmScans) return { nextState, action: null };

  const protectedPids = new Set(input.protectedPids);
  const eligible = [];
  for (const chat of input.chats) {
    const row = chat.row;
    if (!isLiveThreadRow(row) || waitsOnPerson(row)) continue;
    if (chat.sharedNonArchivedWorktree) continue;
    if (waitingOnThreadOrWatch(chat)) continue;
    if (chat.updatedAgeSecs === null || chat.updatedAgeSecs < cfg.noProgressSecs) continue;

    const prior = priorProgress.get(chat.threadId);
    if (prior && prior.lastItemCount !== null && chat.itemCount !== null && chat.itemCount > prior.lastItemCount) continue;
    const lastKilledAt = nextState.lastKilledByThread.get(chat.threadId);
    if (lastKilledAt !== undefined && input.nowMs - lastKilledAt < cfg.cooldownSecs * 1000) continue;
    if ("unknown" in chat.commands || chat.commands.agentPid === null) continue;
    const agentPid = chat.commands.agentPid;
    // A kill is never derived from an unknown server, shell or runtime process: the mapped topmost
    // process must itself be a provider CLI (for runtime-hosted CLIs, its cmdline script token decides).
    if (!isProviderAgentCli(chat.commands.agentComm, chat.agentCmdline ?? null)) continue;

    const targets = chat.processes.filter(
      (p) => p.pid > 1 && p.pid !== input.selfPid && p.pid !== agentPid && !protectedPids.has(p.pid) && !PROTECTED_RUNAWAY_COMMS.has(p.comm),
    );
    if (targets.length === 0) continue;
    eligible.push({ chat, targets, rssKb: targets.reduce((sum, p) => sum + p.rssKb, 0) });
  }
  if (eligible.length === 0) return { nextState, action: null };

  eligible.sort((a, b) => {
    const ac = a.chat.commands;
    const bc = b.chat.commands;
    return bc.dCount - ac.dCount || b.rssKb - a.rssKb || (bc.cpuSecs ?? 0) - (ac.cpuSecs ?? 0) || (b.chat.updatedAgeSecs ?? 0) - (a.chat.updatedAgeSecs ?? 0);
  });
  const selected = eligible[0];
  const commands = selected.chat.commands;
  const ageMins = Math.floor((selected.chat.updatedAgeSecs ?? 0) / 60);
  nextState.saturatedScans = 0;
  nextState.lastKilledByThread.set(selected.chat.threadId, input.nowMs);
  return {
    nextState,
    action: {
      threadId: selected.chat.threadId,
      agentPid: commands.agentPid,
      agentComm: commands.agentComm,
      reason: `VM saturated (${saturation.join("; ")}); chat made no progress for ${ageMins}m`,
      pids: deepestFirst(selected.targets).map((p) => ({
        pid: p.pid,
        startTicks: p.startTicks,
        comm: p.comm,
        rssMb: Math.round(p.rssKb / 1024),
        state: p.state,
      })),
      vm: { ...input.vm },
    },
  };
}

function ancestorsOf(pid, byPid) {
  const out = new Set();
  const seen = new Set([pid]);
  let current = byPid.get(pid);
  while (current) {
    const parent = byPid.get(current.ppid);
    if (!parent || seen.has(parent.pid)) break;
    seen.add(parent.pid);
    out.add(parent.pid);
    current = parent;
  }
  return out;
}

function pidsWithAncestors(pids, byPid) {
  const out = new Set();
  for (const pid of pids) {
    out.add(pid);
    for (const ancestor of ancestorsOf(pid, byPid)) out.add(ancestor);
  }
  return out;
}

async function readProcessCmdline(pid) {
  try {
    return (await readFile(`/proc/${pid}/cmdline`, "utf8")).replaceAll("\0", " ").trim();
  } catch {
    return null;
  }
}

// The server's comm is runtime-dependent (`node-MainThread` on current Boat VMs), so comm alone is
// never enough: runtime-shaped candidates are identified by their cmdline, while a real `t3` comm is protected too.
async function identifyT3ServerPids(procs, deps) {
  deps = deps ?? {};
  const readCmdline = deps.readCmdline ?? readProcessCmdline;
  const out = new Set();
  for (const p of procs) {
    const comm = String(p.comm ?? "");
    const normalized = comm.toLowerCase();
    if (normalized === "t3" || normalized === "t3-server" || normalized === "t3-code") {
      out.add(p.pid);
      continue;
    }
    if (!AGENT_RUNTIME_TOKENS.has(normalized)) continue;
    const cmdline = await readCmdline(p.pid);
    if (isT3ServerCommandLine(cmdline)) out.add(p.pid);
  }
  return out;
}

function canonicalPath(path, cache = null) {
  return cache?.has(path) ? cache.get(path) : path;
}

async function canonicalizePaths(paths, cache = new Map()) {
  const unique = [...new Set(paths.filter((path) => typeof path === "string" && path.length > 0))];
  await Promise.all(
    unique.map(async (path) => {
      if (cache.has(path)) return;
      let out = path;
      try {
        out = await realpath(path);
      } catch {
        // A removed or inaccessible path can only be compared in the form the row/process reported.
      }
      cache.set(path, out);
    }),
  );
  return cache;
}

function samePath(a, b, cache = null) {
  return a === b || canonicalPath(a, cache) === canonicalPath(b, cache);
}

function pathAtOrUnder(cwd, root, cache = null) {
  if (!cwd || !root) return false;
  if (cwd === root || cwd.startsWith(`${root}/`)) return true;
  const canonicalCwd = canonicalPath(cwd, cache);
  const canonicalRoot = canonicalPath(root, cache);
  return canonicalCwd === canonicalRoot || canonicalCwd.startsWith(`${canonicalRoot}/`);
}

function unescapeMountinfoField(value) {
  return value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function retiredHomePrefixesFromMountinfo(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 5) continue;
    const target = unescapeMountinfoField(fields[4]).replace(/\/+$/, "") || "/";
    if (target.endsWith("/retired/home") || target.includes("/ascii-lazy/retired/home")) out.push(target);
  }
  return [...new Set(out)];
}

function createPathCanonicalizer(homeDir, extraRetiredPrefixes = [], cache = new Map()) {
  const normalize = (path) => normalizeRetiredHomePath(path, homeDir, extraRetiredPrefixes);
  const canonical = (path) => canonicalPath(normalize(path), cache);
  return {
    cache,
    normalize,
    canonical,
    same: (a, b) => samePath(normalize(a), normalize(b), cache),
    atOrUnder: (cwd, root) => pathAtOrUnder(normalize(cwd), normalize(root), cache),
    prime: async (paths) => {
      await canonicalizePaths(paths.filter((path) => typeof path === "string" && path.length > 0).map(normalize), cache);
      return cache;
    },
  };
}

// Cmdlines are read only for the few processes that can be a topmost agent of an explicit chat path;
// they are never reported in the heartbeat, only used to distinguish provider CLIs from the T3 server.
async function readAgentCandidateCmdlines(liveRows, procs, protectedSystemPids, pathCanonicalizer = null) {
  const paths = pathCanonicalizer ?? createPathCanonicalizer(HOME);
  const rowPaths = new Set();
  for (const row of liveRows) {
    if (typeof row.worktreePath === "string" && row.worktreePath) rowPaths.add(paths.canonical(row.worktreePath));
  }
  const out = new Map();
  if (rowPaths.size === 0) return out;
  const candidates = [];
  for (const p of procs) {
    // Read every process exactly at a chat path, not just the candidate a parent rule would select:
    // the final mapping adds ancestor/system exclusions that this cheap prefetch does not duplicate.
    if (!p.cwd || protectedSystemPids.has(p.pid) || !rowPaths.has(paths.canonical(p.cwd))) continue;
    candidates.push(p);
  }
  await Promise.all(
    candidates.map(async (p) => {
      out.set(p.pid, await readProcessCmdline(p.pid));
    }),
  );
  return out;
}

// SIGTERM deepest-first (after re-reading startTicks as a PID-reuse guard), grace, then SIGKILL what
// is still the exact same process. Injectable stat/kill/sleep/notify hooks keep this testable.
async function executeRunawayKill(action, cfg, deps) {
  deps = deps ?? {};
  const readStat =
    deps.readStat ??
    (async (pid) => {
      try {
        return parseProcStat(await readFile(`/proc/${pid}/stat`, "utf8"));
      } catch {
        return null;
      }
    });
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const notify = deps.notify ?? notifySentinel;

  const topCommands = [];
  for (const target of action.pids.slice(0, 3)) {
    topCommands.push(target.cmd ?? (await readCommandLine(target.pid, target.comm)));
  }

  const sameProcess = async (target) => {
    const stat = await readStat(target.pid);
    return stat !== null && stat.pid === target.pid && stat.startTicks === target.startTicks;
  };
  const signaled = new Set();
  for (const target of action.pids) {
    if (!(await sameProcess(target))) continue;
    try {
      kill(target.pid, "SIGTERM");
      signaled.add(target.pid);
    } catch (err) {
      if (err?.code !== "ESRCH" && err?.code !== "EPERM") throw err;
    }
  }

  await sleep(cfg.termGraceMs);

  let sigkillCount = 0;
  for (const target of action.pids) {
    if (!(await sameProcess(target))) continue;
    try {
      kill(target.pid, "SIGKILL");
      sigkillCount++;
    } catch (err) {
      if (err?.code !== "ESRCH" && err?.code !== "EPERM") throw err;
    }
  }

  const killedCount = signaled.size;
  log(
    `killed ${killedCount} runaway process(es) (sigkill=${sigkillCount}) for chat ${action.threadId} ` +
      `agent=${action.agentComm ?? "-"} reason=${action.reason} top=${JSON.stringify(topCommands)}`,
  );
  await notify("runaway-killed", {
    threadId: action.threadId,
    agentComm: action.agentComm,
    reason: action.reason,
    killedCount,
    sigkillCount,
    topCommands,
    vm: action.vm,
  });
}

function maybeKillRunaway(shell, chats, commandProcesses, vm, procs, nowMs, systemPids = new Set(), agentCmdlines = new Map()) {
  if (runawayKillInFlight) return;
  try {
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const protectedPids = new Set(systemPids);
    for (const ancestor of ancestorsOf(process.pid, byPid)) protectedPids.add(ancestor);
    const rowsById = new Map(shell.liveRows.map((row) => [String(row.id ?? ""), row]));
    const threadById = new Map(shell.threads.map((row) => [String(row.id ?? ""), row]));
    const chatInputs = chats
      .map((chat) => {
        const row = rowsById.get(String(chat.threadId));
        if (!row) return null;
        // Safety decisions need every remaining task, not the heartbeat payload's first HEALTH_MAX_TASKS.
        const tasks = pendingBackgroundWork(row, { threadById, nowMs, visited: new Set([String(row.id ?? "")]) }).map((task) => {
          const childThreadId = typeof task.childThreadId === "string" ? task.childThreadId : null;
          const child = childThreadId ? threadById.get(childThreadId) : undefined;
          return {
            id: String(task.taskId ?? ""),
            awaited: task.awaited === true,
            childThreadId,
            child: child
              ? {
                  status: child.status ?? null,
                  activeRun: child.activeRunId != null,
                  activityRunStatus: child.activityRunStatus ?? null,
                }
              : null,
          };
        });
        return {
          threadId: String(chat.threadId),
          row,
          updatedAgeSecs: chat.updatedAgeSecs,
          itemCount: chat.itemCount,
          blockedOnThreadWait: chat.blockedOnThreadWait,
          tasks,
          commands: chat.commands,
          agentCmdline: "unknown" in chat.commands || chat.commands.agentPid === null ? null : (agentCmdlines.get(chat.commands.agentPid) ?? null),
          sharedNonArchivedWorktree: chat.sharedNonArchivedWorktree === true,
          processes: commandProcesses.get(String(chat.threadId)) ?? [],
        };
      })
      .filter((chat) => chat !== null);
    for (const chat of chatInputs) {
      if (!("unknown" in chat.commands) && chat.commands.agentPid !== null) {
        for (const ancestor of ancestorsOf(chat.commands.agentPid, byPid)) protectedPids.add(ancestor);
      }
    }
    const evaluation = evaluateRunawayKill(autoKillRunawayConfig, runawayKillState ?? createRunawayKillState(), {
      nowMs,
      canUpsize: Boolean(config.autoUpsize) && !upsizeNotified,
      selfPid: process.pid,
      protectedPids,
      vm: {
        ioSomeAvg300: vm.io?.someAvg300 ?? null,
        memAvailPct: vm.memAvailPct ?? null,
        load1PerCpu: vm.load1PerCpu ?? null,
      },
      chats: chatInputs,
    });
    runawayKillState = evaluation.nextState;
    if (!evaluation.action) return;
    runawayKillInFlight = true;
    void executeRunawayKill(evaluation.action, autoKillRunawayConfig)
      .catch((err) => logThrottled("runaway-kill", "runaway kill failed:", err?.message ?? String(err)))
      .finally(() => {
        runawayKillInFlight = false;
      });
  } catch (err) {
    logThrottled("runaway-evaluate", "runaway evaluation failed:", err?.message ?? String(err));
  }
}

// ---- Health facts for the heartbeat ----
// The Hub classifies them (src/hub-vm-health.ts) and only logs: they never change idle, sleep or archive.

// `/proc/<pid>/stat`: comm sits in parentheses and may hold spaces or parentheses itself
function parseProcStat(text) {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  // Fields from 3 (state) on; field n is rest[n - 3]
  const rest = text.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(rest[1]);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const startTicks = Number(rest[19]);
  const rssPages = Number(rest[21]);
  if (![pid, ppid, utime, stime, startTicks, rssPages].every(Number.isFinite)) return null;
  return {
    pid,
    ppid,
    comm: text.slice(open + 1, close),
    state: rest[0],
    cpuTicks: utime + stime,
    startTicks,
    rssKb: rssPages * PAGE_KB,
    cwd: null,
  };
}

function parsePressure(text) {
  const avg = (kind, window) => {
    const m = new RegExp(`^${kind} .*\\bavg${window}=([\\d.]+)`, "m").exec(text);
    return m ? Number(m[1]) : null;
  };
  const someAvg60 = avg("some", 60);
  const someAvg300 = avg("some", 300);
  if (someAvg60 === null || someAvg300 === null) return null;
  return { someAvg60, someAvg300, fullAvg60: avg("full", 60), fullAvg300: avg("full", 300) };
}

// Mirrored by `redactCommand` in src/hub-vm-health.ts, which re-redacts on the Hub (keep both in step)
const REDACTIONS = [[/\/home\/[^/\s]+\/\.t3\/worktrees\/[^/\s]+\/[^/\s]+(\/|(?=\s|$))/g, "<wt>$1"], [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1<redacted>@"], [/\b(Bearer)\s+\S+/gi, "$1 <redacted>"], [/(--[\w-]*(?:token|secret|password|passwd|key|auth)[\w-]*)(=|\s+)(?!<redacted>)\S+/gi, "$1$2<redacted>"], [/\b([a-z_][\w]*(?:token|secret|password|passwd|key|auth)[\w]*)=(?!<redacted>)\S+/gi, "$1=<redacted>"], [/[A-Za-z0-9+/_=-]{32,}/g, "<redacted>"]];

function redactCommand(cmd) {
  let out = String(cmd).slice(0, 4096);
  for (const [re, replacement] of REDACTIONS) out = out.replace(re, replacement);
  out = out.replace(/\s+/g, " ").trim();
  return out.length > 80 ? `${out.slice(0, 80)}…` : out;
}

function procKey(p) {
  return `${p.pid}:${p.startTicks}`;
}

// CPU seconds a process used since the previous sample; null without one. A process not in it started since.
function procCpuSecs(p, prev) {
  if (!prev) return null;
  const before = prev.byKey.get(procKey(p)) ?? 0;
  return Math.max(0, p.cpuTicks - before) / CLK_TCK;
}

function topEntry(p, prev, uptimeSecs) {
  const cpu = procCpuSecs(p, prev);
  return {
    pid: p.pid,
    comm: p.comm,
    ageSecs: Math.max(0, Math.round(uptimeSecs - p.startTicks / CLK_TCK)),
    cpuSecs: cpu === null ? null : Math.round(cpu * 10) / 10,
    state: p.state,
    rssMb: Math.round(p.rssKb / 1024),
  };
}

// Highest CPU over the window first (total CPU when there is no previous sample)
function rankByCpu(procs, prev, uptimeSecs, n) {
  const score = (p) => (prev ? (procCpuSecs(p, prev) ?? 0) : p.cpuTicks);
  return [...procs].sort((a, b) => score(b) - score(a)).slice(0, n).map((p) => topEntry(p, prev, uptimeSecs));
}

function isoAgeSecs(value, nowMs) {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? Math.max(0, Math.round((nowMs - at) / 1000)) : null;
}

/**
 * Per live chat: its row's facts, its background tasks and the commands its agent runs. The agent is
 * the topmost process whose cwd is the row's explicit `worktreePath`; a row without one is never
 * mapped onto the project root (that fallback made the T3 server look like an agent). Paths compare
 * in raw and canonical form. Processes that are ancestors of another live path's processes, the T3
 * server or the watchdog/system ancestors are never an agent. At the project root only a known
 * provider CLI can be mapped. The agent's descendants that started COMMAND_AFTER_SECS or more after
 * it are heartbeat commands; orphan verification separately receives the unfiltered descendant count.
 */
function buildChatsHealth(liveRows, threads, procs, prev, uptimeSecs, nowMs, options) {
  options = options ?? {};
  const protectedSystemPids = options.protectedSystemPids ?? new Set();
  const cmdlineByPid = options.cmdlineByPid ?? new Map();
  const projectWorkdir = typeof options.projectWorkdir === "string" && options.projectWorkdir ? options.projectWorkdir : null;
  const pathCanonicalizer =
    options.pathCanonicalizer ?? createPathCanonicalizer(options.homeDir ?? HOME, options.extraRetiredPrefixes ?? [], options.pathCache ?? new Map());
  const worktreePathOf = (row) => (typeof row.worktreePath === "string" && row.worktreePath ? row.worktreePath : "");
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const hasUnmappedRetiredMountProc = procs.some(
    (p) =>
      !protectedSystemPids.has(p.pid) &&
      typeof p.cwd === "string" &&
      p.cwd.startsWith("/var/lib/ascii-lazy/retired/") &&
      pathCanonicalizer.normalize(p.cwd).startsWith("/var/lib/ascii-lazy/retired/"),
  );
  const children = new Map();
  for (const p of procs) {
    if (p.ppid === p.pid) continue;
    const list = children.get(p.ppid);
    if (list) list.push(p);
    else children.set(p.ppid, [p]);
  }
  const rowsByPath = new Map();
  for (const r of liveRows) {
    const path = worktreePathOf(r);
    if (!path) continue;
    const key = pathCanonicalizer.canonical(path);
    rowsByPath.set(key, (rowsByPath.get(key) ?? 0) + 1);
  }
  const nonArchivedRowsByPath = new Map();
  for (const row of threads) {
    if (row.archivedAt != null || row.deletedAt != null) continue;
    const path = worktreePathOf(row);
    if (!path) continue;
    const key = pathCanonicalizer.canonical(path);
    nonArchivedRowsByPath.set(key, (nonArchivedRowsByPath.get(key) ?? 0) + 1);
  }
  const notAgent = new Set(protectedSystemPids);
  const atPath = new Map();
  for (const p of procs) {
    if (!p.cwd) continue;
    const key = pathCanonicalizer.canonical(p.cwd);
    if (!rowsByPath.has(key)) continue;
    const list = atPath.get(key);
    if (list) list.push(p);
    else atPath.set(key, [p]);
    const seen = new Set([p.pid]);
    for (let q = byPid.get(p.ppid); q && !seen.has(q.pid); q = byPid.get(q.ppid)) {
      seen.add(q.pid);
      if (q.cwd && !pathCanonicalizer.same(q.cwd, p.cwd) && rowsByPath.has(pathCanonicalizer.canonical(q.cwd))) notAgent.add(q.pid);
    }
  }
  const descendants = (root) => {
    const out = [];
    const seen = new Set([root.pid]);
    const queue = [...(children.get(root.pid) ?? [])];
    while (queue.length > 0) {
      const p = queue.shift();
      if (seen.has(p.pid)) continue;
      seen.add(p.pid);
      out.push(p);
      queue.push(...(children.get(p.pid) ?? []));
    }
    return out;
  };
  const anyProcUnderPath = (path) =>
    Boolean(path) && procs.some((p) => !protectedSystemPids.has(p.pid) && p.cwd && pathCanonicalizer.atOrUnder(p.cwd, path));
  const otherProcUnderPath = (path, agentPid) => {
    const excluded = new Set(protectedSystemPids);
    excluded.add(agentPid);
    for (const pid of ancestorsOf(agentPid, byPid)) excluded.add(pid);
    return Boolean(path) && procs.some((p) => !excluded.has(p.pid) && p.cwd && pathCanonicalizer.atOrUnder(p.cwd, path));
  };
  const emptyProcFacts = () => ({
    processes: [],
    totalDescendants: null,
    anyProcUnderPath: false,
    otherProcUnderPath: false,
    hasUnmappedRetiredMountProc,
  });
  const commandsOf = (row) => {
    const path = worktreePathOf(row);
    if (!path) return { health: { unknown: "no-worktree" }, ...emptyProcFacts() };
    const key = pathCanonicalizer.canonical(path);
    const anyUnderPath = anyProcUnderPath(path);
    if ((rowsByPath.get(key) ?? 0) > 1) {
      return { health: { unknown: "shared-worktree" }, ...emptyProcFacts(), anyProcUnderPath: anyUnderPath };
    }
    const here = atPath.get(key) ?? [];
    if (here.length === 0) {
      return {
        health: { agentPid: null, agentComm: null, count: 0, dCount: 0, cpuSecs: prev ? 0 : null, top: [] },
        ...emptyProcFacts(),
        anyProcUnderPath: anyUnderPath,
      };
    }
    let candidates = here.filter((p) => {
      if (notAgent.has(p.pid)) return false;
      const parent = byPid.get(p.ppid);
      return !(parent?.cwd && pathCanonicalizer.same(parent.cwd, path) && !notAgent.has(parent.pid));
    });
    // The project root is also the server's natural cwd. Only a verified provider CLI may represent
    // a chat there; shells, supervisors, runtimes without a provider script, and T3 itself never can.
    if (projectWorkdir && pathCanonicalizer.same(path, projectWorkdir)) {
      candidates = candidates.filter((p) => isProviderAgentCli(p.comm, cmdlineByPid.get(p.pid) ?? null));
    }
    if (candidates.length !== 1) {
      return {
        health: { unknown: candidates.length === 0 ? "ambiguous-agent" : "several-agents" },
        ...emptyProcFacts(),
        anyProcUnderPath: anyUnderPath,
      };
    }
    const agent = candidates[0];
    const allDescendants = descendants(agent);
    const commands = allDescendants.filter((p) => p.startTicks - agent.startTicks >= COMMAND_AFTER_SECS * CLK_TCK);
    const cpu = prev ? commands.reduce((sum, p) => sum + (procCpuSecs(p, prev) ?? 0), 0) : null;
    return {
      health: {
        agentPid: agent.pid,
        agentComm: agent.comm,
        count: commands.length,
        dCount: commands.filter((p) => p.state === "D").length,
        cpuSecs: cpu === null ? null : Math.round(cpu * 10) / 10,
        top: rankByCpu(commands, prev, uptimeSecs, HEALTH_TOP),
      },
      processes: commands,
      totalDescendants: allDescendants.length,
      anyProcUnderPath: anyUnderPath,
      otherProcUnderPath: otherProcUnderPath(path, agent.pid),
      hasUnmappedRetiredMountProc,
    };
  };
  const threadById = new Map(threads.map((t) => [String(t.id ?? ""), t]));
  const taskOf = (task) => {
    const childThreadId = typeof task.childThreadId === "string" ? task.childThreadId : null;
    const child = childThreadId ? threadById.get(childThreadId) : undefined;
    return {
      id: String(task.taskId ?? "").slice(0, 24),
      kind: typeof task.kind === "string" ? task.kind : null,
      awaited: task.awaited === true,
      childThreadId,
      child: child
        ? {
            status: child.status ?? null,
            activeRun: child.activeRunId != null,
            activityRunStatus: child.activityRunStatus ?? null,
            updatedAgeSecs: isoAgeSecs(child.updatedAt, nowMs),
          }
        : null,
    };
  };
  const commandProcesses = new Map();
  const chats = liveRows.slice(0, HEALTH_MAX_CHATS).map((r) => {
    const commandInfo = commandsOf(r);
    if (commandInfo.processes.length > 0) commandProcesses.set(String(r.id ?? ""), commandInfo.processes);
    const heartbeatTasks = heartbeatBackgroundTasks(r);
    return {
      threadId: r.id,
      subagent: r.lineage?.relationshipToParent === "subagent",
      status: r.status ?? null,
      activityRunStatus: r.activityRunStatus ?? null,
      updatedAgeSecs: isoAgeSecs(r.updatedAt, nowMs),
      itemCount: typeof r.itemCount === "number" ? r.itemCount : null,
      blockedOnThreadWait: r.blockedOnThreadWait === true,
      tasks: heartbeatTasks.slice(0, HEALTH_MAX_TASKS).map(taskOf),
      commands: commandInfo.health,
      totalDescendants: commandInfo.totalDescendants,
      anyProcUnderPath: commandInfo.anyProcUnderPath,
      otherProcUnderPath: commandInfo.otherProcUnderPath,
      hasUnmappedRetiredMountProc: commandInfo.hasUnmappedRetiredMountProc,
      sharedNonArchivedWorktree: Boolean(worktreePathOf(r)) && (nonArchivedRowsByPath.get(pathCanonicalizer.canonical(worktreePathOf(r))) ?? 0) > 1,
    };
  });
  return { chats, chatsOmitted: Math.max(0, liveRows.length - chats.length), commandProcesses };
}

function topProcesses(procs, prev, uptimeSecs, n) {
  return rankByCpu(procs, prev, uptimeSecs, n);
}

function cpuSampleOf(procs, atMs) {
  return { atMs, byKey: new Map(procs.map((p) => [procKey(p), p.cpuTicks])) };
}

// Async reads only: under memory pressure a /proc read can block, and the tick must keep running
async function readProcs() {
  const uptimeSecs = Number((await readFile("/proc/uptime", "utf8")).trim().split(/\s+/)[0]);
  const procs = [];
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let p = null;
    try {
      p = parseProcStat(await readFile(`/proc/${name}/stat`, "utf8"));
    } catch {
      continue; // exited
    }
    if (!p) continue;
    try {
      p.cwd = await readlink(`/proc/${name}/cwd`);
    } catch {
      p.cwd = null; // not ours, or exited
    }
    procs.push(p);
  }
  return { uptimeSecs, procs };
}

// Read only for the few processes reported: `cmdline` takes the target's memory lock
async function readCommandLine(pid, comm) {
  try {
    const raw = (await readFile(`/proc/${pid}/cmdline`, "utf8")).replaceAll("\0", " ").trim();
    return redactCommand(raw || `[${comm}]`);
  } catch {
    return redactCommand(`[${comm}]`);
  }
}

async function readVmFacts() {
  const mem = readMemInfo();
  const load1 = readLoadAvg();
  let io = null;
  try {
    io = parsePressure(await readFile(USE_CGROUP && existsSync(`${CGROUP_DIR}/io.pressure`) ? `${CGROUP_DIR}/io.pressure` : "/proc/pressure/io", "utf8"));
  } catch {
    // no PSI on this kernel
  }
  return {
    cpus: CPU_COUNT,
    load1PerCpu: load1 === null || CPU_COUNT <= 0 ? null : Math.round((load1 / CPU_COUNT) * 100) / 100,
    memAvailPct: mem && mem.totalKb > 0 ? Math.round((mem.availableKb / mem.totalKb) * 1000) / 10 : null,
    io,
  };
}

// `shell` null: T3's shell is unavailable, so VM facts and the top processes VM-wide instead of chats
async function collectHealth(shell, nowMs) {
  const vm = await readVmFacts();
  const { uptimeSecs, procs } = await readProcs();
  const prev = procSample && nowMs - procSample.atMs <= CPU_WINDOW_MAX_MS ? procSample : null;
  procSample = cpuSampleOf(procs, nowMs);
  const windowSecs = prev ? Math.round((nowMs - prev.atMs) / 1000) : null;
  if (!shell) {
    const top = topProcesses(procs, prev, uptimeSecs, HEALTH_TOP);
    for (const t of top) t.cmd = await readCommandLine(t.pid, t.comm);
    return { v: 1, windowSecs, vm, top };
  }
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  let retiredHomePrefixes = [];
  try {
    retiredHomePrefixes = retiredHomePrefixesFromMountinfo(await readFile("/proc/self/mountinfo", "utf8"));
  } catch {
    retiredHomePrefixes = [];
  }
  const pathCanonicalizer = createPathCanonicalizer(HOME, retiredHomePrefixes);
  const rowWorktreePaths = [...shell.liveRows, ...shell.threads].map((row) =>
    typeof row.worktreePath === "string" && row.worktreePath ? row.worktreePath : null,
  );
  await pathCanonicalizer.prime([config.projectWorkdir || null, ...rowWorktreePaths, ...procs.map((p) => p.cwd)]);
  const t3ServerPids = await identifyT3ServerPids(procs);
  const systemPids = pidsWithAncestors(new Set([...t3ServerPids, process.pid]), byPid);
  const agentCmdlines = await readAgentCandidateCmdlines(shell.liveRows, procs, systemPids, pathCanonicalizer);
  const { chats, chatsOmitted, commandProcesses } = buildChatsHealth(shell.liveRows, shell.threads, procs, prev, uptimeSecs, nowMs, {
    projectWorkdir: config.projectWorkdir || null,
    protectedSystemPids: systemPids,
    cmdlineByPid: agentCmdlines,
    pathCanonicalizer,
  });
  for (const chat of chats) {
    for (const t of chat.commands.top ?? []) t.cmd = await readCommandLine(t.pid, t.comm);
  }
  const orphanScanChats = chats.map((chat) => ({
    ...chat,
    agentCmdline: "unknown" in chat.commands || chat.commands.agentPid === null ? null : (agentCmdlines.get(chat.commands.agentPid) ?? null),
  }));
  orphanCommandScanState = updateOrphanCommandScan(orphanCommandScanState ?? createOrphanCommandScanState(), {
    liveRows: shell.liveRows,
    threads: shell.threads,
    chats: orphanScanChats,
    nowMs,
  });
  maybeKillRunaway(shell, chats, commandProcesses, vm, procs, nowMs, systemPids, agentCmdlines);
  return { v: 1, windowSecs, vm, chats, ...(chatsOmitted > 0 ? { chatsOmitted } : {}) };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The heartbeat, at most once per HEARTBEAT_EVERY_MS and never awaited by the tick. Health facts are
 * best effort: a failed or slow collection sends the heartbeat without them, and a collection still
 * pending (a hung /proc read) is not started again until it settles.
 */
function maybeSendHeartbeat(now, shell) {
  if (now - lastHeartbeatAt < HEARTBEAT_EVERY_MS) return;
  lastHeartbeatAt = now;
  const base = shell
    ? { activeThreads: shell.activeTopLevelCount, liveAgents: shell.liveAgentCount, cpuLoad: Number(cpuLoad.toFixed(2)) }
    : { shellUnavailable: true, cpuLoad: Number(cpuLoad.toFixed(2)) };
  void (async () => {
    let health = null;
    if (!healthCollection) {
      const run = Promise.resolve().then(() => collectHealth(shell, now));
      healthCollection = run;
      const clear = () => {
        if (healthCollection === run) healthCollection = null;
      };
      run.then(clear, clear);
      try {
        health = await withTimeout(run, HEALTH_TIMEOUT_MS);
      } catch (err) {
        logThrottled("health", "health facts unavailable:", err?.message ?? String(err));
      }
    }
    await notifySentinel("heartbeat", health ? { ...base, health } : base);
  })().catch(() => {});
}

async function inspectShell(nowMs = Date.now()) {
  const res = await fetch(`${T3_ORIGIN}/api/orchestration/shell`, {
    headers: {
      authorization: `Bearer ${config.t3Token}`,
      "x-t3-orchestration-protocol": "2",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`shell HTTP ${res.status}`);
  const body = await res.json();
  const threads = Array.isArray(body.threads) ? body.threads : [];

  const includeSettled = config.deleteWhen === "archived-or-settled";
  const activeTopLevel = threads.filter((t) => {
    if (t.lineage?.relationshipToParent === "subagent") return false;
    if (t.archivedAt != null || t.deletedAt != null) return false;
    if (includeSettled && isThreadSettled(t)) return false;
    return true;
  });

  const threadById = new Map(threads.map((t) => [String(t.id ?? ""), t]));
  const running = isLiveThreadRow;
  const liveAgents = threads.filter((t) => {
    const ctx = { threadById, nowMs, visited: new Set([String(t.id ?? "")]) };
    return hasPendingBackgroundWork(t, ctx) || (running(t) && !waitsOnPerson(t));
  });

  const waitingOnPerson = threads.filter((t) => running(t) && waitsOnPerson(t));
  return {
    activeTopLevelCount: activeTopLevel.length,
    liveAgentCount: liveAgents.length,
    waitingOnPersonCount: waitingOnPerson.length,
    threads,
    liveRows: liveAgents,
  };
}

function checkGitDirty() {
  return new Promise((resolve) => {
    const dir = config.projectWorkdir;
    if (!dir || !existsSync(join(dir, ".git"))) return resolve({ dirty: false, unpushed: false });
    execFile("git", ["-C", dir, "status", "--porcelain"], { timeout: 5_000 }, (err, stdout) => {
      const dirty = !err && stdout.trim().length > 0;
      execFile("git", ["-C", dir, "log", "@{u}..", "--oneline"], { timeout: 5_000 }, (err2, stdout2) => {
        const unpushed = !err2 && stdout2.trim().length > 0;
        resolve({ dirty, unpushed });
      });
    });
  });
}

function agentWorkTransition(prevEffectiveLiveIds, liveRowIds, effectiveLiveIds, waitingOnPersonCount) {
  const finished =
    prevEffectiveLiveIds.size > 0 &&
    effectiveLiveIds.size === 0 &&
    [...prevEffectiveLiveIds].some((id) => !liveRowIds.has(id));
  return {
    notification: finished ? (waitingOnPersonCount > 0 ? "needs-input" : "agent-done") : null,
    nextEffectiveLiveIds: effectiveLiveIds,
  };
}

async function notifySentinel(event, detail = {}, answer = null) {
  if (!config.callbackUrl || !config.watchdogSecret) return false;
  try {
    const res = await fetch(config.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.watchdogSecret}`,
      },
      body: JSON.stringify({
        slot: config.slot,
        sandboxId: config.sandboxId,
        event,
        detail,
        at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (answer) {
      try {
        answer.body = await res.json();
      } catch {
        answer.body = null;
      }
    }
    return res.ok;
  } catch (err) {
    logThrottled(`callback:${event}`, `callback ${event} failed:`, err.message);
    return false;
  }
}

function stopSelfBackstop(reason) {
  if (!BOAT_BIN) {
    if (!warnedNoBackstop) {
      warnedNoBackstop = true;
      log(`no boat CLI on this host: cannot stop self (${reason}); the VM keeps running until sentinel stops it`);
    }
    return Promise.resolve();
  }
  logThrottled(`backstop:${reason}`, `backstop stopping self (${reason})`);
  return new Promise((resolve) => {
    execFile(BOAT_BIN, ["stop", "self"], { timeout: 60_000 }, (err) => {
      if (err) logThrottled("backstop-failed", "boat stop self failed:", err.message);
      resolve();
    });
  });
}

function idleBackstopDecision(ok, body, now, idleUnheldSince) {
  const value = body && typeof body === "object" ? body : null;
  const holdUntilMs = typeof value?.holdUntilMs === "number" ? Math.min(value.holdUntilMs, now + 15 * 60_000) : 0;
  const held = ok && value?.hold === true && holdUntilMs > now;
  if (held) return { held: true, stop: false, idleUnheldSince: null };
  const since = idleUnheldSince ?? now;
  return { held: false, stop: !ok || now - since >= 60_000, idleUnheldSince: since };
}

async function tick() {
  const now = Date.now();
  if (now - lastTickAt > 30_000) {
    log("resumed after sleep gap, resetting idle timer");
    lastActivityAt = now;
    lastUsedAt = now;
    overloadedSince = null;
    procSample = null;
    orphanCommandScanState = createOrphanCommandScanState();
    runawayKillState = createRunawayKillState();
  }
  lastTickAt = now;

  // Check before touching T3's SQLite: memory/CPU pressure can make even local DB reads stall.
  await checkOverload(now);

  sampleCpu();
  const { personActed, sawCreatedEvent } = readDbActivity();
  if (sawCreatedEvent) markSawThread();
  if (personActed) {
    lastActivityAt = now;
    lastUsedAt = now;
  }

  let shell;
  try {
    shell = await inspectShell(now);
    shellFailingSince = null;
  } catch (err) {
    logThrottled("shell-unavailable", "t3 shell unavailable:", err.message);
    shellFailingSince ??= now;
    // An overloaded VM often freezes T3's SQLite: evaluate memory/load/OOM pressure before returning.
    await checkOverload(now);
    // A saturated VM times this fetch out: keep the heartbeat going, with VM facts instead of chats
    maybeSendHeartbeat(now, null);
    // Billing backstop: if T3 server stays unreachable/incompatible for 20m, stop self
    if (now - shellFailingSince >= MAX_SHELL_FAIL_MS) {
      await notifySentinel("idle", { reason: "t3-unreachable" });
      await stopSelfBackstop("t3-unreachable");
    }
    return;
  }

  await checkOverload(now);

  if (shell.activeTopLevelCount > 0) {
    markSawThread();
    allArchivedSince = null;
  }

  // Periodic heartbeat so sentinel knows VM is healthy and alive
  maybeSendHeartbeat(now, shell);

  const orphanFilter = filterVerifiedOrphans(shell.liveRows, orphanCommandScanState?.verified ?? new Map());
  for (const threadId of orphanFilter.revokedThreadIds) {
    orphanCommandScanState?.verified.delete(threadId);
    orphanCommandScanState?.scans.delete(threadId);
  }
  const ignoredOrphanThreads = orphanFilter.ignoredThreadIds;
  const effectiveLiveRows = orphanFilter.effectiveLiveRows;
  const workingNow = effectiveLiveRows.length > 0;
  const liveRowIds = new Set(shell.liveRows.map((row) => String(row.id ?? "")));
  const effectiveLiveIds = new Set(effectiveLiveRows.map((row) => String(row.id ?? "")));
  const agentWork = agentWorkTransition(prevEffectiveLiveIds, liveRowIds, effectiveLiveIds, shell.waitingOnPersonCount);
  if (agentWork.notification) {
    void notifySentinel(agentWork.notification, { waitingOnPerson: shell.waitingOnPersonCount });
  }
  prevEffectiveLiveIds = agentWork.nextEffectiveLiveIds;

  // 1. All chats archived/deleted -> keep notifying sentinel every tick until VM is deleted/stopped
  if (everHadTopLevelThread && shell.activeTopLevelCount === 0 && shell.liveAgentCount === 0) {
    if (allArchivedSince === null) {
      allArchivedSince = now;
      log(`all chats archived/deleted; waiting ${config.archiveGraceSecs}s grace`);
    }
    if (now - allArchivedSince >= config.archiveGraceSecs * 1000) {
      const git = await checkGitDirty();
      const ok = await notifySentinel("all-archived", git);
      // If sentinel is unreachable past sleepAfterSecs, fall back to stopping self so VM never bills forever
      if (!ok && now - allArchivedSince >= config.sleepAfterSecs * 1000) {
        await stopSelfBackstop("all-archived-sentinel-unreachable");
      }
    }
    return;
  }

  // 2. Idle check -> ask sentinel to stop VM (with local backstop if sentinel is unreachable)
  const cpuBusy = cpuLoad > CPU_BUSY_CORES && now - lastUsedAt < CPU_HOLD_MS;
  if (workingNow || cpuBusy) {
    lastActivityAt = now;
    return;
  }

  const idleSecs = (now - lastActivityAt) / 1000;
  if (idleSecs >= config.sleepAfterSecs) {
    logThrottled("idle", `idle for ${Math.round(idleSecs)}s -> requesting sentinel to stop VM`);
    const answer = {};
    const ok = await notifySentinel(
      "idle",
      { idleSecs: Math.round(idleSecs), ...(ignoredOrphanThreads.length > 0 ? { ignoredOrphanThreads } : {}) },
      answer,
    );
    const decision = idleBackstopDecision(ok, answer.body, now, idleUnheldSince);
    idleUnheldSince = decision.idleUnheldSince;
    // If sentinel doesn't stop us within 60s after the hold ends (or is unreachable), stop self as safety net
    if (decision.stop) {
      await stopSelfBackstop("idle-backstop");
    }
  } else {
    idleUnheldSince = null;
  }
}

log(`started for slot=${config.slot} sandbox=${config.sandboxId} sleep=${config.sleepAfterSecs}s archiveGrace=${config.archiveGraceSecs}s deleteWhen=${config.deleteWhen}`);
setInterval(() => {
  void tick();
}, TICK_MS);
void tick();
