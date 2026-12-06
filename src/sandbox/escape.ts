import { randomUUID } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

// In the fields' own descriptions: OpenCode sets the shell tool's description anew for each request.
const UNSANDBOXED = [
  "Every command runs in a sandbox by default. Writes are limited to this session's workspace, configured allowWrite paths, and runtime exceptions for system devices and /tmp/claude scratch space. Protected paths and denyWrite rules still apply. Writes in ~/.npm/_logs and ~/.claude/debug require workspace coverage or an explicit allowWrite rule. Reads and network access follow the sandbox settings.",
  "Set this to true to run the command outside the sandbox, only after a command just failed because the sandbox blocked it and it really has to run unconfined.",
  "Signs that the sandbox blocked it: a `<sandbox_violations>` block after the output, which lists what was denied; `Operation not permitted` on a file or network operation; a setuid program such as `ps` refusing to run; a connection the settings block. Commands also fail for reasons that have nothing to do with the sandbox (missing files, wrong arguments, network trouble); those are not a reason to leave it.",
  "When the sandbox caused the failure, run the command again with this set, rather than asking in prose first or working around the sandbox: the call itself asks the user before it runs.",
  "A block on a credential, a file or a host the task does not involve is the sandbox doing its job: tell the user instead of retrying.",
].join(" ")

const EXPLANATION =
  "Required with `unsandboxed`, and shown to the user above the command: write it so the user can decide from it alone. One or two plain sentences in the user's language, not a list or labeled fields, that cover all three: what the command is for; why it has to run outside the sandbox; and what it changes or reaches there (the files and directories it writes or deletes, the hosts it connects to, the processes or services it starts or stops), or, when it changes nothing, that it is read-only."

type Field = { annotate(annotations: { description: string }): Field }
type Struct = { fields?: Record<string, Field>; mapFields?: (map: (fields: Record<string, Field>) => Record<string, Field>) => unknown }

/**
 * OpenCode's shell input with `unsandboxed` and `explanation` added, so the
 * agent sees them; undefined when the input is not the Effect struct this
 * expects. Each new field is an existing one described anew, so it comes from
 * the same Effect as OpenCode's own.
 */
export function escapeInput(input: unknown): unknown {
  const struct = input as Struct | undefined
  const { background, workdir } = struct?.fields ?? {}
  if (typeof struct?.mapFields !== "function" || typeof background?.annotate !== "function" || typeof workdir?.annotate !== "function") return undefined
  return struct.mapFields((fields) => ({
    ...fields,
    unsandboxed: background.annotate({ description: UNSANDBOXED }),
    explanation: workdir.annotate({ description: EXPLANATION }),
  }))
}

const MARK = "# opencode-guard unsandboxed "
const PASSES = Symbol.for("opencode-guard.escape-approvals")
const PASS_TTL_MS = 60_000

interface Directory {
  readonly path: string
  readonly device: bigint
  readonly inode: bigint
}

/** Resolve workdir as OpenCode does, then identify the actual local directory. */
export function shellDirectory(workspace: string, workdir: string): Directory {
  const expanded = workdir === "~" ? homedir() : workdir.startsWith("~/") ? join(homedir(), workdir.slice(2)) : workdir
  const path = realpathSync.native(resolve(workspace, expanded))
  const stat = statSync(path, { bigint: true })
  if (!stat.isDirectory()) throw new Error(`Working directory is not a directory: ${path}`)
  return { path, device: stat.dev, inode: stat.ino }
}

export function sameDirectory(workspace: string, workdir: string, expected: Directory): boolean {
  try {
    const actual = shellDirectory(workspace, workdir)
    return actual.path === expected.path && actual.device === expected.device && actual.inode === expected.inode
  } catch {
    return false
  }
}

interface Launch {
  readonly command: string
  readonly directory: Directory
  readonly timeout: number
  readonly background: boolean
}

interface Pass {
  readonly key: string
  readonly launch: Launch
  readonly resources: readonly string[]
  readonly token: string
  readonly expired: () => boolean
  readonly inputMatches: () => boolean
  timer: ReturnType<typeof setTimeout>
  revoked: boolean
  ready: boolean
  checkNative?: () => boolean
}

type Call = Pass | WeakRef<Pass>

/**
 * The marker only locates an approval. The complete launch must still match.
 * Both indexes live across plugin reloads. Only the launch gets to arm the
 * native permission shortcut, and the native permission check consumes it.
 */
export function createPasses(ttl = PASS_TTL_MS, now = Date.now) {
  type Index = { tokens: Map<string, Pass>; calls: Map<string, Call> }
  const shared = globalThis as { [PASSES]?: Index & { cleanup: FinalizationRegistry<{ key: string; ref: WeakRef<Pass> }> } }
  const { tokens, calls, cleanup } = (shared[PASSES] ??= (() => {
    const calls = new Map<string, Call>()
    const cleanup = new FinalizationRegistry<{ key: string; ref: WeakRef<Pass> }>(({ key, ref }) => {
      if (calls.get(key) === ref) calls.delete(key)
    })
    return { tokens: new Map(), calls, cleanup }
  })())
  const lookup = (key: string) => {
    const call = calls.get(key)
    return call instanceof WeakRef ? call.deref() : call
  }
  const live = (pass: Pass) => !pass.revoked && !pass.expired()
  const revoke = (pass: Pass) => {
    pass.revoked = true
    delete pass.checkNative
    clearTimeout(pass.timer)
    tokens.delete(pass.token)
    // Keep the weak call entry while the launcher is in flight. A late native
    // check must still see a revoked escape, even after its deadline passed.
    if (calls.get(pass.key) === pass) calls.delete(pass.key)
  }
  return {
    grant(key: string, launch: Launch, resources: readonly string[], inputMatches = () => true): string {
      const previous = lookup(key)
      if (previous) revoke(previous)
      const token = randomUUID()
      const deadline = now() + ttl
      const pass: Pass = {
        key, launch, resources, token, inputMatches, expired: () => now() >= deadline,
        revoked: false, ready: false,
        timer: setTimeout(() => revoke(pass), ttl).unref(),
      }
      calls.set(key, pass)
      tokens.set(token, pass)
      return `${MARK}${token}\n${launch.command}`
    },
    take(command: string, cwd: string, timeout: number, workspace: string) {
      const end = command.indexOf("\n")
      if (!command.startsWith(MARK) || end === -1) return
      const token = command.slice(MARK.length, end)
      const pass = tokens.get(token)
      if (!pass) return
      tokens.delete(token)
      const body = command.slice(end + 1)
      const { launch } = pass
      if (!live(pass) || body !== launch.command || timeout !== launch.timeout ||
        !pass.inputMatches() || !sameDirectory(workspace, cwd, launch.directory)) {
        return { key: pass.key, command: body, matched: false as const }
      }
      const ref = new WeakRef(pass)
      calls.set(pass.key, ref)
      cleanup.register(pass, { key: pass.key, ref })
      return {
        key: pass.key, command: body, matched: true as const, launch,
        confirm(checkNative?: () => boolean) {
          if (!live(pass)) return
          if (checkNative) pass.checkNative = checkNative
          else pass.ready = true
        },
        ready: () => live(pass) && pass.ready,
      }
    },
    /** Undefined means no escape approval is known for this call. */
    nativeCheck(key: string, resources: readonly string[], eligible: boolean): boolean | undefined {
      const pass = lookup(key)
      if (!pass) return
      if (!eligible || !live(pass) || !pass.checkNative) return false
      const checkNative = pass.checkNative
      delete pass.checkNative
      const verified = checkNative() &&
        resources.length === pass.resources.length && resources.every((resource, index) => resource === pass.resources[index])
      if (verified) pass.ready = true
      else revoke(pass)
      return verified
    },
    revoke(key: string) {
      const pass = lookup(key)
      if (pass) revoke(pass)
    },
  }
}

export type Passes = ReturnType<typeof createPasses>

/** A shell call's input as the agent sent it. */
export interface ShellCall {
  readonly command?: unknown
  readonly workdir?: unknown
  readonly background?: unknown
  readonly timeout?: unknown
  readonly unsandboxed?: unknown
  readonly explanation?: unknown
  readonly [key: string]: unknown
}

/** Only the shell tool's known fields may be included in a review. */
export function observedShellInput(input: unknown) {
  if (typeof input !== "object" || input === null) return null
  const { command, workdir, background, timeout, unsandboxed, explanation } = input as ShellCall
  return {
    ...(typeof command === "string" && { command }),
    ...(typeof workdir === "string" && { workdir }),
    ...(typeof background === "boolean" && { background }),
    ...(typeof timeout === "number" && Number.isFinite(timeout) && { timeout }),
    ...(typeof unsandboxed === "boolean" && { unsandboxed }),
    ...(unsandboxed === true && typeof explanation === "string" && { explanation }),
  }
}

export interface ShellReview {
  readonly observed_input: ReturnType<typeof observedShellInput>
  readonly proposed_launch?: { command: string; cwd: string; background: boolean; timeout_ms: number }
  readonly native_invocation: {
    readonly command: string
    readonly cwd: string | null
    readonly timeout_ms: number | null
    readonly background: null
    readonly background_input: boolean | null
    readonly sandbox_wrapper_selected: true | null
    readonly guard_wrapped_command?: string
  } | null
}

export interface EscapeOptions {
  /**
   * Returns the marked command when OpenCode's permission check allows the
   * call. A `Tool.Error` provides a denial message for the agent. The native
   * error from a plain rejection ends the agent's step.
   */
  readonly authorize: (command: string, workdir: string | undefined, explanation: string) => Promise<string>
}

/** True for the error a denied permission check rejects with: its message is for the agent. */
function isToolError(error: unknown): error is Error {
  return typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "Tool.Error"
}

/**
 * The shell call's input for OpenCode's shell tool, which knows neither field:
 * without `unsandboxed: true` the two fields go and the command runs sandboxed;
 * with it, once the user allows it, the command carries a pass out of the
 * sandbox. Throws, and nothing runs, when the call cannot be asked about, is
 * denied or is declined: the message goes back to the agent, except that a
 * prompt declined without a word throws OpenCode's own error, which ends the
 * agent's step.
 */
export async function escapeShell(input: ShellCall, options: EscapeOptions): Promise<Record<string, unknown>> {
  const { unsandboxed, explanation, ...rest } = input
  if (unsandboxed !== true) return rest
  const command = typeof rest.command === "string" ? rest.command : ""
  const workdir = typeof rest.workdir === "string" ? rest.workdir : undefined
  const said = typeof explanation === "string" ? explanation.trim() : ""
  if (!command.trim()) throw new Error("No command to run.")
  if (!said) throw new Error("Explain what the command is for, why it has to run outside the sandbox, and what it changes there; the user decides from that.")
  if (rest.workdir !== undefined && workdir === undefined) throw new Error("Working directory must be a string.")
  try {
    return { ...rest, command: await options.authorize(command, workdir, said) }
  } catch (error) {
    // A denial, or the user declining with a word, goes back to the agent. Declined
    // without one, OpenCode's own error goes on as it is: it ends the agent's step.
    if (isToolError(error)) throw new Error(error.message)
    throw error
  }
}

/** Options for OpenCode's shell scanner. */
export interface SplitOptions {
  /** The shell the command is for: PowerShell parses as PowerShell, any other shell as bash. */
  readonly shell: string
  /** The directory the command runs in; OpenCode resolves the directories `cd` names from it. */
  readonly cwd: string
}

/**
 * A command's parts, as OpenCode's shell tool lists them before it asks: its
 * own parser, `ShellParse.scan` from `@opencode/core`, pinned to OpenCode's
 * version. Each scanned command is a part, with its redirections
 * and here-document body; `cd` and the like are not, and a command
 * substitution's command is one of its own. Where OpenCode would find no part
 * (only `cd` or `export`) or fail to parse, it would not ask, but leaving the
 * sandbox always asks: the whole command is the one part.
 */
export async function splitCommands(command: string, options: SplitOptions): Promise<string[]> {
  const parts = await nativeShellResources(command, options)
  return parts.length > 0 ? parts : [command.trim()]
}

/** The resources a native shell check uses. An empty scan supplies no evidence for that check. */
export async function nativeShellResources(command: string, options: SplitOptions): Promise<string[]> {
  // Loaded on first use: it brings much of OpenCode's core with it (about 60 MB).
  const [{ ShellParse }, { Effect }] = await Promise.all([import("@opencode/core/shell/parse"), import("effect")])
  const parsed = await Effect.runPromise(ShellParse.scan(command, options.shell, options.cwd)).catch(() => undefined)
  return parsed?.commands.map((part) => part.resource) ?? []
}
