import { lstatSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { macGetMandatoryDenyEntries } from "@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js"
import { containsGlobChars, denyGlobRegex, expandTilde, globToRegex, isAtOrUnder, normalizePathForSandbox, removeTrailingGlobSuffix } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js"
import { resolveConfigDir, resolveConfigPath } from "../config.ts"
import { resolvePackageRoot } from "../package-root.ts"

const OPENCODE_CONFIG_FILES = ["opencode.json", "opencode.jsonc"]

function existingConfigTarget(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return undefined
    throw error
  }
}

/**
 * Paths kept read-only because they can affect future work in this session:
 * Git hooks and config, OpenCode config and plugins, and Claude's configuration.
 * sandbox-runtime protects git hooks and config only under the process's own
 * directory, not under each session's.
 */
export function protectedPaths(workspace: string, writableWorkspace = workspace): string[] {
  const configDir = resolveConfigDir()
  // Include the authorized spelling and the resolved directory, even when
  // the protected descendants do not exist yet.
  const roots = new Set([workspace, writableWorkspace, editTarget(workspace, true).path])
  // OpenCode 2.3.2 ConfigDiscovery checks from the session directory to the filesystem root.
  const configRoots = new Set([...roots, ...ancestorDirectories(workspace).flatMap((dir) => [dir, editTarget(dir, true).path])])
  const projectDirs = Array.from(configRoots, (root) => join(root, ".opencode"))
  const globalDirs = new Set([configDir, existingConfigTarget(configDir) ?? configDir])
  const globalNames = [...OPENCODE_CONFIG_FILES, "plugin", "plugins", "AGENTS.md", basename(resolveConfigPath())]
  const configPaths = new Set([
    ...Array.from(configRoots).flatMap((root) => OPENCODE_CONFIG_FILES.map((name) => join(root, name))),
    ...projectDirs,
    ...Array.from(globalDirs).flatMap((dir) => globalNames.map((name) => join(dir, name))),
  ])
  // The runtime may preserve a symlink spelling when its target is outside it.
  // Add the physical denies explicitly, including files loaded inside .opencode.
  const configTargets = [...configPaths, ...projectDirs.flatMap((dir) => OPENCODE_CONFIG_FILES.map((name) => join(dir, name)))]
    .map(existingConfigTarget).filter((path) => path !== undefined)
  return [...new Set([
    ...Array.from(roots).flatMap((root) => [
      join(root, ".git", "hooks"),
      join(root, ".git", "config"),
      ...claudeProtectedPaths(root),
    ]),
    ...configPaths,
    ...configTargets,
    resolvePackageRoot(import.meta.url),
  ])]
}

export function protectedEdits(resources: readonly string[], workspace: string): boolean {
  try {
    const denies = protectedPaths(workspace).map((path) => pathMatcher({ glob: false, path: normalizePathForSandbox(path, { literal: true }) }, true))
    return resources.some((resource) => {
      if (typeof resource !== "string" || resource.length === 0 || resource.includes("\0")) return true
      const expanded = expandTilde(resource)
      const path = isAbsolute(expanded) ? expanded : `${workspace}/${expanded}`
      const spelling = normalizePathForSandbox(path, { literal: true })
      // OpenCode also uses edit permission for operations on directories.
      const target = editTarget(path, true).path
      return denies.some((matches) => matches(spelling) || matches(target))
    })
  } catch {
    // Do not authorize an edit when checking the protected paths failed.
    return true
  }
}

/*
 * What Claude Code's own sandbox keeps read-only or unreadable on top of the
 * sandbox settings (as of Claude Code 2.1.292), so a command here cannot do
 * what the same command there cannot: Claude's configuration in the session's
 * directory and every directory above it up to home, Claude's state under
 * ~/.claude, and the credentials it keeps there.
 */
const CLAUDE_CONFIG = [
  ".claude/skills", ".claude/hooks", ".claude/commands", ".claude/agents", ".claude/workflows", ".claude/routines", ".claude/output-styles",
  ".claude/settings.json", ".claude/settings.local.json", ".claude/launch.json", ".claude/scheduled_tasks.json", ".claude/loop.md", ".mcp.json",
]
const CLAUDE_STATE = [
  "shell-snapshots", "session-env", "plugins", "rules", "projects", "backups", "local", "jobs", "daemon", "state", "cowork_plugins",
  "CLAUDE.md", "daemon.json", "policy-limits.json", "seed-admin", "bridge-spawn",
]
const CLAUDE_SECRETS = ["seed-admin", "bridge-spawn", "ide"]

function ancestorDirectories(workspace: string, stop?: string): string[] {
  const levels: string[] = []
  for (let dir = resolve(workspace); ; dir = dirname(dir)) {
    levels.push(dir)
    if (dir === stop || dirname(dir) === dir) break
  }
  return levels
}

function claudeProtectedPaths(workspace: string): string[] {
  const home = homedir()
  const levels = ancestorDirectories(workspace, home)
  return [...levels.flatMap((dir) => CLAUDE_CONFIG.map((path) => join(dir, path))), ...CLAUDE_STATE.map((path) => join(home, ".claude", path))]
}

/** Paths Claude Code's sandbox does not let commands read. */
export function claudeUnreadable(): string[] {
  return CLAUDE_SECRETS.map((path) => join(homedir(), ".claude", path))
}

/** Resolve existing parents before appending a new target's missing suffix. */
function editTarget(path: string, allowDirectory = false) {
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync(path)
      const stat = statSync(real, { bigint: true })
      const directory = stat.isDirectory() && (missing.length > 0 || allowDirectory)
      if (!directory && (missing.length > 0 || !stat.isFile() || stat.nlink > 1n)) throw new Error("Not an unambiguous edit target")
      return { path: join(real, ...missing), ancestor: real, device: stat.dev, inode: stat.ino }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      // A dangling symlink must not be treated as a new file at its own name.
      try { lstatSync(path); throw new Error("Unresolved symlink") } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
      const name = basename(path)
      if (!name || name === "." || name === ".." || dirname(path) === path) throw new Error("Unresolved parent")
      missing.unshift(name)
      path = dirname(path)
    }
  }
}

/** A leaf's identity, or the closest existing ancestor when the leaf is missing. */
export function snapshotEditTargets(paths: readonly string[]) {
  try { return paths.map((path) => editTarget(path, true)) }
  catch { return undefined }
}

type PathEntry = ReturnType<typeof macGetMandatoryDenyEntries>[number]

/** Use the pinned sandbox runtime's macOS matching rules, including anchored built-in denies. */
function pathMatcher(entry: PathEntry, deny: boolean): (path: string) => boolean {
  if (!entry.glob) return (path) => isAtOrUnder(deny ? path.toLowerCase() : path, deny ? entry.path.toLowerCase() : entry.path)
  const compile = deny ? denyGlobRegex : globToRegex
  const pattern = entry.anchor === undefined ? compile(entry.path) : `^${RegExp.escape(entry.anchor)}${compile(entry.path.slice(entry.anchor.length)).slice(1)}`
  const regex = new RegExp(pattern, deny ? "i" : "")
  return (path) => regex.test(path)
}

function writeEntry(path: string): PathEntry {
  path = removeTrailingGlobSuffix(path)
  if (!path || path.includes("\0")) throw new Error("Invalid write path")
  const glob = containsGlobChars(path)
  return { glob, path: normalizePathForSandbox(path, { literal: !glob }) }
}

/** Only grant an ask request when every actual file is within the shared writable scope. */
export function writableEdits(resources: readonly string[], workspace: string, scope: { readonly allowWrite: readonly string[]; readonly denyWrite: readonly string[] }): boolean {
  // This plugin's supported backend is macOS; do not approximate another backend's rules.
  if (process.platform !== "darwin" || resources.length === 0) return false
  try {
    const allows = scope.allowWrite.map((path) => pathMatcher(writeEntry(path), false))
    const denies = [...scope.denyWrite.map(writeEntry), ...macGetMandatoryDenyEntries()].map((entry) => pathMatcher(entry, true))
    return resources.every((resource) => {
      if (typeof resource !== "string" || !resource || resource.includes("\0")) return false
      const expanded = expandTilde(resource)
      // Do not fold '..' across a symlink before resolving it on disk.
      const full = isAbsolute(expanded) ? expanded : `${workspace}/${expanded}`
      const target = editTarget(full).path
      const spelling = normalizePathForSandbox(full, { literal: true })
      return !denies.some((matches) => matches(spelling) || matches(target)) && allows.some((matches) => matches(target))
    })
  } catch {
    // An unreadable path, invalid pattern or ambiguous link keeps the original permission decision.
    return false
  }
}
