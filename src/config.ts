import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

/**
 * The plugin's settings, next to OpenCode's own: one section for each module,
 * `sandbox` and `autoReview`. It is outside every writable root, so sandboxed
 * commands cannot change them.
 */
export function resolveConfigDir(env = process.env, home = homedir()): string {
  const override = env.OPENCODE_CONFIG_DIR?.trim()
  if (override) return resolve(override)
  const xdg = env.XDG_CONFIG_HOME?.trim()
  return xdg ? resolve(xdg, "opencode") : join(home, ".config", "opencode")
}

export function resolveConfigPath(env = process.env, home = homedir()): string {
  return join(resolveConfigDir(env, home), "opencode-guard.json")
}

export const CONFIG_PATH = resolveConfigPath()

/** The whole file; throws when it is missing or not an object, so callers fail closed. */
export function readConfigFile(path = resolveConfigPath()): Record<string, unknown> {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"))
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${path}: expected an object`)
  return raw as Record<string, unknown>
}
