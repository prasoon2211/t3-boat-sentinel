import { describe, expect, test } from "bun:test";
import { DaytonaProvider, DAYTONA_PREVIEW_TOKEN_HEADER } from "./daytona.ts";
import { parseProviderConfig } from "../config.ts";

interface Call {
  method: string;
  url: URL;
  body: Record<string, unknown> | undefined;
}

interface FakeSandbox {
  id: string;
  name: string;
  state: string;
  labels: Record<string, string>;
  snapshot?: string;
}

interface FakeSnapshot {
  id: string;
  name: string;
  state: string;
  createdAt: string;
}

const API = "https://daytona.test/api";
const TOOLBOX = "https://proxy.daytona.test/toolbox";

/** In-memory Daytona control plane + toolbox. `execHandler` answers `/process/execute`. */
class FakeDaytona {
  calls: Call[] = [];
  sandboxes = new Map<string, FakeSandbox>();
  snapshots: FakeSnapshot[] = [];
  execHandler: (command: string) => { exitCode: number; result: string } = () => ({ exitCode: 0, result: "" });
  private seq = 1;

  fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    this.calls.push({ method, url, body });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const path = url.pathname;

    if (input.startsWith(TOOLBOX)) {
      if (path.endsWith("/process/execute")) return json(200, this.execHandler(String(body?.command ?? "")));
      if (path.endsWith("/files/bulk-upload")) return json(200, { files: [] });
      if (path.endsWith("/files/download")) return new Response('{"upstreamToken":"x"}', { status: 200 });
      return json(404, { message: "no toolbox route" });
    }
    const sb = path.match(/^\/api\/sandbox\/([^/]+)(?:\/(.*))?$/);
    if (method === "POST" && path === "/api/sandbox") {
      const id = `sb-${this.seq++}`;
      const sandbox: FakeSandbox = { id, name: String(body?.name), state: "started", labels: body?.labels as Record<string, string>, snapshot: body?.snapshot as string };
      this.sandboxes.set(id, sandbox);
      return json(200, { ...sandbox, toolboxProxyUrl: TOOLBOX });
    }
    if (method === "GET" && path === "/api/sandbox") {
      // Deliberately ignores the label filter, like a server that did not apply it
      return json(200, { items: [...this.sandboxes.values()].map((s) => ({ ...s, toolboxProxyUrl: TOOLBOX })) });
    }
    if (sb) {
      const s = this.sandboxes.get(decodeURIComponent(sb[1]));
      if (!s) return json(404, { message: "Sandbox not found" });
      const action = sb[2];
      if (method === "GET" && !action) return json(200, { ...s, toolboxProxyUrl: TOOLBOX });
      if (method === "DELETE" && !action) {
        this.sandboxes.delete(s.id);
        return json(200, {});
      }
      if (method === "POST" && action === "stop") {
        s.state = "stopped";
        return json(200, s);
      }
      if (method === "POST" && action === "archive") {
        if (s.state !== "stopped") return json(400, { message: "Sandbox is not stopped" });
        s.state = "archived";
        return json(200, {});
      }
      if (method === "POST" && action === "start") {
        s.state = "started";
        return json(200, s);
      }
      if (method === "POST" && action === "snapshot") {
        this.snapshots.push({ id: `snap-${this.seq++}`, name: String(body?.name), state: "active", createdAt: new Date(Date.now() + this.seq).toISOString() });
        return json(200, s);
      }
      if (method === "POST" && (action?.startsWith("autostop/") || action === "last-activity")) return json(201, {});
      const port = action?.match(/^ports\/(\d+)\/preview-url$/);
      if (method === "GET" && port) return json(200, { url: `https://${port[1]}-${s.id}.proxy.test/`, token: "tok123" });
    }
    if (method === "GET" && path === "/api/snapshots") {
      const name = url.searchParams.get("name") ?? "";
      const items = this.snapshots.filter((s) => s.name.includes(name));
      return json(200, { items, total: items.length, page: 1, totalPages: 1 });
    }
    const del = path.match(/^\/api\/snapshots\/(.+)$/);
    if (method === "DELETE" && del) {
      this.snapshots = this.snapshots.filter((s) => s.id !== del[1]);
      return json(200, {});
    }
    return json(404, { message: `no route ${method} ${path}` });
  };
}

function frame(rc: number, stdout: string, stderr = ""): string {
  return `noise@@T3S@@${rc}@@${Buffer.from(stdout).toString("base64")}@@${Buffer.from(stderr).toString("base64")}@@END@@`;
}

function makeProvider(fake: FakeDaytona) {
  return new DaytonaProvider({ apiKey: "k", baseUrl: API, fetch: fake.fetch, sleep: async () => {}, pollIntervalMs: 1 });
}

describe("DaytonaProvider", () => {
  test("create labels the sandbox, disables Daytona auto-stop and prepares the run user", async () => {
    const fake = new FakeDaytona();
    const p = makeProvider(fake);
    const id = await p.create({ name: "t3s-hub-a", size: "large" });
    const post = fake.calls.find((c) => c.method === "POST" && c.url.pathname === "/api/sandbox")!;
    expect(post.body).toMatchObject({
      name: "t3s-hub-a",
      snapshot: "daytona-large",
      public: false,
      autoStopInterval: 0,
      autoDeleteInterval: -1,
      labels: { "t3-sentinel": "1", "t3-sentinel-name": "t3s-hub-a" },
    });
    const prep = fake.calls.find((c) => c.url.pathname.endsWith("/process/execute"))!;
    expect(String(prep.body?.command)).toContain("useradd -m -d /home/user");
    expect(id).toBe("sb-1");
  });

  test("baseResources builds the source image instead of using a snapshot", async () => {
    const fake = new FakeDaytona();
    const p = new DaytonaProvider({ apiKey: "k", baseUrl: API, fetch: fake.fetch, sleep: async () => {}, pollIntervalMs: 1, baseResources: { cpu: 2, memory: 4, disk: 8 } });
    await p.create({ name: "t3s-bake-base", size: "default" });
    const post = fake.calls.find((c) => c.method === "POST" && c.url.pathname === "/api/sandbox")!;
    expect(post.body).toMatchObject({ cpu: 2, memory: 4, disk: 8, buildInfo: { dockerfileContent: "FROM daytonaio/sandbox:0.9.0\n" } });
    expect(post.body?.snapshot).toBeUndefined();
  });

  test("list and delete never touch sandboxes without this Sentinel's label", async () => {
    const fake = new FakeDaytona();
    fake.sandboxes.set("foreign", { id: "foreign", name: "cord-session-1", state: "started", labels: { "cord.role": "runtime" } });
    fake.sandboxes.set("other-sentinel", { id: "other-sentinel", name: "x", state: "started", labels: { "t3-sentinel": "smoke" } });
    const p = makeProvider(fake);
    const id = await p.create({ name: "t3s-hub-b", size: "default" });
    expect((await p.list()).map((s) => s.id)).toEqual([id]);
    await expect(p.delete("foreign")).rejects.toThrow(/not created by this Sentinel/);
    await expect(p.delete("other-sentinel")).rejects.toThrow(/not created by this Sentinel/);
    expect(fake.sandboxes.has("foreign")).toBe(true);
    await p.delete(id);
    expect(fake.sandboxes.has(id)).toBe(false);
    await p.delete(id); // already gone: no error
  });

  test("states map to running / stopped, names come from the label", async () => {
    const fake = new FakeDaytona();
    const p = makeProvider(fake);
    const id = await p.create({ name: "t3s-hub-c", size: "default" });
    expect(await p.info(id)).toMatchObject({ id, name: "t3s-hub-c", state: "running" });
    fake.sandboxes.get(id)!.state = "archived";
    expect((await p.info(id)).state).toBe("stopped");
  });

  test("exec runs as the run user in supervisor mode and unpacks the output frame", async () => {
    const fake = new FakeDaytona();
    const p = makeProvider(fake);
    const id = await p.create({ name: "t3s-hub-d", size: "default" });
    let sent = "";
    fake.execHandler = (cmd) => {
      sent = cmd;
      return { exitCode: 0, result: frame(7, "out\n", "err\n") };
    };
    const r = await p.exec(id, "echo hi", 30);
    expect(r).toEqual({ exitCode: 7, stdout: "out\n", stderr: "err\n" });
    expect(sent).toContain("sudo -n -u user -H bash -lc");
    expect(sent).toContain("T3_SENTINEL_SUPERVISOR=1");
    await expect(p.execOk(id, "false", 30)).rejects.toThrow(/exit 7/);
  });

  test("exec reports a timeout when the frame never arrives", async () => {
    const fake = new FakeDaytona();
    const p = makeProvider(fake);
    const id = await p.create({ name: "t3s-hub-e", size: "default" });
    fake.execHandler = () => ({ exitCode: 124, result: "" });
    const r = await p.exec(id, "sleep 100", 5);
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
  });

  test("a detached exec keeps the private umask on its job directory only", async () => {
    const fake = new FakeDaytona();
    const p = makeProvider(fake);
    const id = await p.create({ name: "t3s-hub-dx", size: "default" });
    const sent: string[] = [];
    fake.execHandler = (cmd) => {
      sent.push(cmd);
      return cmd.includes("/rc ]") ? { exitCode: 0, result: frame(0, "done\n") } : { exitCode: 0, result: "" };
    };
    const r = await p.exec(id, "echo done", 600);
    expect(r).toEqual({ exitCode: 0, stdout: "done\n", stderr: "" });
    const launch = sent.find((c) => c.includes("nohup setsid"))!;
    expect(launch).toMatch(/\(umask 077 && mkdir -p \/tmp\/t3s-job-[0-9a-f]+\) \|\| exit 1/);
    expect(launch).not.toMatch(/umask 077 && mkdir[^)]*nohup/);
  });

  test("renewLease arms Daytona auto-stop on the first heartbeat, then renews at most once a minute", async () => {
    const fake = new FakeDaytona();
    let now = 1_000_000;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const off = makeProvider(fake);
      const id = await off.create({ name: "t3s-hub-lease", size: "default" });
      const created = fake.calls.find((c) => c.method === "POST" && c.url.pathname === "/api/sandbox")!;
      expect(created.body?.autoStopInterval).toBe(0); // never armed at create: bake sandboxes stay unarmed
      await off.renewLease(id);
      expect(fake.calls.some((c) => c.url.pathname.includes("/autostop/") || c.url.pathname.endsWith("/last-activity"))).toBe(false);

      const p = new DaytonaProvider({ apiKey: "k", baseUrl: API, fetch: fake.fetch, sleep: async () => {}, pollIntervalMs: 1, autoStopMinutes: 60 });
      const leaseCalls = () => fake.calls.filter((c) => c.url.pathname.includes("/autostop/") || c.url.pathname.endsWith("/last-activity")).map((c) => c.url.pathname.replace(`/api/sandbox/${id}`, ""));
      await p.renewLease(id);
      expect(leaseCalls()).toEqual(["/autostop/60", "/last-activity"]);
      now += 30_000;
      await p.renewLease(id);
      expect(leaseCalls()).toHaveLength(2);
      now += 60_000;
      await p.renewLease(id);
      expect(leaseCalls()).toEqual(["/autostop/60", "/last-activity", "/last-activity"]);
    } finally {
      Date.now = realNow;
    }
  });

  test("exposePort returns the preview URL with the private token header", async () => {
    const fake = new FakeDaytona();
    const p = makeProvider(fake);
    const id = await p.create({ name: "t3s-hub-f", size: "default" });
    const ep = await p.exposePort(id, 3773);
    expect(ep.url).toBe(`https://3773-${id}.proxy.test`);
    expect(ep.headers?.[DAYTONA_PREVIEW_TOKEN_HEADER]).toBe("tok123");
  });

  test("snapshots are versioned, resolved to the newest active one, and old versions pruned", async () => {
    const fake = new FakeDaytona();
    const p = makeProvider(fake);
    fake.snapshots.push({ id: "foreign", name: "cord-template-1", state: "active", createdAt: "2026-01-01T00:00:00Z" });
    const id = await p.create({ name: "t3s-bake-base", size: "default" });
    await p.saveSnapshot(id, "base-t3");
    await p.saveSnapshot(id, "base-t3");
    await p.saveSnapshot(id, "base-t3");
    const mine = fake.snapshots.filter((s) => s.name.startsWith("t3s-base-t3--"));
    expect(mine.length).toBe(2); // newest + the one before it
    expect(fake.snapshots.some((s) => s.id === "foreign")).toBe(true);
    expect(await p.listSnapshots()).toEqual(["base-t3"]);

    await p.create({ name: "t3s-hub-g", size: "default", fromSnapshot: "base-t3" });
    const post = fake.calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/sandbox").at(-1)!;
    const newest = mine.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    expect(post.body?.snapshot).toBe(newest.name);
    await expect(p.create({ name: "t3s-hub-h", size: "default", fromSnapshot: "env-missing" })).rejects.toThrow(/no active snapshot/);
  });

  test("resume restarts a stopped sandbox and reports data_expired without the provision marker", async () => {
    const fake = new FakeDaytona();
    const p = makeProvider(fake);
    const id = await p.create({ name: "t3s-hub-i", size: "default" });
    await p.pause(id);
    expect(fake.sandboxes.get(id)!.state).toBe("stopped");
    fake.execHandler = () => ({ exitCode: 0, result: frame(0, "t3s-resume:ok\n") });
    expect(await p.resume(id, "default")).toBe("resumed");
    await p.pause(id);
    fake.execHandler = () => ({ exitCode: 0, result: frame(0, "t3s-resume:missing\n") });
    expect(await p.resume(id, "default")).toBe("data_expired");
    expect(await p.resume("nope", "default")).toBe("data_expired");
  });

  test("archive stops a running sandbox first, archives it once, and resume brings it back", async () => {
    const fake = new FakeDaytona();
    const p = makeProvider(fake);
    const id = await p.create({ name: "t3s-hub-j", size: "default" });
    await p.archive(id);
    expect(fake.sandboxes.get(id)!.state).toBe("archived");
    const archives = fake.calls.filter((c) => c.url.pathname.endsWith(`/sandbox/${id}/archive`)).length;
    await p.archive(id);
    expect(fake.calls.filter((c) => c.url.pathname.endsWith(`/sandbox/${id}/archive`)).length).toBe(archives);
    let script = "";
    fake.execHandler = (cmd) => {
      script = cmd;
      return { exitCode: 0, result: frame(0, "t3s-resume:ok\n") };
    };
    expect(await p.resume(id, "default")).toBe("resumed");
    expect(fake.sandboxes.get(id)!.state).toBe("started");
    // Daytona's archive restore leaves /var and /var/lib at 0700: resume puts them back
    expect(script).toContain("/var /var/lib");
    expect(script).toContain("chmod 755");
  });
});

describe("daytona provider config", () => {
  test("parses options and falls back to DAYTONA_API_KEY", () => {
    const prev = process.env.DAYTONA_API_KEY;
    process.env.DAYTONA_API_KEY = "env-key";
    try {
      expect(parseProviderConfig({ type: "daytona", apiKey: "${DAYTONA_API_KEY}", target: "eu", baseResources: { cpu: 2, memory: 4, disk: 10 } })).toEqual({
        type: "daytona",
        apiKey: "env-key",
        target: "eu",
        baseResources: { cpu: 2, memory: 4, disk: 10 },
      });
    } finally {
      if (prev === undefined) delete process.env.DAYTONA_API_KEY;
      else process.env.DAYTONA_API_KEY = prev;
    }
    expect(() => parseProviderConfig({ type: "daytona", apiKey: "k", baseResources: { cpu: 2 } })).toThrow(/baseResources/);
    expect(() => parseProviderConfig({ type: "daytona", apiKey: "k", baseUrl: "http://evil.example" })).toThrow(/https/);
  });
});
