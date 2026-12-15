const ENTRY_LIKE = /(?:^|[-_. ])skill\.md$/iu;

export interface PackageLoadability {
  loadable: boolean;

  reason: string;
}

export type StoredManifest = {
  rootDir?: string | null;
  files?: { path?: unknown }[] | null;
};

const ROUTER_RANK = ["agents.md", "agent.md", "claude.md"];

export function rootedPaths(pkg: StoredManifest): string[] {
  const paths = (pkg.files ?? [])
    .map((f) => f.path)
    .filter((p): p is string => typeof p === "string" && p.length > 0);
  if (paths.length === 0) return [];

  const rootDir = pkg.rootDir ?? "";
  const inner = rootDir === ""
    ? paths
    : paths.map((p) => (p.startsWith(`${rootDir}/`) ? p.slice(rootDir.length + 1) : p));
  const tops = new Set(inner.map((p) => p.split("/")[0]));
  const commonTop = tops.size === 1 && inner.some((p) => p.includes("/"))
    ? (inner[0]?.split("/")[0] ?? "")
    : "";
  return commonTop === "" ? inner : inner.map((p) => p.slice(commonTop.length + 1));
}

function assessRooted(rooted: string[]): PackageLoadability & { entry: string | null } {
  const rootEntries = rooted.filter((p) => !p.includes("/")).sort();
  const caseVariants = rootEntries.filter((k) => k.toLowerCase() === "skill.md");
  if (caseVariants.length > 0) {
    return { loadable: true, reason: "root SKILL.md", entry: caseVariants[0] ?? null };
  }
  const suffixVariants = rootEntries.filter((k) => ENTRY_LIKE.test(k));
  if (suffixVariants.length === 1) {
    return { loadable: true, reason: `root suffix variant ${suffixVariants[0]}`, entry: suffixVariants[0] ?? null };
  }
  const router = ROUTER_RANK.flatMap((r) => rootEntries.filter((k) => k.toLowerCase() === r))[0];
  if (router) {
    return { loadable: true, reason: "root AGENTS.md router", entry: router };
  }
  if (suffixVariants.length > 1) {
    return {
      loadable: false,
      entry: null,
      reason: `ambiguous root skill entries (${suffixVariants.slice(0, 3).join(", ")})`,
    };
  }
  const entries = rooted.filter((p) => ENTRY_LIKE.test(p.split("/").pop() ?? ""));
  if (entries.length === 1) {
    return { loadable: true, reason: `single nested entry ${entries[0]}`, entry: entries[0] ?? null };
  }
  if (entries.length > 1) {
    return {
      loadable: false,
      entry: null,
      reason: `skill entries only nested (${entries.slice(0, 3).join(", ")})`,
    };
  }

  const readme = rootEntries.find((p) => p.toLowerCase() === "readme.md");
  if (readme) {
    return { loadable: true, reason: "root README.md last resort (Claude-commands collection)", entry: readme };
  }
  return { loadable: false, entry: null, reason: "no skill entry file" };
}

export function assessPackageLoadability(pkg: StoredManifest): PackageLoadability {
  const rooted = rootedPaths(pkg);
  if (rooted.length === 0) {
    return { loadable: false, reason: "empty package (no files)" };
  }
  const { loadable, reason } = assessRooted(rooted);
  return { loadable, reason };
}

export function entryPathOf(pkg: StoredManifest): string | null {
  return assessRooted(rootedPaths(pkg)).entry;
}
