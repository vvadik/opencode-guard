import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { createPasses, escapeInput, escapeShell, type Passes, type ShellCall, shellDirectory, splitCommands } from "./escape.ts"
import { type GuardOptions, refuseCommand, sandboxShell } from "./guard.ts"
import { type Denials, systemDenials } from "./denials.ts"
import { autoAllowsSandboxed, sandboxConfig, sandboxSection, wrapCommand } from "./sandbox.ts"
import { blocked, boundedViolations, SANDBOX_VIOLATIONS, withViolations } from "./violations.ts"
import { protectedEdits, writableEdits } from "./paths.ts"

/**
 * The sandbox module: runs OpenCode's shell commands in Claude Code's sandbox,
 * and adds two fields to the shell tool for a command the sandbox blocks. With
 * `unsandboxed: true` and an `explanation` the call always asks, as OpenCode's
 * shell asks, then the shell tool runs the command with a pass out of the
 * sandbox. Whatever answers that request (the user, or another module's hook)
 * is not this module's concern. An optional permission shortcut lets file
 * edits share the configured writable paths before auto review runs.
 */

export interface SandboxOptions {
  /** The session's own directory, the only writable workspace. */
  readonly workspace: string
  /** The `sandbox` section of the plugin's config, read on every use so edits apply without a reload. */
  readonly section: () => unknown
  /** What Seatbelt denied each sandboxed command; read from the system log by default. */
  readonly denials?: Denials
  readonly passes?: Passes
}

/**
 * The agent's explanation for each call asking to leave the sandbox, kept only
 * while this module's own request is out: the shell's own permission check,
 * later in the same call, carries the same call but is not this request.
 */
const CORRELATION = "# opencode-guard run "
const CALL_TTL_MS = 60_000
const DEFAULT_SHELL_TIMEOUT_MS = 120_000 // OpenCode 2.3.2 direct shell tool

/**
 * How long the end of a command that failed for lack of permission waits for
 * Seatbelt's log of what it denied: the log usually comes within 25 ms of the
 * exit, later on a busy machine.
 */
const LOG_WAIT_MS = 2_000
/** Output of a command refused something, which may be the sandbox. */
const REFUSED = /operation not permitted|permission denied/i

export async function setupSandbox(ctx: Plugin.Context, options: SandboxOptions) {
  const callKey = (sessionID: string, messageID: string | undefined, id: string) => JSON.stringify([options.workspace, sessionID, messageID, id])
  const passes = options.passes ?? createPasses()
  const config = () => sandboxConfig(sandboxSection(options.section()), options.workspace)
  /** False when the section cannot be read: such a command is refused anyway. */
  const autoAllow = () => {
    try {
      const section = sandboxSection(options.section())
      sandboxConfig(section, options.workspace)
      return autoAllowsSandboxed(section)
    } catch {
      return false
    }
  }
  const denials = options.denials ?? systemDenials()
  const explanations = new Map<string, string>()
  const runs = new Map<string, { marker: string; commandId?: string }>()
  const markers = new Map<string, string>()
  const guard: GuardOptions = {
    passes,
    workspace: options.workspace,
    sandbox: config,
    wrap: wrapCommand,
  }

  await ctx.shell.hook("create.before", (event) => {
    if (!event.command.startsWith(CORRELATION)) return sandboxShell(event, guard)
    const end = event.command.indexOf("\n")
    if (end === -1) return sandboxShell(event, guard)
    const marker = event.command.slice(CORRELATION.length, end)
    const key = markers.get(marker)
    const run = key !== undefined ? runs.get(key) : undefined
    if (!run) return sandboxShell(event, guard)
    markers.delete(marker)
    event.command = event.command.slice(end + 1)
    return sandboxShell(event, { ...guard, wrapped: (_, commandId) => {
      denials.watch(commandId)
      run.commandId = commandId
    } })
  })
  // This module's own request always asks, whatever the rules say for `shell`,
  // and shows the agent's explanation above the command. OpenCode's own check
  // of a shell call goes ahead unless a rule denies it: the command runs
  // sandboxed, or carries a pass this module's request already granted. So
  // rules a client writes on the session (`*: ask`) cannot make every command
  // ask; only `autoAllowBashIfSandboxed: false` leaves it to the rules.
  await ctx.permission.hook("evaluate", (event) => {
    if (event.effect === "deny") return
    if (event.action === "edit" && protectedEdits(event.resources, options.workspace)) {
      event.effect = "deny"
      event.message = "opencode-guard: editing a protected path or ambiguous target is denied"
      return
    }
    const key = event.source?.type === "tool" ? callKey(event.sessionID, event.source.messageID, event.source.id) : undefined
    const explanation = event.action === "shell" && key !== undefined ? explanations.get(key) : undefined
    if (explanation !== undefined) {
      event.message = explanation
      event.effect = "ask"
    } else if (event.action === "shell") {
      const verified = key !== undefined ? passes.nativeCheck(key, event.resources, event.metadata === undefined) : undefined
      if (event.effect === "ask" && (verified ?? autoAllow())) event.effect = "allow"
    } else if (event.action === "edit" && event.effect === "ask") {
      try {
        const section = sandboxSection(options.section())
        if (section.autoAllowEditInWritablePaths === true && writableEdits(event.resources, options.workspace, sandboxConfig(section, options.workspace).filesystem)) event.effect = "allow"
      } catch { /* Unknown settings leave the request to the original permission and review flow. */ }
    }
  })
  // A shell call asking to leave the sandbox asks here, before OpenCode decodes
  // the input: the shell tool knows neither field.
  await ctx.tool.hook("execute.before", async (event) => {
    if (event.tool !== "shell" || typeof event.input !== "object" || event.input === null) return
    const key = callKey(event.sessionID, event.messageID, event.id)
    const raw = event.input as ShellCall
    try {
      config()
    } catch (error) {
      const { unsandboxed: _, explanation: __, ...rest } = raw
      event.input = { ...rest, command: refuseCommand(`invalid sandbox configuration (${(error as Error).message})`) }
      return
    }
    const input = await escapeShell(raw, {
      // Asked as OpenCode's shell asks, with its own parts, so the prompt is
      // the one any command gets. The call's input goes in `metadata.input`,
      // as an MCP call's does, for whatever reviews the request.
      authorize: async (command, workdir, explanation) => {
        const directory = shellDirectory(options.workspace, workdir ?? ".")
        const timeout = typeof raw.timeout === "number" ? raw.timeout : 0
        const background = raw.background === true
        const launch = { command, directory, background, timeout: background ? timeout : timeout || DEFAULT_SHELL_TIMEOUT_MS }
        const resources = await splitCommands(command, {
          shell: process.env.SHELL ?? "/bin/zsh",
          cwd: directory.path,
        })
        explanations.set(key, explanation)
        try {
          await ctx.permission.assert({
            sessionID: event.sessionID,
            agent: event.agent,
            action: "shell",
            resources,
            metadata: { input: { command, workdir: directory.path, ...(background && { background }), ...(raw.timeout !== undefined && { timeout }), unsandboxed: true, explanation } },
            // No `save`: without it the prompt offers no "always allow", so every command asks.
            source: { type: "tool", messageID: event.messageID, id: event.id },
          })
          // The shell event exposes the effective timeout, but not whether a
          // later execute.before hook switched the tool to background mode.
          return passes.grant(key, launch, resources, () =>
            event.tool === "shell" && ((event.input as ShellCall | null)?.background === true) === background)
        } finally {
          explanations.delete(key)
        }
      },
    })
    if (raw.unsandboxed !== true && typeof input.command === "string") {
      const marker = randomUUID()
      markers.set(marker, key)
      runs.set(key, { marker })
      setTimeout(() => {
        if (markers.delete(marker)) runs.delete(key)
      }, CALL_TTL_MS).unref()
      input.command = `${CORRELATION}${marker}\n${input.command}`
    }
    event.input = input
  })
  // The call's end: what the sandbox blocked goes after the output, with how to
  // leave it. A command moved to the background has not ended; it is left out.
  // Seatbelt's log can trail the command's exit, so a command whose output
  // says it was refused something waits a little for it; others do not wait.
  // What goes after the output is only ever what the log recorded.
  await ctx.tool.hook("execute.after", async (event) => {
    if (event.tool !== "shell") return
    const key = callKey(event.sessionID, event.messageID, event.id)
    passes.revoke(key)
    const run = runs.get(key)
    if (!run) return
    runs.delete(key)
    markers.delete(run.marker)
    const { commandId } = run
    if (commandId === undefined) return
    try {
      if (event.status !== "completed") return
      const metadata = event.result.metadata as { status?: unknown; exit?: unknown } | undefined
      if (metadata?.status === "running") return
      let lines = blocked(denials.seen(commandId))
      const content = event.result.content
      const output = typeof content === "string" ? content : (content ?? []).map((part) => ("text" in part ? part.text : "")).join("\n")
      const refused = metadata?.exit !== 0 && REFUSED.test(output)
      for (let waited = 0; lines.length === 0 && refused && waited < LOG_WAIT_MS; waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        lines = blocked(denials.seen(commandId))
      }
      lines = boundedViolations(lines)
      if (lines.length > 0) event.result = {
        ...event.result,
        metadata: { ...event.result.metadata, [SANDBOX_VIOLATIONS]: lines },
        content: withViolations(lines, event.result.content),
      }
    } finally {
      denials.release(commandId)
    }
  })
  await ctx.tool.transform((editor) => {
    editor.update("shell", (tool) => {
      const input = escapeInput(tool.input)
      if (input !== undefined) tool.input = input as typeof tool.input
    })
  })
  return {
    /** The paths the sandbox keeps unreadable; throws when its settings cannot be read. */
    unreadable: (): readonly string[] => config().filesystem.denyRead,
    writeScope: () => {
      const { allowWrite, denyWrite } = config().filesystem
      return { allowWrite, denyWrite }
    },
  }
}
