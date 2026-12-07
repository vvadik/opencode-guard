import { randomBytes } from "node:crypto"
import { accessSync, constants, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime"
import { resolvePackageRoot } from "../package-root.ts"
import { type Passes, sameDirectory } from "./escape.ts"

/**
 * The shell OpenCode spawns instead of the real one: a script shipped with the
 * plugin, so the plugin writes no file. OpenCode passes the command to this
 * wrapper with `-c`, and the command it was given is what its permission check, the
 * background task's title and the agent's notice show; so the command stays as
 * written and the per-command wrapping travels in the environment.
 */
export function resolveWrapper(metaUrl = import.meta.url): string {
  const wrapper = join(resolvePackageRoot(metaUrl), "bin", "sandboxed-shell")
  if (!statSync(wrapper).isFile()) throw new Error(`Expected a shell wrapper file at ${wrapper}`)
  accessSync(wrapper, constants.X_OK)
  return wrapper
}

const moduleDirectory = dirname(fileURLToPath(import.meta.url))
export const WRAPPER = join(moduleDirectory, moduleDirectory.endsWith("/sandbox") ? "../../bin/sandboxed-shell" : "../bin/sandboxed-shell")

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** Replaces a command that must not run unconfined. */
export function refuseCommand(reason: string): string {
  return `printf '%s\\n' ${shellQuote(`opencode-guard: ${reason}`)} >&2; exit 126`
}

export interface ShellEvent {
  command: string
  cwd: string
  timeout: number
  shell: string
  env: Record<string, string | undefined>
}

export interface GuardOptions {
  /** Commands the user allowed outside the sandbox. */
  readonly passes: Pick<Passes, "take">
  readonly workspace: string
  /** The session's sandbox config; throws when it cannot be built, so callers fail closed. */
  readonly sandbox: () => SandboxRuntimeConfig
  readonly wrap: (command: string, shell: string, config: SandboxRuntimeConfig, commandId: string) => Promise<string>
  /** Told the id each sandboxed command's denials are recorded under. */
  readonly wrapped?: (command: string, commandId: string) => void
}

// OpenCode 2.3.2 sets the first four in native preparation. The wrapper owns the fifth.
const SESSION_ID_ENV = "OPENCODE_SESSION_ID"
export const WRAPPED_COMMAND_ENV = "OPENCODE_GUARD_COMMAND"
const HOST_ENV = new Set(["AGENT", "OPENCODE", "AI_AGENT", SESSION_ID_ENV, WRAPPED_COMMAND_ENV])
const launchEnvironment = (env: ShellEvent["env"]) => Object.fromEntries(
  Object.entries(env).filter(([key, value]) => value !== undefined && !HOST_ENV.has(key)),
)

function observeSessionID(env: ShellEvent["env"], written: (id: string | undefined) => void): ShellEvent["env"] {
  return new Proxy(env, {
    set(target, key, value) {
      const success = Reflect.set(target, key, value)
      if (success && key === SESSION_ID_ENV) written(value)
      return success
    },
  })
}

/** The native shell tool sets the session ID after all create.before hooks. */
export function observeNativePreparation(event: ShellEvent): ((sessionID: string) => boolean) | undefined {
  const observe = (value: ShellEvent["env"]) => {
    let sessionID: string | undefined
    return { env: observeSessionID(value, (id) => { sessionID = id }), preparedFor: (id: string) => sessionID === id }
  }
  let current = observe(event.env)
  try {
    Object.defineProperty(event, "env", {
      configurable: true,
      enumerable: true,
      get: () => current.env,
      set: (value: ShellEvent["env"]) => { current = observe(value) },
    })
  } catch { return undefined }
  return (id) => event.env === current.env && current.preparedFor(id) && current.env[SESSION_ID_ENV] === id
}

/** OpenCode scans using the chosen shell's dialect. The launcher can replace
 * that shell only if OpenCode will see the same commands and directories. */
async function escapeInvocation(command: string, cwd: string, shell: string, wrapper: string) {
  const [{ ShellParse }, { ShellSelect }, { Effect }] = await Promise.all([
    import("@opencode/core/shell/parse"), import("@opencode/core/shell/select"), import("effect"),
  ])
  const [original, wrapped] = await Promise.all([
    Effect.runPromise(ShellParse.scan(command, shell, cwd)),
    Effect.runPromise(ShellParse.scan(command, wrapper, cwd)),
  ])
  if (!isDeepStrictEqual(original, wrapped)) throw new Error("the sandbox launcher changes OpenCode's shell permission scan")
  return { args: [shell, ...ShellSelect.args(shell, command)], asksNative: wrapped.commands.length > 0 }
}

/**
 * Swaps the shell for the sandbox wrapper rather than rewriting the command, so
 * session history keeps the command as written. Any failure refuses the command.
 * The wrapper launches an approved command outside Seatbelt with the selected
 * shell once the approved launch parameters pass verification.
 */
export async function sandboxShell(event: ShellEvent, options: GuardOptions): Promise<string | undefined> {
  let escapeKey: string | undefined
  try {
    const pass = options.passes.take(event.command, event.cwd, event.timeout, options.workspace)
    if (pass) {
      event.command = pass.command
      escapeKey = pass.key
    }
    const config = options.sandbox()
    const wrapper = resolveWrapper()
    if (pass?.matched) {
      const { launch } = pass
      const { args, asksNative } = await escapeInvocation(launch.command, launch.directory.path, event.shell, wrapper)
      const { path, device, inode } = launch.directory
      const refusal = refuseCommand("the approved shell launch changed before it started")
      // The child checks the physical cwd again, after the host or PTY daemon
      // has changed into it. The path might have been replaced since the hook.
      const outside = [
        `[ "$(/bin/pwd -P && printf .)" = ${shellQuote(path + "\n.")} ] || { ${refusal}; }`,
        `[ "$(/usr/bin/stat -f '%d:%i' .)" = '${device}:${inode}' ] || { ${refusal}; }`,
        `exec ${args.map(shellQuote).join(" ")}`,
      ].join("\n")
      event.cwd = launch.directory.path
      let invalid = false
      let preparing = false
      let timeoutRead = false
      let foregroundNormalized = false
      // The native tool writes the session id immediately before prepare reads
      // the timeout. For commands with no native permission check, that read
      // still distinguishes prepare from a write by an earlier shell hook.
      const observePreparation = (env: ShellEvent["env"]) => observeSessionID(env, () => { preparing = true })
      let env = observePreparation(event.env)
      const approvedEnvironment = launchEnvironment(env)
      const matches = () => !invalid && event.command === launch.command &&
        event.cwd === launch.directory.path && sameDirectory(options.workspace, event.cwd, launch.directory) &&
        isDeepStrictEqual(approvedEnvironment, launchEnvironment(env))
      // The native tool uses the approved timeout in prepare, then clears the
      // process timeout only for foreground calls.
      Object.defineProperties(event, {
        shell: {
          configurable: false,
          get: () => wrapper,
          set: (next: string) => { invalid ||= next !== wrapper },
        },
        env: {
          configurable: false,
          get: () => {
            const prepared = timeoutRead && (launch.background || foregroundNormalized)
            env[WRAPPED_COMMAND_ENV] = prepared && pass.ready() && matches() ? outside : refusal
            return env
          },
          set: (next: ShellEvent["env"]) => { env = observePreparation(next) },
        },
        timeout: {
          configurable: false,
          get: () => {
            timeoutRead ||= preparing
            return foregroundNormalized ? 0 : launch.timeout
          },
          set: (next: number) => {
            if (next === 0 && !launch.background && timeoutRead && pass.ready() && !foregroundNormalized) foregroundNormalized = true
            else if (next !== launch.timeout || foregroundNormalized) invalid = true
          },
        },
      })
      pass.confirm(asksNative ? () => timeoutRead && !foregroundNormalized && matches() : undefined)
      return escapeKey
    }
    const commandId = randomBytes(16).toString("base64url")
    const command = event.command
    event.env[WRAPPED_COMMAND_ENV] = await options.wrap(command, event.shell, config, commandId)
    event.shell = wrapper
    options.wrapped?.(command, commandId)
  } catch (error) {
    delete event.env[WRAPPED_COMMAND_ENV]
    event.command = refuseCommand(`could not sandbox the command, so it was not run (${(error as Error).message})`)
  }
  return escapeKey
}
