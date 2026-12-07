import { randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import { createPasses, escapeInput, escapeShell, nativeShellResources, observedShellInput, type Passes, type ShellCall, shellDirectory, type ShellReview, splitCommands } from "./escape.ts"
import { type GuardOptions, observeNativePreparation, refuseCommand, sandboxShell, WRAPPED_COMMAND_ENV } from "./guard.ts"
import { type Denials, systemDenials } from "./denials.ts"
import { autoAllowsSandboxed, sandboxConfig, sandboxSection, wrapCommand } from "./sandbox.ts"
import { blocked, boundedViolations, SANDBOX_VIOLATIONS, withViolations } from "./violations.ts"
import { protectedEdits, writableEdits } from "./paths.ts"
import { EDIT_TARGET_DENIED, type FileEditLookup } from "./file-edits.ts"
import { STAND_IN } from "../autoreview/memory.ts"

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
  readonly fileEdits?: FileEditLookup
}

/** A comment used once to link the native shell invocation to its tool call. */
const CORRELATION = "# opencode-guard run "
const CALL_TTL_MS = 60_000
const DEFAULT_SHELL_TIMEOUT_MS = 120_000 // OpenCode 2.3.2 direct shell tool

interface ShellRun {
  marker?: string
  input: ShellReview["observed_input"]
  backgroundInput: () => boolean | null
  invocation?: (sessionID: string) => ShellReview["native_invocation"]
  checkSandboxed?: (event: PermissionEvaluation) => Promise<boolean>
  commandId?: string
}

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
  // An escape proposal exists only during the permission request we issue.
  const escapes = new Map<string, { explanation: string; review: ShellReview }>()
  const runs = new Map<string, ShellRun>()
  const markers = new Map<string, string>()
  const guard: GuardOptions = {
    passes,
    workspace: options.workspace,
    sandbox: config,
    wrap: wrapCommand,
  }

  await ctx.shell.hook("create.before", async (event) => {
    const end = event.command.indexOf("\n")
    const marker = end !== -1 && event.command.startsWith(CORRELATION) ? event.command.slice(CORRELATION.length, end) : undefined
    const key = marker === undefined ? undefined : markers.get(marker)
    let run = key === undefined ? undefined : runs.get(key)
    if (run && marker !== undefined) {
      markers.delete(marker)
      event.command = event.command.slice(end + 1)
    }
    const sandboxRun = run
    let wrapped: { command: string; shell: string; payload: string } | undefined
    const escapeKey = await sandboxShell(event, { ...guard, wrapped: (command, commandId) => {
      if (sandboxRun?.marker !== undefined) {
        denials.watch(commandId)
        sandboxRun.commandId = commandId
      }
      const payload = event.env[WRAPPED_COMMAND_ENV]
      if (payload) wrapped = { command, shell: event.shell, payload }
    } })
    run ??= escapeKey === undefined ? undefined : runs.get(escapeKey)
    if (!run) return
    const backgroundInput = run.backgroundInput
    const preparedFor = sandboxRun && observeNativePreparation(event)
    const selectedWrapper = () => wrapped?.shell === event.shell &&
      Object.prototype.propertyIsEnumerable.call(event.env, WRAPPED_COMMAND_ENV) &&
      wrapped.payload === event.env[WRAPPED_COMMAND_ENV] ? wrapped : undefined
    if (sandboxRun && key !== undefined && preparedFor && ctx.location.workspaceID === undefined) {
      const check = async (permission: PermissionEvaluation) => {
        const wrapper = selectedWrapper()
        const cwd = event.cwd
        if (!wrapper || event.command !== wrapper.command || !isAbsolute(cwd) || !preparedFor(permission.sessionID)) return false
        const resources = await nativeShellResources(wrapper.command, { cwd, shell: wrapper.shell }).catch(() => [])
        if (resources.length === 0 || resources.length !== permission.resources.length ||
          !resources.every((resource, index) => resource === permission.resources[index])) return false
        if (runs.get(key) !== sandboxRun || sandboxRun.checkSandboxed !== check || selectedWrapper() !== wrapper ||
          event.command !== wrapper.command || event.cwd !== cwd || !preparedFor(permission.sessionID)) return false
        delete sandboxRun.checkSandboxed
        return true
      }
      sandboxRun.checkSandboxed = check
    }
    // OpenCode resolves cwd and scans this invocation after all shell hooks.
    run.invocation = (sessionID) => {
      if (sandboxRun && !preparedFor?.(sessionID)) return null
      let cwd: string | null = null
      try {
        if (ctx.location.workspaceID === undefined) cwd = shellDirectory(options.workspace, event.cwd).path
      } catch { /* A physical directory was not verified. */ }
      const sandboxWrapper = selectedWrapper()
      return {
        command: event.command, cwd, timeout_ms: Number.isFinite(event.timeout) ? event.timeout : null,
        background: null, background_input: backgroundInput(),
        sandbox_wrapper_selected: sandboxWrapper ? true : null,
        ...(sandboxWrapper && sandboxWrapper.command !== event.command && { guard_wrapped_command: sandboxWrapper.command }),
      }
    }
  })
  // This module's own request always asks, whatever the rules say for `shell`,
  // and shows the agent's explanation above the command. A native ask can
  // reuse a verified escape or skip review for a matching sandboxed launch.
  await ctx.permission.hook("evaluate", async (event) => {
    if (event.effect === "deny") return
    if (event.action === "edit") {
      const edit = options.fileEdits?.(event)
      const paths = edit?.paths ?? event.resources
      const sameResources = edit !== undefined && edit.resources.every((resource, index) => resource === event.resources[index])
      const matches = sameResources && edit.resources.length === event.resources.length
      // T3's stand-in card appends a display row; auto review validates its token.
      const standIn = sameResources && edit.resources.length + 1 === event.resources.length && typeof event.metadata?.[STAND_IN] === "string"
      if ((edit && !matches && !standIn) || protectedEdits(paths, options.workspace) || (matches && !edit.captureTargets())) {
        event.effect = "deny"
        event.message = EDIT_TARGET_DENIED
      } else if (standIn) event.effect = "ask"
      else if (event.effect === "ask" && (matches || (options.fileEdits === undefined && event.source === undefined))) {
        try {
          const section = sandboxSection(options.section())
          if (section.autoAllowEditInWritablePaths === true && writableEdits(paths, options.workspace, sandboxConfig(section, options.workspace).filesystem)) event.effect = "allow"
        } catch { /* Unknown settings leave the request to the original permission and review flow. */ }
      }
      return
    }
    const key = event.source?.type === "tool" ? callKey(event.sessionID, event.source.messageID, event.source.id) : undefined
    const explanation = event.action === "shell" && key !== undefined ? escapes.get(key)?.explanation : undefined
    if (explanation !== undefined) {
      event.message = explanation
      event.effect = "ask"
    } else if (event.action === "shell") {
      const native = event.metadata === undefined
      const verified = key === undefined ? undefined : passes.nativeCheck(key, event.resources, native)
      const check = native && key !== undefined ? runs.get(key)?.checkSandboxed : undefined
      if (event.effect === "ask" && (verified ?? (check !== undefined && autoAllow() && await check(event)))) event.effect = "allow"
    }
  })
  // A shell call asking to leave the sandbox asks here, before OpenCode decodes
  // the input: the shell tool knows neither field.
  await ctx.tool.hook("execute.before", async (event) => {
    if (event.tool !== "shell" || typeof event.input !== "object" || event.input === null) return
    const key = callKey(event.sessionID, event.messageID, event.id)
    const raw = event.input as ShellCall
    const inputObserved = observedShellInput(raw)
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
        escapes.set(key, { explanation, review: {
          observed_input: inputObserved,
          proposed_launch: { command, cwd: directory.path, background, timeout_ms: launch.timeout },
          native_invocation: null,
        } })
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
          escapes.delete(key)
        }
      },
    })
    if (typeof input.command === "string") {
      const marker = raw.unsandboxed === true ? undefined : randomUUID()
      const run: ShellRun = {
        input: inputObserved,
        backgroundInput: () => {
          const background = (event.input as ShellCall | null)?.background
          return typeof background === "boolean" ? background : null
        },
        ...(marker !== undefined && { marker }),
      }
      runs.set(key, run)
      setTimeout(() => {
        if (marker !== undefined) markers.delete(marker)
        if (!run.invocation && runs.get(key) === run) runs.delete(key)
      }, CALL_TTL_MS).unref()
      if (marker !== undefined) {
        markers.set(marker, key)
        input.command = `${CORRELATION}${marker}\n${input.command}`
      }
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
    if (run.marker !== undefined) markers.delete(run.marker)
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
    shellReview(event: PermissionEvaluation): ShellReview | undefined {
      if ((event.action !== "shell" && event.action !== "external_directory") || event.source?.type !== "tool") return
      const key = callKey(event.sessionID, event.source.messageID, event.source.id)
      const escape = event.action === "shell" ? escapes.get(key) : undefined
      if (escape) return escape.review
      const run = runs.get(key)
      if (run) return { observed_input: run.input, native_invocation: run.invocation?.(event.sessionID) ?? null }
    },
    /** Deny rules and credential paths the reviewer cannot read in their original form. */
    unreadable: () => {
      const { filesystem, credentials } = config()
      // The runtime treats denied paths as denyRead rules and masked paths as literal files.
      return [...filesystem.denyRead, ...(credentials?.files ?? []).map(({ mode, path }) =>
        mode === "mask" ? { literal: path } : path)]
    },
    writeScope: () => {
      const { allowWrite, denyWrite } = config().filesystem
      return { allowWrite, denyWrite }
    },
  }
}
