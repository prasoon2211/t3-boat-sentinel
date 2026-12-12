const packages = {
  claudeAgent: { name: "@anthropic-ai/claude-code", bin: "claude" },
  opencode: { name: "opencode-ai", bin: "opencode" },
};

export type AgentId = keyof typeof packages;
export type AgentPins = Partial<Record<AgentId, string>>;

export function managedAgent(provider: unknown): provider is AgentId {
  return provider === "claudeAgent" || provider === "opencode";
}

function exactVersion(value: unknown): string {
  if (typeof value !== "string" || !/^\d+\.\d+\.\d+$/.test(value)) throw new Error("Expected an exact stable provider version");
  return value;
}

export async function resolveAgentVersion(id: AgentId, target?: unknown): Promise<string> {
  const version = target === undefined || target === "latest" ? "latest" : exactVersion(target);
  const pkg = packages[id].name;
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/${version}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Cannot resolve ${pkg}@${version} (npm HTTP ${response.status})`);
  const metadata = await response.json() as { name?: string; version?: string };
  if (metadata.name !== pkg || (version !== "latest" && metadata.version !== version)) throw new Error("Unexpected npm release");
  return exactVersion(metadata.version);
}

// Daytona ships both CLIs in a root-owned nvm prefix. Only ever interpolate known packages and numeric versions.
export function agentInstallScript(pins: AgentPins): string {
  const steps = ["set -e", 'cd "$HOME"'];
  for (const id of Object.keys(packages) as AgentId[]) {
    if (!pins[id]) continue;
    const version = exactVersion(pins[id]);
    const { name, bin } = packages[id];
    const check = `[ "$(${bin} --version | awk 'NR==1 {print $1}')" = "${version}" ]`;
    steps.push(`if ! ${check}; then
  sudo -n env PATH="$PATH" npm install -g --prefix "$(npm prefix -g)" --no-audit --no-fund --allow-scripts=${name} ${name}@${version}
  ${check} || { echo "Failed to verify ${bin} ${version}" >&2; exit 1; }
fi`);
  }
  return steps.join("\n");
}

export function updatedStatuses(providers: unknown[], id: AgentId, version: string, latest: string): unknown[] {
  return providers.map((entry) => {
    const row = entry as Record<string, unknown>;
    if (row?.instanceId !== id) return entry;
    const checkedAt = new Date().toISOString();
    const current = Bun.semver.order(version, latest) >= 0;
    return {
      ...row, version, checkedAt,
      versionAdvisory: {
        ...(row.versionAdvisory as object), checkedAt, currentVersion: version, latestVersion: latest,
        status: current ? "current" : "behind_latest", canUpdate: !current,
        updateCommand: current ? null : `npm install -g ${packages[id].name}@latest`,
        message: null,
      },
    };
  });
}
