import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime"
import { SandboxRuntimeConfigSchema } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-config.js"
import { SandboxManager } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-manager.js"
import { containsGlobChars, normalizePathForSandbox } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js"
import { claudeUnreadable, protectedPaths } from "./paths.ts"

/**
 * The sandbox is Claude Code's own (sandbox-runtime), configured by the
 * `sandbox` section of the plugin's config file, written like the `sandbox`
 * section of Claude Code's settings, so one section works in both.
 */
type SandboxSection = Record<string, unknown> & {
  readonly network?: Record<string, unknown>
  readonly filesystem?: { readonly allowRead?: string[]; readonly denyRead?: string[]; readonly allowWrite?: string[]; readonly denyWrite?: string[] }
}

/** The section as read from the config file; throws when there is none, so commands are refused. */
export function sandboxSection(sandbox: unknown): SandboxSection {
  if (typeof sandbox !== "object" || sandbox === null || Array.isArray(sandbox)) throw new Error("the plugin's config has no sandbox section")
  return sandbox as SandboxSection
}

/** Whether a validated sandbox configuration allows sandboxed commands without asking. */
export function autoAllowsSandboxed(sandbox: SandboxSection): boolean {
  return sandbox.autoAllowBashIfSandboxed !== false
}

/** Top-level keys sandbox-runtime understands; Claude-only ones (enabled, autoAllowBashIfSandboxed…) are ignored. */
function runtimeKeys(): Set<string> {
  let schema: any = SandboxRuntimeConfigSchema
  while (schema._def?.schema) schema = schema._def.schema
  return new Set(Object.keys(schema.shape))
}

/** The runtime accepts only strings and treats these characters as glob syntax. */
function literalSandboxPath(path: string): string {
  if (containsGlobChars(path)) {
    throw new Error(`sandbox-runtime cannot represent ${JSON.stringify(path)} as a literal filesystem path. Use workspace and guard paths without *, ?, [ or ].`)
  }
  return path
}

/**
 * The sandbox section, plus what belongs to this OpenCode session: its
 * directory is writable and OpenCode's project config in it is not (a project
 * plugin there would run in later sessions and could replace the sandbox).
 */
export function sandboxConfig(sandbox: SandboxSection, workspace: string): SandboxRuntimeConfig {
  if (Object.hasOwn(sandbox, "autoAllowBashIfSandboxed") && typeof sandbox.autoAllowBashIfSandboxed !== "boolean") {
    throw new Error("sandbox.autoAllowBashIfSandboxed must be a boolean")
  }
  const keys = runtimeKeys()
  const shared = Object.fromEntries(Object.entries(sandbox).filter(([key]) => keys.has(key) && key !== "network" && key !== "filesystem"))
  for (const [name, section, lists] of [
    ["filesystem", sandbox.filesystem, ["allowRead", "denyRead", "allowWrite", "denyWrite"]],
    ["network", sandbox.network, ["allowedDomains", "deniedDomains"]],
  ] as const) {
    if (section === undefined) continue
    if (typeof section !== "object" || section === null || Array.isArray(section)) throw new Error(`sandbox.${name} must be an object`)
    for (const key of lists) {
      const value = (section as Record<string, unknown>)[key]
      if (value !== undefined && (!Array.isArray(value) || !value.every((item) => typeof item === "string"))) {
        throw new Error(`sandbox.${name}.${key} must be a list of strings`)
      }
    }
  }
  const fs = sandbox.filesystem ?? {}
  const { unrestricted, ...network } = sandbox.network ?? {}
  if ("httpProxyPort" in network || "socksProxyPort" in network) throw new Error("sandbox.network does not accept external proxy ports")
  if (unrestricted !== undefined && typeof unrestricted !== "boolean") throw new Error("sandbox.network.unrestricted must be a boolean")
  if (unrestricted && ("allowedDomains" in network || "deniedDomains" in network)) throw new Error("sandbox.network.unrestricted cannot be combined with domain rules")
  // Keep the runtime's restriction on resolving write roots through symlinks.
  const writableWorkspace = literalSandboxPath(normalizePathForSandbox(workspace, { literal: true }))
  const config = SandboxRuntimeConfigSchema.parse({
    ...shared,
    network: { allowedDomains: [], deniedDomains: [], ...network, strictAllowlist: true },
    filesystem: {
      allowRead: fs.allowRead ?? [],
      denyRead: [...(fs.denyRead ?? []), ...claudeUnreadable().map(literalSandboxPath)],
      allowWrite: [...(fs.allowWrite ?? []), writableWorkspace],
      denyWrite: [...(fs.denyWrite ?? []), ...protectedPaths(workspace, writableWorkspace).map(literalSandboxPath)],
    },
  })
  // Without allowedDomains sandbox-runtime leaves the network unrestricted, with
  // no proxy; its schema still asks for the key, so it goes after parsing.
  if (unrestricted) delete (config.network as Partial<typeof config.network>).allowedDomains
  return config
}

let ready: Promise<void> | undefined
const processWide = (config: SandboxRuntimeConfig) => JSON.stringify({ ...config, filesystem: undefined })
let applied = ""

/**
 * One sandbox-runtime per process, shared by every session in it: the network
 * part (its proxy, when allowedDomains restricts the network) is process-wide,
 * the filesystem part goes with each command. The proxy refuses destinations
 * outside the allowlist. The
 * command's denials are logged under `commandId` (see denials.ts).
 */
export async function wrapCommand(command: string, shell: string, config: SandboxRuntimeConfig, commandId: string): Promise<string> {
  if (!SandboxManager.isSupportedPlatform()) throw new Error("sandbox-runtime does not support this platform")
  if (!ready) {
    // initialize() ignores its config when sandbox-runtime is already set up,
    // as after OpenCode reloads this plugin, so the config is applied below.
    ready = SandboxManager.initialize(config, async () => false).catch((error) => {
      ready = undefined
      throw error
    })
  }
  await ready
  const key = processWide(config)
  if (key !== applied) {
    SandboxManager.updateConfig(config)
    applied = key
  }
  return SandboxManager.wrapWithSandbox(command, shell, { filesystem: config.filesystem }, undefined, { commandId, commandText: command })
}
