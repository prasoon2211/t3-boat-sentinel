import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const SCRIPT = readFileSync(join(import.meta.dir, "..", "scripts", "provision-base.sh"), "utf8");

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

/** `set -Eeuo pipefail`, the ERR trap and the path variables: the script up to its first `mkdir`. */
const preamble = SCRIPT.slice(SCRIPT.indexOf("set -Eeuo pipefail"), SCRIPT.indexOf('mkdir -p "$sentinel_dir"'));
/** The T3 install/update step, from `restart_t3=0` up to `wait_for_t3`. */
const versionStep = SCRIPT.slice(SCRIPT.indexOf("restart_t3=0"), SCRIPT.indexOf("wait_for_t3() {"));

const UPDATE_ERROR = "[19:59:10.224] ERROR (#2): CliUpdateError: Could not list t3 releases.";

/** A fake `t3` in `~/.local/bin`: `update` fails with the production error; `--version` exits with `versionExit`. */
function fakeHome(opts: { versionExit?: number; updateOk?: boolean } = {}): string {
  const home = mkdtempSync(join(tmpdir(), "t3-provision-base-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  const t3 = join(home, ".local", "bin", "t3");
  writeFileSync(
    t3,
    [
      "#!/bin/sh",
      'case "$1" in',
      `  --version) [ -f "$HOME/updated" ] && echo "t3 v0.1.15" || echo "t3 v0.1.14"; exit ${opts.versionExit ?? 0} ;;`,
      opts.updateOk
        ? '  update) touch "$HOME/updated"; echo "updated"; exit 0 ;;'
        : `  update) echo "resolving newest release"; echo "${UPDATE_ERROR}"; exit 1 ;;`,
      "esac",
      "exit 2",
      "",
    ].join("\n"),
  );
  chmodSync(t3, 0o755);
  return home;
}

function fakeShm(): string {
  const shm = mkdtempSync(join(tmpdir(), "t3-provision-test-shm-"));
  cleanups.push(() => rmSync(shm, { recursive: true, force: true }));
  return shm;
}

/** Runs `body` after the real preamble, from a file so `$LINENO` counts lines of that file. */
function run(home: string, body: string, env: Record<string, string> = {}) {
  const file = join(home, "provision-snippet.sh");
  const source = `${preamble}mkdir -p "$sentinel_dir"\n${body}\n`;
  writeFileSync(file, source);
  const proc = Bun.spawnSync(["bash", file], {
    env: { ...process.env, HOME: home, T3_SENTINEL_SHM_DIR: fakeShm(), ...env },
  });
  return { source, exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

describe("provision-base.sh t3 update", () => {
  const step = `${versionStep}echo "restart=$restart_t3"`;

  test("a failed `t3 update` on a wake keeps the working t3 and shows the end of update.log", () => {
    const home = fakeHome();
    const r = run(home, step, { T3_VERSION: "latest", BAKE_CLEAN: "0" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("restart=0");
    expect(r.stderr).toContain("[provision] warning: t3 update failed; keeping t3 v0.1.14");
    expect(r.stderr).toContain(UPDATE_ERROR);
    expect(r.stderr).not.toContain("unexpected failure");
    expect(readFileSync(join(home, ".t3-sentinel", "update.log"), "utf8")).toContain(UPDATE_ERROR);
  });

  test("a bake fails loudly on a failed `t3 update`, with the end of update.log", () => {
    const home = fakeHome();
    const r = run(home, step, { T3_VERSION: "latest", BAKE_CLEAN: "1" });
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("[provision] t3 update failed; end of");
    expect(r.stderr).toContain(UPDATE_ERROR);
    expect(r.stderr).not.toContain("unexpected failure");
  });

  test("a wake fails when the update failed and the installed t3 no longer runs", () => {
    const home = fakeHome({ versionExit: 1 });
    const r = run(home, step, { T3_VERSION: "latest", BAKE_CLEAN: "0" });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("[provision] t3 update failed; end of");
    expect(r.stderr).toContain(UPDATE_ERROR);
  });

  test("a successful update to a new version restarts T3 quietly", () => {
    const home = fakeHome({ updateOk: true });
    const r = run(home, step, { T3_VERSION: "latest", BAKE_CLEAN: "0" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("restart=1");
    expect(r.stderr).toBe("");
  });

  test("T3_SKIP_LATEST_UPDATE=1 skips t3 update on snapshot VM boot, but never during a bake", () => {
    const home = fakeHome({ updateOk: false });
    const bootRes = run(home, step, { T3_VERSION: "latest", BAKE_CLEAN: "0", T3_SKIP_LATEST_UPDATE: "1" });
    expect(bootRes.exitCode).toBe(0);
    expect(bootRes.stdout.trim()).toBe("restart=0");
    expect(bootRes.stderr).toBe("");

    const bakeRes = run(home, step, { T3_VERSION: "latest", BAKE_CLEAN: "1", T3_SKIP_LATEST_UPDATE: "1" });
    expect(bakeRes.exitCode).toBe(1);
    expect(bakeRes.stderr).toContain("[provision] t3 update failed");
  });
});

describe("provision-base.sh ERR trap", () => {
  test("an unexpected failure prints its line, exit status and command to stderr", () => {
    const home = fakeHome();
    const r = run(home, 'cat "$HOME/no-such-file" >/dev/null 2>&1\necho unreachable');
    const line = r.source.split("\n").findIndex((l) => l.startsWith('cat "$HOME/no-such-file"')) + 1;
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe("");
    // bash re-prints the command (`>/dev/null` becomes `> /dev/null`), so only its start is compared
    expect(r.stderr.trim()).toStartWith(`[provision] unexpected failure (exit 1) at line ${line}: cat "$HOME/no-such-file"`);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
  });

  test("handled failures and failing command substitutions stay quiet; a failure inside a function reports once", () => {
    const home = fakeHome();
    const r = run(
      home,
      [
        "false || true",
        "if false; then :; fi",
        'x="$(false || true)"',
        "f() { false; echo f-continued; }",
        "if f; then :; fi",
        "g() { local v; v=\"$(exit 3)\"; echo never; }",
        "g",
      ].join("\n"),
    );
    const line = r.source.split("\n").findIndex((l) => l.startsWith("g() {")) + 1;
    expect(r.exitCode).toBe(3);
    expect(r.stdout.trim()).toBe("f-continued");
    expect(r.stderr.trim().split("\n")).toEqual([`[provision] unexpected failure (exit 3) at line ${line}: v="$(exit 3)"`]);
  });

  test("a multi-line command is reported by its first line only", () => {
    const home = fakeHome();
    const r = run(home, "bash -c 'exit 4\n# second line of a long inline script'");
    expect(r.exitCode).toBe(4);
    expect(r.stderr.trim()).toMatch(/^\[provision\] unexpected failure \(exit 4\) at line \d+: bash -c 'exit 4$/);
  });

  test("the whole script still parses", () => {
    const proc = Bun.spawnSync(["bash", "-n", join(import.meta.dir, "..", "scripts", "provision-base.sh")]);
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
  });
});

describe("provision-base.sh BAKE_FAST=1", () => {
  test("skips t3 serve and wipes userdata while keeping provider caches when T3 version already matches", () => {
    const home = fakeHome();
    const userdataDir = join(home, ".t3", "userdata");
    const cachesDir = join(home, ".t3", "caches");
    const syncCacheDir = join(home, ".t3-sentinel", "sync-cache");
    mkdirSync(userdataDir, { recursive: true });
    mkdirSync(cachesDir, { recursive: true });
    mkdirSync(join(syncCacheDir, "files"), { recursive: true });
    writeFileSync(join(userdataDir, "statev2.sqlite"), "stale-db");
    writeFileSync(join(userdataDir, "settings.json"), "{}");
    writeFileSync(join(cachesDir, "acp-auth-devin.json"), "secret");
    writeFileSync(join(cachesDir, "antigravity.json"), JSON.stringify({ installed: true }));
    writeFileSync(join(syncCacheDir, "root-hash"), "sync-cache-hash\n");
    writeFileSync(join(syncCacheDir, "materialize.sh"), "#!/bin/sh\nexit 0\n");
    const bashEnvDropin = join(home, ".config", "systemd", "user", "t3code.service.d", "bash-env.conf");
    mkdirSync(join(home, ".config", "systemd", "user", "t3code.service.d"), { recursive: true });
    writeFileSync(bashEnvDropin, "[Service]\nEnvironment=BASH_ENV=/home/user/.ci-cache/ci-cache-hook.sh\n");
    writeFileSync(join(home, ".bashrc"), "# t3-sentinel-bash-env START\nstale\n# t3-sentinel-bash-env END\n# user bashrc\n");
    writeFileSync(join(home, ".ci-cache.env"), "export TURBO_TOKEN=session\n");
    writeFileSync(join(home, ".ci-cache.env.lock"), "");
    writeFileSync(join(home, ".ci-cache.env.hook-backoff"), "123\n");
    mkdirSync(join(home, ".ci-cache"), { recursive: true });
    writeFileSync(join(home, ".ci-cache", "hook.log"), "redacted diagnostics\n");
    writeFileSync(join(home, ".ci-cache", "ci-cache-hook.sh"), "# hook\n");
    const supervisorScript = join(home, ".t3-sentinel", "t3-supervisor.sh");
    writeFileSync(supervisorScript, "#!/usr/bin/env bash\nexport BASH_ENV=/home/user/.ci-cache/ci-cache-hook.sh\n");

    // Run the full script in supervisor mode: if BAKE_FAST were bypassed, `t3 service install` or `wait_for_t3` would fail
    const proc = Bun.spawnSync(["bash", join(import.meta.dir, "..", "scripts", "provision-base.sh")], {
      env: {
        ...process.env,
        HOME: home,
        T3_SENTINEL_SUPERVISOR: "1",
        T3_SENTINEL_SHM_DIR: fakeShm(),
        BAKE_CLEAN: "1",
        BAKE_FAST: "1",
        T3_VERSION: "0.1.14",
        T3_CHANNEL: "stable",
      },
    });
    expect(proc.exitCode).toBe(0);
    const lastLine = proc.stdout.toString().trim().split("\n").at(-1) ?? "";
    expect(JSON.parse(lastLine)).toEqual({ t3Version: "t3 v0.1.14", cleaned: true, fast: true });
    expect(Bun.file(join(userdataDir, "statev2.sqlite")).size).toBe(0);
    expect(Bun.file(join(cachesDir, "acp-auth-devin.json")).size).toBe(0);
    expect(readFileSync(join(cachesDir, "antigravity.json"), "utf8")).toContain('"installed":true');
    expect(readFileSync(join(syncCacheDir, "root-hash"), "utf8")).toBe("sync-cache-hash\n");
    expect(existsSync(join(syncCacheDir, "materialize.sh"))).toBe(true);
    expect(existsSync(bashEnvDropin)).toBe(false);
    expect(readFileSync(join(home, ".bashrc"), "utf8")).toBe("# user bashrc\n");
    expect(existsSync(join(home, ".ci-cache.env"))).toBe(false);
    expect(existsSync(join(home, ".ci-cache.env.lock"))).toBe(false);
    expect(existsSync(join(home, ".ci-cache.env.hook-backoff"))).toBe(false);
    expect(existsSync(join(home, ".ci-cache", "hook.log"))).toBe(false);
    expect(readFileSync(join(home, ".ci-cache", "ci-cache-hook.sh"), "utf8")).toBe("# hook\n");
    const cleanedSupervisor = readFileSync(supervisorScript, "utf8");
    expect(cleanedSupervisor).not.toContain("export BASH_ENV=");
    expect(cleanedSupervisor).toContain("unset BASH_ENV");
  });
});

describe("provision-base.sh BAKE_CLEAN serverConfig capture", () => {
  function bakeHome(mode: "ok" | "rpc-failure", port: number): string {
    const home = fakeHome({ updateOk: true });
    const token = "bake-smoke-token-secret";
    writeFileSync(
      join(home, "mock-t3-server.mjs"),
      `let bearer = "";
const mode = ${JSON.stringify(mode)};
const descriptor = {
  environmentId: "bake-env",
  label: "Bake",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.1.16",
  orchestrationProtocolVersion: 2,
  capabilities: { repositoryIdentity: true },
};
Bun.serve({
  port: ${port},
  hostname: "127.0.0.1",
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/ws" && server.upgrade(req)) return undefined;
    if (url.pathname === "/.well-known/t3/environment") return Response.json(descriptor);
    if (url.pathname === "/api/auth/session") return Response.json({ authenticated: true });
    if (url.pathname === "/api/auth/websocket-ticket/rpc" && req.method === "POST") {
      bearer = req.headers.get("authorization") || "";
      return Response.json({ ticket: "ticket" });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    message(ws, raw) {
      for (const frame of Array.isArray(JSON.parse(String(raw))) ? JSON.parse(String(raw)) : [JSON.parse(String(raw))]) {
        if (frame._tag === "Ping") {
          ws.send(JSON.stringify({ _tag: "Pong" }));
          continue;
        }
        if (frame._tag !== "Request" || frame.tag !== "server.getConfig") continue;
        const value = {
          environment: descriptor,
          auth: { bakeOnly: true },
          cwd: "/home/user",
          providers: [{ instanceId: "antigravity", driver: "antigravity", enabled: true, installed: true }],
          settings: {
            providerInstances: { antigravity: { driver: "antigravity", enabled: true } },
            projectSettingsOverrides: { bakeProject: { defaultAutoPull: true } },
            projectScriptOverrides: { bakeProject: [] },
            projectAutoPullOverrides: { bakeProject: true },
            projectAgentBrowserAccessOverrides: { bakeProject: true },
            leakedSmokeToken: bearer.replace("Bearer ", ""),
          },
        };
        const exit = mode === "ok"
          ? { _tag: "Success", value }
          : { _tag: "Failure", cause: [{ _tag: "Die", defect: "mock server.getConfig failure" }] };
        ws.send(JSON.stringify({ _tag: "Exit", requestId: frame.id, exit }));
      }
    },
  },
});
`,
    );
    const t3 = join(home, ".local", "bin", "t3");
    writeFileSync(
      t3,
      [
        "#!/bin/sh",
        'case "$1" in',
        '  --version) echo "t3 v0.1.16"; exit 0 ;;',
        `  auth) echo "${token}"; exit 0 ;;`,
        '  serve) exec "$TEST_BUN" "$HOME/mock-t3-server.mjs" ;;',
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(t3, 0o755);
    return home;
  }

  function runBake(home: string, port: number) {
    const scriptCopy = join(home, "provision-base-test.sh");
    writeFileSync(scriptCopy, SCRIPT.replaceAll("3773", String(port)));
    return Bun.spawnSync(["bash", scriptCopy], {
      env: {
        ...process.env,
        HOME: home,
        TEST_BUN: process.execPath,
        T3_SENTINEL_SUPERVISOR: "1",
        T3_SENTINEL_SHM_DIR: fakeShm(),
        BAKE_CLEAN: "1",
        T3_VERSION: "0.1.16",
        T3_CHANNEL: "stable",
      },
    });
  }

  function freePort(): number {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    const port = probe.port!;
    probe.stop(true);
    return port;
  }

  test("captures server.getConfig, strips bake-only and auth fields, and never leaks the smoke token", () => {
    const port = freePort();
    const home = bakeHome("ok", port);
    const proc = runBake(home, port);
    expect(proc.stderr.toString()).toContain("captured server.getConfig template");
    expect(proc.exitCode).toBe(0);
    const lastLine = proc.stdout.toString().trim().split("\n").at(-1) ?? "";
    const out = JSON.parse(lastLine) as { serverConfig?: Record<string, unknown> };
    expect(out.serverConfig).toBeTruthy();
    expect(out.serverConfig?.environment).toBeUndefined();
    expect(out.serverConfig?.auth).toBeUndefined();
    expect(out.serverConfig?.cwd).toBe("/home/user");
    const settings = out.serverConfig?.settings as Record<string, unknown>;
    expect(settings.providerInstances).toEqual({ antigravity: { driver: "antigravity", enabled: true } });
    expect(settings.projectSettingsOverrides).toBeUndefined();
    expect(settings.projectScriptOverrides).toBeUndefined();
    expect(settings.projectAutoPullOverrides).toBeUndefined();
    expect(settings.projectAgentBrowserAccessOverrides).toBeUndefined();
    expect(lastLine).not.toContain("bake-smoke-token-secret");
    expect(existsSync(join(home, ".t3-sentinel", "bake-server-config.json"))).toBe(false);
  }, 20_000);

  test("degrades gracefully when server.getConfig fails", () => {
    const port = freePort();
    const home = bakeHome("rpc-failure", port);
    const proc = runBake(home, port);
    expect(proc.exitCode).toBe(0);
    expect(proc.stderr.toString()).toContain("server.getConfig capture unavailable");
    const lastLine = proc.stdout.toString().trim().split("\n").at(-1) ?? "";
    const out = JSON.parse(lastLine) as { serverConfig?: unknown; cleaned?: boolean };
    expect(out.cleaned).toBe(true);
    expect(out.serverConfig).toBeUndefined();
  }, 20_000);
});

describe("provision-base.sh supervisor BASH_ENV", () => {
  const supervisorHelpers = SCRIPT.slice(SCRIPT.indexOf("# --- Supervisor mode helpers"), SCRIPT.indexOf("restart_t3=0"));
  const hook = "/home/user/.ci-cache/ci-cache-hook.sh";

  function writeSupervisor(home: string, env: Record<string, string>) {
    return run(home, `supervisor_mode=1\n${supervisorHelpers}\nwrite_supervisor t3 "$userdata_dir/logs/boot-service.log" "$t3" serve`, env);
  }

  function fakeT3Serve(home: string) {
    const t3 = join(home, ".local", "bin", "t3");
    writeFileSync(
      t3,
      [
        "#!/bin/sh",
        'if [ "$1" = "serve" ]; then',
        '  printf "%s\\n" "$$" >"$HOME/child.pid"',
        '  env | grep "^BASH_ENV=" >"$HOME/child.env" || true',
        "  exec sleep 30",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(t3, 0o755);
  }

  test("embeds export BASH_ENV when configured and an explicit unset when absent", () => {
    const home = fakeHome();
    const configured = writeSupervisor(home, { T3_BASH_ENV: hook });
    expect(configured.exitCode).toBe(0);
    expect(readFileSync(join(home, ".t3-sentinel", "t3-supervisor.sh"), "utf8")).toContain(`export BASH_ENV=${hook}\n`);

    const absent = writeSupervisor(home, { T3_BASH_ENV: "", BASH_ENV: "/missing-hook.sh" });
    expect(absent.exitCode).toBe(0);
    const script = readFileSync(join(home, ".t3-sentinel", "t3-supervisor.sh"), "utf8");
    expect(script).not.toContain("export BASH_ENV=");
    expect(script).toContain("unset BASH_ENV\n");
  });

  test("a supervisor child inherits the configured BASH_ENV and no stale one when absent", () => {
    const home = fakeHome();
    fakeT3Serve(home);
    const body = `supervisor_mode=1
${supervisorHelpers}
trap 'sup_stop t3 2>/dev/null || true' EXIT
t3_service_install
sup_start t3
for _ in $(seq 1 50); do [ -f "$HOME/child.env" ] && break; sleep 0.1; done
sup_stop t3
cat "$HOME/child.env" 2>/dev/null || true
`;
    const configured = run(home, body, { T3_BASH_ENV: hook });
    expect(configured.exitCode).toBe(0);
    expect(configured.stdout.trim()).toBe(`BASH_ENV=${hook}`);

    rmSync(join(home, "child.env"), { force: true });
    const absent = run(home, body, { T3_BASH_ENV: "", BASH_ENV: "/missing-hook.sh" });
    expect(absent.exitCode).toBe(0);
    expect(absent.stdout).toBe("");
  });

  test("changing the generated script restarts the supervisor parent, not only its child", () => {
    const home = fakeHome();
    fakeT3Serve(home);
    const body = `supervisor_mode=1
${supervisorHelpers}
trap 'sup_stop t3 2>/dev/null || true' EXIT
t3_service_install
sup_start t3
for _ in $(seq 1 50); do [ -s "$HOME/child.pid" ] && break; sleep 0.1; done
T3_BASH_ENV=''
t3_service_install
oldpid=$(cat "$HOME/child.pid")
t3_service_restart
restarted=0
for _ in $(seq 1 50); do
  newpid=$(cat "$HOME/child.pid" 2>/dev/null || true)
  if [ -n "$newpid" ] && [ "$newpid" != "$oldpid" ]; then restarted=1; break; fi
  sleep 0.1
done
sup_stop t3
printf 'child-restarted=%s\\n' "$restarted"
printf 'bash-env-lines=%s\\n' "$(wc -l < "$HOME/child.env")"
`;
    const r = run(home, body, { T3_BASH_ENV: hook });
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim().split("\n")).toEqual(["child-restarted=1", "bash-env-lines=0"]);
  });
});

describe("provision-base.sh BASH_ENV drop-in", () => {
  const bashrcHelpers = SCRIPT.slice(SCRIPT.indexOf("bash_env_bashrc_block()"), SCRIPT.indexOf("# Installs provider runtimes"));
  const bashEnvStep = SCRIPT.slice(
    SCRIPT.indexOf("# Optional per-project BASH_ENV"),
    SCRIPT.indexOf('if [ -n "${T3_PREVIEW_ALLOWED_HOSTS:-}" ]; then'),
  );
  const hook = "/home/user/.ci-cache/ci-cache-hook.sh";
  const dropinText = `[Service]\nEnvironment=BASH_ENV=${hook}\n`;

  function runBashEnv(home: string, env: Record<string, string> = {}, supervisorMode = "0", shellPrelude = "") {
    return run(home, `${bashrcHelpers}
supervisor_mode=${supervisorMode}\nrestart_t3=0\n${shellPrelude}\n${bashEnvStep}\necho "restart=$restart_t3"`, { T3_BASH_ENV: "", ...env });
  }

  function bashWithSocketInput(home: string, bashEnv: string, interactive: boolean) {
    const python = String.raw`
import json, os, socket, subprocess, sys
home, bash_env, interactive = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
a, b = socket.socketpair()
env = os.environ.copy()
env.update({"HOME": home, "BASH_ENV": bash_env, "SHLVL": "0"})
env.pop("T3_BASH_ENV_MARKER", None)
cmd = 'printf "%s" "' + chr(36) + '{T3_BASH_ENV_MARKER:-missing}"'
argv = ["bash", "-ic" if interactive else "-c", cmd]
proc = subprocess.run(argv, stdin=b, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, close_fds=True)
a.close()
b.close()
print(json.dumps({"stdout": proc.stdout.decode(), "stderr": proc.stderr.decode(), "exitCode": proc.returncode}))
`;
    const proc = Bun.spawnSync(["python3", "-c", python, home, bashEnv, interactive ? "1" : "0"]);
    expect(proc.exitCode).toBe(0);
    return JSON.parse(proc.stdout.toString()) as { stdout: string; stderr: string; exitCode: number };
  }

  test("writes the t3code drop-in only when its content changes", () => {
    const home = fakeHome();
    const first = runBashEnv(home, { T3_BASH_ENV: hook });
    expect(first.exitCode).toBe(0);
    expect(first.stdout.trim()).toBe("restart=1");
    const dropin = join(home, ".config", "systemd", "user", "t3code.service.d", "bash-env.conf");
    expect(readFileSync(dropin, "utf8")).toBe(dropinText);

    const unchanged = runBashEnv(home, { T3_BASH_ENV: hook });
    expect(unchanged.exitCode).toBe(0);
    expect(unchanged.stdout.trim()).toBe("restart=0");
    expect(readFileSync(dropin, "utf8")).toBe(dropinText);
  });

  test("removes the drop-in when bashEnv is absent and does not restart when nothing changed", () => {
    const home = fakeHome();
    const dropin = join(home, ".config", "systemd", "user", "t3code.service.d", "bash-env.conf");
    mkdirSync(join(home, ".config", "systemd", "user", "t3code.service.d"), { recursive: true });
    writeFileSync(dropin, dropinText);

    const removed = runBashEnv(home);
    expect(removed.exitCode).toBe(0);
    expect(removed.stdout.trim()).toBe("restart=1");
    expect(existsSync(dropin)).toBe(false);

    const alreadyAbsent = runBashEnv(home);
    expect(alreadyAbsent.exitCode).toBe(0);
    expect(alreadyAbsent.stdout.trim()).toBe("restart=0");
    expect(existsSync(dropin)).toBe(false);
  });

  test("writes the managed bootstrap at the top of .bashrc before any return", () => {
    const home = fakeHome();
    const bashrc = join(home, ".bashrc");
    const original = "# Boat ascii block\necho interactive-only\ncase $- in\n  *i*) ;;\n  *) return;;\nesac\n";
    writeFileSync(bashrc, original);

    const r = runBashEnv(home, { T3_BASH_ENV: hook });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("restart=1");
    const text = readFileSync(bashrc, "utf8");
    expect(text.startsWith("# t3-sentinel-bash-env START\n")).toBe(true);
    expect(text.indexOf("# t3-sentinel-bash-env START")).toBeLessThan(text.indexOf("*) return;;"));
    expect(text).toContain('if [[ $- != *i* && -n ${BASH_ENV:-} && -r "$BASH_ENV" ]]; then\n  . "$BASH_ENV"\nfi');
    expect(text.endsWith(original)).toBe(true);
  });

  test("writes the .bashrc bootstrap in supervisor mode without a systemd drop-in", () => {
    const home = fakeHome();
    const r = runBashEnv(home, { T3_BASH_ENV: hook }, "1");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("restart=0");
    expect(readFileSync(join(home, ".bashrc"), "utf8")).toContain("# t3-sentinel-bash-env START");
    expect(existsSync(join(home, ".config", "systemd", "user", "t3code.service.d", "bash-env.conf"))).toBe(false);
  });

  test("a changed supervisor script marks T3 for restart in the provisioning flow", () => {
    const home = fakeHome();
    const r = runBashEnv(home, { T3_BASH_ENV: hook }, "1", "t3_supervisor_script_changed=1");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("restart=1");
  });

  test("does not duplicate or rewrite an unchanged managed bootstrap", () => {
    const home = fakeHome();
    const bashrc = join(home, ".bashrc");
    writeFileSync(bashrc, "# user bashrc\n");

    expect(runBashEnv(home, { T3_BASH_ENV: hook }).exitCode).toBe(0);
    const first = readFileSync(bashrc, "utf8");
    expect(runBashEnv(home, { T3_BASH_ENV: hook }).exitCode).toBe(0);
    expect(readFileSync(bashrc, "utf8")).toBe(first);
    expect(first.match(/^# t3-sentinel-bash-env START$/gm)).toHaveLength(1);
  });

  test("replaces a stale managed bootstrap instead of duplicating it", () => {
    const home = fakeHome();
    const bashrc = join(home, ".bashrc");
    writeFileSync(bashrc, "# user bashrc\n# t3-sentinel-bash-env START\nstale\n# t3-sentinel-bash-env END\n");

    expect(runBashEnv(home, { T3_BASH_ENV: hook }).exitCode).toBe(0);
    const text = readFileSync(bashrc, "utf8");
    expect(text.startsWith("# t3-sentinel-bash-env START\n")).toBe(true);
    expect(text.match(/^# t3-sentinel-bash-env START$/gm)).toHaveLength(1);
    expect(text).not.toContain("stale");
    expect(text).toContain("# user bashrc\n");
  });

  test("removes the managed bootstrap when bashEnv is absent", () => {
    const home = fakeHome();
    const bashrc = join(home, ".bashrc");
    const original = "# user bashrc\ncase $- in\n  *i*) ;;\n  *) return;;\nesac\n";
    writeFileSync(bashrc, original);

    expect(runBashEnv(home, { T3_BASH_ENV: hook }).exitCode).toBe(0);
    expect(readFileSync(bashrc, "utf8")).toContain("# t3-sentinel-bash-env START");
    expect(runBashEnv(home).exitCode).toBe(0);
    expect(readFileSync(bashrc, "utf8")).toBe(original);
  });

  test("a real socket-stdin non-interactive bash loads BASH_ENV through the generated .bashrc; an interactive one does not", () => {
    const home = fakeHome();
    const bashEnv = join(home, "hook.sh");
    writeFileSync(bashEnv, "T3_BASH_ENV_MARKER=loaded\nexport T3_BASH_ENV_MARKER\n");
    writeFileSync(join(home, ".bashrc"), "case $- in\n  *i*) ;;\n  *) return;;\nesac\n");
    expect(runBashEnv(home, { T3_BASH_ENV: hook }).exitCode).toBe(0);

    const nonInteractive = bashWithSocketInput(home, bashEnv, false);
    expect(nonInteractive.exitCode).toBe(0);
    expect(nonInteractive.stdout).toBe("loaded");

    // Ubuntu's /etc/bash.bashrc prints a "To run a command as administrator" hint to stdout in interactive shells
    // of sudo-group users whose $HOME lacks ~/.sudo_as_admin_successful or ~/.hushlogin (true of this fake home)
    writeFileSync(join(home, ".hushlogin"), "");
    const interactiveShell = bashWithSocketInput(home, bashEnv, true);
    expect(interactiveShell.exitCode).toBe(0);
    expect(interactiveShell.stdout).toBe("missing");
  });
});

describe("provision-base.sh Devin browser opener", () => {
  const openerStep = SCRIPT.slice(SCRIPT.indexOf("# Devin's ACP sign-in opens its browser URL"), SCRIPT.indexOf("\nt3_service_reload", SCRIPT.indexOf("# Devin's ACP sign-in opens its browser URL")));

  test("installs xdg-open in ~/.local/bin and creates no PATH env file or drop-in", () => {
    const home = fakeHome();
    const sentinel = join(home, ".t3-sentinel");
    mkdirSync(sentinel, { recursive: true });
    writeFileSync(join(sentinel, "devin-auth-xdg-open.mjs"), "#!/usr/bin/env node\n// opener\n");
    // ~/.local/bin already holds other tools (t3, uv): its mode must not change
    mkdirSync(join(home, ".local", "bin"), { recursive: true, mode: 0o755 });
    chmodSync(join(home, ".local", "bin"), 0o755);
    const r = run(
      home,
      `units="$HOME/.config/systemd/user"\nmkdir -p "$units"\nrestart_t3=0\n${openerStep}\necho "restart=$restart_t3"`,
    );
    expect(r.exitCode).toBe(0);
    // xdg-open is looked up when Devin runs it, so installing it needs no T3 restart
    expect(r.stdout.trim()).toBe("restart=0");
    expect(readFileSync(join(home, ".local", "bin", "xdg-open"), "utf8")).toContain("// opener");
    expect(statSync(join(home, ".local", "bin")).mode & 0o777).toBe(0o755);
    expect(existsSync(join(sentinel, "browser-opener.env"))).toBe(false);
    expect(existsSync(join(sentinel, "browser-opener.env.systemd"))).toBe(false);
    expect(existsSync(join(home, ".config", "systemd", "user", "t3code.service.d", "browser-opener-env.conf"))).toBe(false);
  });
});

describe("provision-base.sh pinned Bun", () => {
  const pinStep = SCRIPT.slice(SCRIPT.indexOf("# --- Pinned Bun in golden-base bakes"), SCRIPT.indexOf("# --- klav-forward install/verify"));
  const pinned = /bun_version="([^"]+)"/.exec(pinStep)![1]!;

  /** Fake `bun` (reports `found`), `curl` (serves `payload`), `unzip`, `uname`, `sha256sum` and `sudo` (installs into ~/bin). */
  function runPin(opts: { found: string; payload: string; pinnedSha?: string; env?: Record<string, string> }) {
    const home = mkdtempSync(join(tmpdir(), "t3-provision-bun-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const bin = join(home, "bin");
    mkdirSync(join(home, ".t3-sentinel"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(home, "payload"), opts.payload);
    const tools: Record<string, string> = {
      bun: `#!/bin/sh\necho ${opts.found}\n`,
      curl: '#!/bin/sh\necho "$*" >> "$HOME/curl.log"\nwhile [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done\ncp "$HOME/payload" "$out"\n',
      unzip: '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "-d" ] && d="$2"; shift; done\nmkdir -p "$d/bun-linux-x64-baseline" && cp "$HOME/payload" "$d/bun-linux-x64-baseline/bun"\n',
      uname: "#!/bin/sh\necho x86_64\n",
      sha256sum: '#!/bin/sh\nshasum -a 256 "$@"\n',
      // sudo -n install -m 0755 -o root -g root <src> /usr/local/bin/bun, redirected into the fake PATH
      sudo: '#!/bin/sh\ncp "$9" "$HOME/bin/bun" && chmod 755 "$HOME/bin/bun"\n',
    };
    for (const [name, body] of Object.entries(tools)) {
      writeFileSync(join(bin, name), body);
      chmodSync(join(bin, name), 0o755);
    }
    const sha = opts.pinnedSha ?? createHash("sha256").update(opts.payload).digest("hex");
    const file = join(home, "pin-snippet.sh");
    writeFileSync(
      file,
      `set -Eeuo pipefail\nBAKE_CLEAN="\${BAKE_CLEAN:-0}"\nsentinel_dir="$HOME/.t3-sentinel"\n${pinStep.replace(/bun_zip_sha256="[0-9a-f]+"/, `bun_zip_sha256="${sha}"`)}`,
    );
    const proc = Bun.spawnSync(["bash", file], {
      env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin`, BAKE_CLEAN: "1", BAKE_PIN_BUN: "1", ...opts.env },
    });
    return {
      exitCode: proc.exitCode,
      stderr: proc.stderr.toString(),
      downloads: existsSync(join(home, "curl.log")) ? readFileSync(join(home, "curl.log"), "utf8").trim().split("\n") : [],
      installed: Bun.spawnSync([join(bin, "bun")]).stdout.toString().trim(),
    };
  }

  const newBun = `#!/bin/sh\necho ${pinned}\n`;

  test("a base bake replaces an older Bun with the pinned release, checksum-verified; the pinned one stays as is", () => {
    const old = runPin({ found: "1.3.14", payload: newBun });
    expect(old.exitCode).toBe(0);
    expect(old.downloads).toHaveLength(1);
    expect(old.downloads[0]).toContain(`/bun-v${pinned}/bun-linux-x64-baseline.zip`);
    expect(old.stderr).toContain(`[provision] Bun ${pinned} SHA-256 verified and installed to /usr/local/bin/bun`);
    expect(old.installed).toBe(pinned);

    const current = runPin({ found: pinned, payload: newBun });
    expect(current.exitCode).toBe(0);
    expect(current.downloads).toEqual([]);
    // Not asked for (project bakes, chat boots): nothing happens
    const notAsked = runPin({ found: "1.3.14", payload: newBun, env: { BAKE_PIN_BUN: "0" } });
    expect(notAsked.exitCode).toBe(0);
    expect(notAsked.downloads).toEqual([]);
    expect(notAsked.installed).toBe("1.3.14");
  });

  test("refuses a download whose SHA-256 is not the pinned one, and keeps the old Bun", () => {
    const r = runPin({ found: "1.3.14", payload: newBun, pinnedSha: "0".repeat(64) });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(`[provision] Bun ${pinned} SHA-256 mismatch; refusing to install`);
    expect(r.installed).toBe("1.3.14");
  });
});

describe("provision-base.sh klav-forward install", () => {
  const installStep = SCRIPT.slice(SCRIPT.indexOf("# --- klav-forward install/verify"), SCRIPT.indexOf("# Pick the service manager"));

  function fakeDownloadHome(binaryText: string): { home: string; sha: string } {
    const home = mkdtempSync(join(tmpdir(), "t3-provision-klav-forward-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, "bin"), { recursive: true });
    mkdirSync(join(home, ".t3-sentinel"), { recursive: true });
    writeFileSync(join(home, "payload"), binaryText);
    const sha = createHash("sha256").update(binaryText).digest("hex");
    const curl = join(home, "bin", "curl");
    writeFileSync(
      curl,
      `#!/bin/sh
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
cp "$HOME/payload" "$out"
`,
    );
    chmodSync(curl, 0o755);
    const sha256sum = join(home, "bin", "sha256sum");
    writeFileSync(sha256sum, '#!/bin/sh\nshasum -a 256 "$@"\n');
    chmodSync(sha256sum, 0o755);
    const sudo = join(home, "bin", "sudo");
    writeFileSync(
      sudo,
      `#!/bin/sh
# install -m 0755 -o root -g root <src> /usr/local/bin/klav-forward, redirected into the fake home
src="$9"
mkdir -p "$HOME/bin"
cp "$src" "$HOME/bin/klav-forward"
chmod 755 "$HOME/bin/klav-forward"
`,
    );
    chmodSync(sudo, 0o755);
    return { home, sha };
  }

  function runInstall(home: string, env: Record<string, string>) {
    const file = join(home, "install-snippet.sh");
    writeFileSync(
      file,
      `set -Eeuo pipefail
BAKE_CLEAN="\${BAKE_CLEAN:-0}"
sentinel_dir="$HOME/.t3-sentinel"
${installStep}
`,
    );
    const proc = Bun.spawnSync(["bash", file], {
      env: { ...process.env, HOME: home, PATH: `${join(home, "bin")}:/usr/bin:/bin`, ...env },
    });
    return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  }

  const binary = '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "klav-forward 0.1.0-test"; exit 0; fi\nexit 0\n';

  test("downloads, verifies the exact SHA-256, installs and logs klav-forward --version", () => {
    const { home, sha } = fakeDownloadHome(binary);
    const r = runInstall(home, {
      BAKE_CLEAN: "1",
      KLAV_PROXY_MODE: "1",
      KLAV_FORWARDER_URL: "https://downloads.klav.dev/klav-forward",
      KLAV_FORWARDER_SHA256: sha,
    });
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("SHA-256 verified and installed");
    expect(r.stderr).toContain("klav-forward version: klav-forward 0.1.0-test");
    expect(readFileSync(join(home, "bin", "klav-forward"), "utf8")).toBe(binary);
  });

  test("refuses a SHA-256 mismatch before installation", () => {
    const { home } = fakeDownloadHome(binary);
    const r = runInstall(home, {
      BAKE_CLEAN: "1",
      KLAV_PROXY_MODE: "1",
      KLAV_FORWARDER_URL: "https://downloads.klav.dev/klav-forward",
      KLAV_FORWARDER_SHA256: "0".repeat(64),
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("SHA-256 mismatch");
    expect(existsSync(join(home, "bin", "klav-forward"))).toBe(false);
  });

  test("proxy mode without a forwarder binary or download config fails clearly", () => {
    const { home } = fakeDownloadHome(binary);
    const r = runInstall(home, { BAKE_CLEAN: "1", KLAV_PROXY_MODE: "1" });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("configure klav.forwardBinaryPath or klav.forwarderUrl + klav.forwarderSha256");
  });
});

describe("provision-base.sh Klav Git proxy cleanup", () => {
  const wipeStep = SCRIPT.slice(SCRIPT.indexOf("  wipe_userdata() {"), SCRIPT.indexOf("  wipe_and_verify_clean()"));

  test("wipe_userdata removes only the temporary 127.0.0.1:8790 insteadOf entries", () => {
    const home = fakeHome();
    const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (args: string[]) => Bun.spawnSync(["git", "config", "--global", ...args], { env });
    expect(git(['url.http://127.0.0.1:8790/github-git/.insteadOf', "https://github.com/"]).exitCode).toBe(0);
    expect(git(['url.http://127.0.0.1:8790/other-git/.insteadOf', "https://gitee.com/"]).exitCode).toBe(0);
    expect(git(['url.http://127.0.0.1:9999/other/.insteadOf', "https://example.com/"]).exitCode).toBe(0);
    expect(git(["user.name", "Bake User"]).exitCode).toBe(0);

    const r = run(home, `bash_env_bashrc_sync() { :; }
${wipeStep}
wipe_userdata`, { BAKE_CLEAN: "1" });
    expect(r.exitCode).toBe(0);
    const list = Bun.spawnSync(["git", "config", "--global", "--list"], { env }).stdout.toString();
    expect(list).not.toContain("127.0.0.1:8790");
    expect(list).toContain("127.0.0.1:9999");
    expect(list).toContain("user.name=Bake User");

    // No match is not a failure under the script's `set -Eeuo pipefail`.
    const emptyHome = fakeHome();
    const empty = run(emptyHome, `bash_env_bashrc_sync() { :; }
${wipeStep}
wipe_userdata`, { BAKE_CLEAN: "1" });
    expect(empty.exitCode).toBe(0);
  });
});

describe("provision-base.sh t3 settings merge", () => {
  const settingsMergeStep = SCRIPT.slice(
    SCRIPT.indexOf("# Merge optional T3 settings template"),
    SCRIPT.indexOf("# Register zero-trust Sentinel MCP proxy servers"),
  );

  test("merges mcpServers and providerInstances by key instead of replacing either object", () => {
    const home = fakeHome();
    const userdataDir = join(home, ".t3", "userdata");
    const sentinelDir = join(home, ".t3-sentinel");
    mkdirSync(userdataDir, { recursive: true });
    mkdirSync(sentinelDir, { recursive: true });
    writeFileSync(
      join(userdataDir, "settings.json"),
      JSON.stringify({
        providerInstances: {
          existing: { driver: "codex", enabled: true },
          shared: { driver: "opencode", enabled: true },
        },
        mcpServers: {
          "user-server": { command: "user-mcp" },
          shared: { command: "old-shared-mcp" },
        },
        userSetting: true,
      }),
    );
    writeFileSync(
      join(sentinelDir, "t3-settings.json"),
      JSON.stringify({
        providerInstances: {
          added: { driver: "acpRegistry", enabled: true },
          shared: { driver: "opencode", enabled: false },
        },
        mcpServers: {
          "template-server": { url: "https://mcp.example.com/mcp" },
          shared: { command: "new-shared-mcp" },
        },
        defaultRuntimeMode: "full-access",
      }),
    );

    const r = run(home, settingsMergeStep);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");

    const merged = JSON.parse(readFileSync(join(userdataDir, "settings.json"), "utf8"));
    expect(merged.providerInstances).toEqual({
      existing: { driver: "codex", enabled: true },
      shared: { driver: "opencode", enabled: false },
      added: { driver: "acpRegistry", enabled: true },
    });
    expect(merged.mcpServers).toEqual({
      "user-server": { command: "user-mcp" },
      shared: { command: "new-shared-mcp" },
      "template-server": { url: "https://mcp.example.com/mcp" },
    });
    expect(merged.userSetting).toBe(true);
    expect(merged.defaultRuntimeMode).toBe("full-access");
    expect(merged.linkedEnvironmentsEnabled).toBe(true);
    expect(existsSync(join(sentinelDir, "t3-settings.json"))).toBe(false);
  });
});

describe("provision-base.sh upstream token delivery", () => {
  const tokenStep = SCRIPT.slice(SCRIPT.indexOf('upstream_token=""'));
  const token = "test-upstream-token-not-a-secret";

  function runTokenStep(fallback: "0" | "1") {
    const home = fakeHome();
    const shm = mkdtempSync(join(tmpdir(), "t3-provision-shm-"));
    cleanups.push(() => rmSync(shm, { recursive: true, force: true }));
    writeFileSync(
      join(home, ".local", "bin", "t3"),
      `#!/bin/sh
if [ "$1" = "auth" ]; then printf '%s\n' '${token}'; exit 0; fi
if [ "$1" = "--version" ]; then echo "t3 v0.1.15"; exit 0; fi
exit 2
`,
    );
    chmodSync(join(home, ".local", "bin", "t3"), 0o755);
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
case "$*" in
  *auth/session*) echo '{}' ;;
  *) echo '{"environmentId":"env-test","serverVersion":"0.1.15"}' ;;
esac
`,
    );
    chmodSync(join(bin, "curl"), 0o755);
    const file = join(home, "token-snippet.sh");
    writeFileSync(file, `${preamble}mkdir -p "$sentinel_dir"
supervisor_mode=0
${tokenStep}
`);
    // No mount namespace needed: the script's test override keeps every token file inside this temp dir.
    const proc = Bun.spawnSync(["bash", file], {
      env: {
        ...process.env,
        HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        MINT_UPSTREAM_TOKEN: "1",
        UPSTREAM_TOKEN_STDOUT_FALLBACK: fallback,
        T3_SENTINEL_SHM_DIR: shm,
      },
    });
    return { shm, exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  }

  test("writes the token only to a 0600 file and prints only its path by default", () => {
    const r = runTokenStep("0");
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    const lines = r.stdout.trim().split("\n");
    const marker = JSON.parse(lines[0]!) as { upstreamToken?: string; upstreamTokenFile?: string };
    expect(marker.upstreamTokenFile?.startsWith(`${r.shm}/.t3s-upstream-token.`)).toBe(true);
    expect(marker.upstreamTokenFile?.endsWith(".json")).toBe(true);
    expect(marker.upstreamTokenFile).not.toBe(`${r.shm}/.t3s-upstream-token.json`);
    expect(marker.upstreamToken).toBeUndefined();
    expect(r.stdout).not.toContain(token);
    const tokenFile = marker.upstreamTokenFile!;
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(tokenFile, "utf8"))).toEqual({ upstreamToken: token });
  });

  test("UPSTREAM_TOKEN_STDOUT_FALLBACK=1 keeps the explicit legacy stdout path for providers without download", () => {
    const r = runTokenStep("1");
    expect(r.exitCode).toBe(0);
    const marker = JSON.parse(r.stdout.trim().split("\n")[0]!) as { upstreamToken?: string; upstreamTokenFile?: string };
    expect(marker.upstreamToken).toBe(token);
    expect(marker.upstreamTokenFile).toBeUndefined();
  });
});
