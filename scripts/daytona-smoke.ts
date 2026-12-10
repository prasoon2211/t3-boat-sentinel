#!/usr/bin/env bun
/**
 * Live smoke test of the daytona provider against the real Daytona API.
 *
 *   DAYTONA_API_KEY=... bun run scripts/daytona-smoke.ts [--with-snapshot]
 *
 * Phase 1 runs the shared provider smoke (`startBoatApiSmoke`: create -> info -> list -> exec -> uploads ->
 * download -> exposePort + HTTP through the preview gate -> pause -> resume -> file survived ->
 * [saveSnapshot] -> delete). Phase 2 checks what is Daytona-specific: stdout/stderr/exit code come back
 * separately, a >32 KiB script, a detached (>90 s) exec, the run user and home, and with
 * `--with-snapshot` a new sandbox booted from the saved snapshot still holds a file written before it.
 *
 * Every sandbox carries the label `t3-sentinel=smoke` (never the production label) and is deleted at the
 * end; snapshots use the prefix `t3s-smoke-` and are deleted too.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBoatApiSmoke } from "../src/boat-api-smoke.ts";
import { DaytonaProvider } from "../src/providers/daytona.ts";

const withSnapshot = process.argv.includes("--with-snapshot");
const apiKey = (process.env.DAYTONA_API_KEY ?? "").trim();
if (!apiKey) {
  console.error("[smoke] FAIL at setup: DAYTONA_API_KEY is not set");
  process.exit(1);
}

const provider = new DaytonaProvider({ apiKey, label: "smoke", snapshotPrefix: "t3s-smoke-" });
// The shared smoke expects `resume` to report "resumed", which on Daytona needs the provision marker
// `provision-base.sh` writes: plant it right after create.
const realCreate = provider.create.bind(provider);
provider.create = async (opts) => {
  const id = await realCreate(opts);
  await provider.execOk(id, "mkdir -p ~/.t3-sentinel && date -u > ~/.t3-sentinel/provisioned", 30);
  return id;
};

const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-").toLowerCase();
const name = `smoke-daytona-${stamp}`;
console.log(`[smoke] provider=${provider.name} name=${name}${withSnapshot ? " with-snapshot" : ""}`);

let failed = false;
const t0 = Date.now();
const res = await startBoatApiSmoke(provider, { name, size: "default", withSnapshot, hostVisibility: "private" }).done;
if (!res.ok || !res.cleanedUp) failed = true;
console.log(`[smoke] phase 1 ${res.ok ? "ok" : "FAILED"} in ${Math.round((Date.now() - t0) / 1000)}s`);

// ---------------------------------------------------------------- phase 2
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`[smoke] ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed = true;
};

let id2: string | null = null;
const local = mkdtempSync(join(tmpdir(), "t3s-daytona-smoke-"));
try {
  const fromSnapshot = withSnapshot && res.ok ? name : undefined;
  const t1 = Date.now();
  id2 = await provider.create({ name: `${name}-2`, size: "default", ...(fromSnapshot ? { fromSnapshot } : {}) });
  console.log(`[smoke] phase 2 sandbox ${id2} from ${fromSnapshot ?? "source snapshot"} up in ${Math.round((Date.now() - t1) / 1000)}s`);

  const who = await provider.execOk(id2, `echo "$(id -un) $HOME $PWD"; echo "sup=$T3_SENTINEL_SUPERVISOR"; command -v node bun git | tr '\\n' ' '`, 30);
  check("run user / home / supervisor env / tools", /^user \/home\/user \/home\/user\nsup=1\n.*node.*bun.*git/s.test(who), who.trim().replace(/\n/g, " | "));

  const sep = await provider.exec(id2, `echo out1; echo err1 >&2; printf 'x\\ny'; exit 7`, 30);
  check("stdout/stderr/exit separated", sep.exitCode === 7 && sep.stdout === "out1\nx\ny" && sep.stderr === "err1\n", JSON.stringify(sep));

  const big = `x='${"a".repeat(40_000)}'\necho "len=\${#x}"; echo "\$0" >&2`;
  const bigR = await provider.exec(id2, big, 30);
  check(">32 KiB script", bigR.exitCode === 0 && bigR.stdout.trim() === "len=40000", `exit=${bigR.exitCode} out=${bigR.stdout.trim()}`);

  const t2 = Date.now();
  const det = await provider.exec(id2, `sleep 95; echo detached-done; echo e >&2; exit 3`, 150);
  check("detached exec (>90 s)", det.exitCode === 3 && det.stdout.trim() === "detached-done" && det.stderr.trim() === "e", `${JSON.stringify(det)} in ${Math.round((Date.now() - t2) / 1000)}s`);

  const to = await provider.exec(id2, `sleep 20; echo never`, 5);
  check("direct exec timeout", to.exitCode === null || to.exitCode === 124 || to.timedOut === true, JSON.stringify(to).slice(0, 200));

  if (fromSnapshot) {
    const got = await provider.exec(id2, `cat ~/.t3-smoke/home.txt`, 30);
    check("file from before the snapshot is in the new sandbox", got.exitCode === 0 && got.stdout.length > 0, `exit=${got.exitCode}`);
  }

  writeFileSync(join(local, "secret.json"), '{"k":"v"}');
  await provider.upload(id2, join(local, "secret.json"), "~/.t3-sentinel/boot-secrets.json");
  const mode = await provider.execOk(id2, `stat -c '%U %a' ~/.t3-sentinel/boot-secrets.json`, 30);
  check("upload is 0600 and owned by the run user", mode.trim() === "user 600", mode.trim());
  await provider.download(id2, "~/.t3-sentinel/boot-secrets.json", join(local, "back.json"));
  check("download round trip", (await Bun.file(join(local, "back.json")).text()) === '{"k":"v"}');

  const listed = await provider.list();
  check("list() only shows smoke-labelled sandboxes", listed.some((s) => s.id === id2) && listed.every((s) => s.name?.startsWith("smoke-daytona-")), listed.map((s) => `${s.name}:${s.state}`).join(", "));
} catch (err) {
  check("phase 2", false, err instanceof Error ? err.message : String(err));
} finally {
  rmSync(local, { recursive: true, force: true });
  if (id2) await provider.delete(id2).then(() => console.log(`[smoke] deleted ${id2}`)).catch((e) => check(`delete ${id2}`, false, String(e)));
  if (withSnapshot) {
    // Remove the smoke snapshot(s): this prefix belongs to the smoke run only
    const headers = { Authorization: `Bearer ${apiKey}` };
    const list = (await (await fetch(`https://app.daytona.io/api/snapshots?name=t3s-smoke-&limit=100`, { headers })).json()) as { items?: Array<{ id: string; name: string }> };
    for (const s of list.items ?? []) {
      if (!s.name.startsWith("t3s-smoke-")) continue;
      const r = await fetch(`https://app.daytona.io/api/snapshots/${s.id}`, { method: "DELETE", headers });
      console.log(`[smoke] delete snapshot ${s.name}: HTTP ${r.status}`);
    }
  }
}

console.log(`[smoke] ${failed ? "FAILED" : "PASSED"} in ${Math.round((Date.now() - t0) / 1000)}s`);
process.exit(failed ? 1 : 0);
