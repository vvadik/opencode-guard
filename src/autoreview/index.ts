import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import type { Session } from "@opencode/schema/session"
import type { ShellReview } from "../sandbox/escape.ts"
import { atPath, type AutoReviewConfig, type ModelRef, loadAutoReview, readEscalationMode } from "./config.ts"
import { words } from "./i18n.ts"
import { logReview, type PermissionDecision, type ReviewStats } from "./log.ts"
import { look, readDenied, type ReadRule } from "./look.ts"
import { isRememberPattern, memoryPrefix, rememberedPermissions, rememberPattern, STAND_IN } from "./memory.ts"
import { Processes } from "./processes.ts"
import { type T3ThreadMode, t3ThreadMode } from "./t3.ts"
import {
  actionLine,
  instructions,
  type Instruction,
  LOOK_ROUNDS,
  type Outcome,
  REVIEW_TIMEOUT_MS,
  type Review,
  type WriteScope,
  approxTokens,
  reviewProgress,
  renderTranscript,
  reviewPrompt,
  runReview,
  transcriptEntries,
  truncate,
  withTimeout,
} from "./review.ts"

/**
 * The auto review module: with auto review on, takes over every permission request
 * that would prompt, whoever raised it. A model reviews it first under the
 * user's rules and baseline security rules (see review.ts), allowing or
 * denying it directly, or asking on a prompt this module raises: the same action,
 * resources and details. "Always allow" records the decision for this session's
 * later reviews, never a rule allowing the real resources. With auto review off
 * the module leaves every request to OpenCode. Under T3 Code only a thread in
 * T3's Auto mode is reviewed: T3 writes the same ask rules for Auto and
 * Supervised, so this module is what Auto means for OpenCode there, and the
 * other modes stay T3's own prompts (t3.ts).
 */

export interface AutoReviewOptions {
  /** The session's own directory: the reviewer's working directory. */
  readonly workspace: string
  /** The `autoReview` section of the plugin's config, read on every request so edits apply at once. */
  readonly section: () => unknown
  /** Paths the reviewer must not read. If absent or throwing, file access is unavailable. */
  readonly unreadable?: () => readonly ReadRule[]
  /** The bound edit's request and physical paths, while its targets still match the preview. */
  readonly editPreviewPaths?: (event: PermissionEvaluation) => readonly string[] | undefined
  /** The runtime's filesystem settings, as facts rather than additional permission. */
  readonly writeScope?: () => WriteScope
  readonly shellReview?: (event: PermissionEvaluation) => ShellReview | undefined
  /** Effect-backed generation, since OpenCode's Promise adapter ignores request cancellation. */
  readonly generate?: (input: { prompt: string; model: ModelRef }, signal: AbortSignal) => Promise<{ text: string }>
  readonly context?: (sessionID: string, signal: AbortSignal) => Promise<readonly unknown[]>
  readonly sessionInfo?: (sessionID: string, signal: AbortSignal) => Promise<Pick<Session.Info, "id" | "parentID" | "fork">>
  /** How T3's thread mode is read; tests replace T3's state database. */
  readonly t3Mode?: (sessionID: string) => T3ThreadMode | Promise<T3ThreadMode>
}

/** The card's review line: the feature's own name, then the review's reason in the chat's language. */
const REVIEW = "Auto review: "
/** T3 Code names the MCP server it adds for a thread `t3-code-<thread>`. */
const T3_MCP_PREFIX = "t3-code-"
/** True for the error a denied permission check rejects with: its message is for the agent. */
function isToolError(error: unknown): error is Error {
  return typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "Tool.Error"
}

/** The tool's output with `line` above it, as text or as the first part. */
export function withFirstLine<Part>(line: string, content: string | readonly Part[] | undefined): string | (Part | { type: "text"; text: string })[] {
  if (content === undefined) return line
  return typeof content === "string" ? `${line}\n${content}` : [{ type: "text", text: line }, ...content]
}

export async function setupAutoReview(ctx: Plugin.Context, options: AutoReviewOptions) {
  const { workspace } = options
  const say = words
  /** This module's own prompts, by the token in their details. */
  type StandIn = {
    message: string
    sessionID: string
    action: string
    /** The real targets, which the receipt and later reviews keep. */
    resources: readonly string[]
    /** What the prompt asks for: the real targets, plus the message where the host's card cannot show it. */
    shown: readonly string[]
    details: string
    requestID?: string
    reply?: string
    receipt: ReturnType<typeof Promise.withResolvers<void>>
  }
  const standIns = new Map<string, StandIn>()
  const pending = new Map<string, StandIn>()
  /** Calls whose request the review let through, so their output says so. */
  const approved = new Set<string>()
  const processes = new Processes()
  const subscription = new AbortController()
  void (async () => {
    for await (const event of ctx.event.subscribe({ signal: subscription.signal })) {
      processes.update(event)
      if (event.type === "permission.asked") {
        const token = event.data.metadata?.[STAND_IN]
        const stand = typeof token === "string" ? standIns.get(token) : undefined
        if (stand && stand.sessionID === event.data.sessionID) {
          stand.requestID = event.data.id
          pending.set(event.data.id, stand)
        }
      } else if (event.type === "permission.replied") {
        const stand = pending.get(event.data.requestID)
        if (!stand || stand.sessionID !== event.data.sessionID) continue
        pending.delete(event.data.requestID)
        stand.reply = event.data.reply
        try {
          if (event.data.reply === "always") await ctx.storage.set(`${memoryPrefix(stand.sessionID)}${event.data.requestID}`, {
            time: new Date().toISOString(), requestID: event.data.requestID,
            action: stand.action, resources: [...stand.resources], details: stand.details, message: stand.message,
          })
          stand.receipt.resolve()
        } catch (error) { stand.receipt.reject(error) }
      }
    }
  })().catch((error) => {
    for (const stand of standIns.values()) stand.receipt.reject(error)
  }).finally(() => {
    processes.running.clear()
    for (const stand of standIns.values()) stand.receipt.reject(new Error("Permission event stream ended."))
  })

  /** The `autoReview` section, or why it cannot be used; undefined when off. */
  function autoReview() {
    let raw: unknown
    try {
      raw = options.section()
      return { config: loadAutoReview(raw), escalationMode: readEscalationMode(raw) }
    } catch (error) {
      return { config: error instanceof Error ? error : new Error(String(error)), escalationMode: readEscalationMode(raw) }
    }
  }

  /**
   * Whether the host is T3 Code. It adds one MCP server per thread,
   * `t3-code-<thread>`, and its approval card draws only the request's
   * resources and never its message: that server names the host, and t3.ts
   * reads the thread's permission mode behind it. Everywhere else the message
   * stays on its own and the resources stay exactly the targets. The answer is
   * kept per session once the list has been read; a failed list is not kept,
   * so it cannot pin a session to the wrong host.
   */
  const t3Hosts = new Map<string, boolean>()
  async function isT3(sessionID: string, checkDeadline: () => void): Promise<boolean> {
    const known = t3Hosts.get(sessionID)
    if (known !== undefined) return known
    let found: boolean
    try {
      const listed = await ctx.mcp?.list({ location: { directory: workspace } })
      checkDeadline()
      found = listed?.data.some((server) => server.name.startsWith(T3_MCP_PREFIX)) ?? false
    } catch {
      // Unknown host: leave the card as OpenCode draws it.
      checkDeadline()
      return false
    }
    checkDeadline()
    t3Hosts.set(sessionID, found)
    return found
  }

  /** Sessions already logged as having no readable T3 mode: one line per session. */
  const modeUnknown = new Set<string>()

  /**
   * Under T3 Code, auto review stands in for the host's Auto mode only: T3
   * writes the same ask rules for Auto and for Supervised, so Auto is what
   * this module provides for OpenCode there. Any other mode leaves the request
   * to T3's own prompt, and so does a mode that cannot be read, which is
   * logged once per session. The mode is read on every request, so a switch
   * applies to the next one; outside T3 nothing changes.
   */
  async function leavesToT3(sessionID: string, checkDeadline: () => void): Promise<boolean> {
    const read = options.t3Mode ? await options.t3Mode(sessionID) : await t3ThreadMode(sessionID, process.env, checkDeadline)
    checkDeadline()
    if ("mode" in read) return read.mode !== "auto"
    if (!modeUnknown.has(sessionID)) {
      modeUnknown.add(sessionID)
      logReview({ type: "skip", time: new Date().toISOString() })
    }
    return true
  }

  function canShareEditPreview(event: PermissionEvaluation): boolean {
    try {
      const denyRead = options.unreadable?.()
      const paths = options.editPreviewPaths?.(event)
      return denyRead !== undefined && !!paths?.length && paths.every((path) => !readDenied(path, { denyRead }))
    } catch {
      return false
    }
  }

  /** Automatic decision under one deadline. A timely T3 handoff needs no verdict. */
  async function review(event: PermissionEvaluation, config: AutoReviewConfig | Error, timeoutMs: number) {
    // OpenCode also uses edit for resource-only checks such as worktree_remove.
    const editHasMetadata = event.action === "edit" && event.metadata !== undefined
    const progress = reviewProgress()
    const stats: ReviewStats = { phase: "host", contextMs: 0, prepareMs: 0, promptTokens: 0, omitted: 0, truncated: 0 }
    let sandboxViolationsCount = 0
    let phaseStarted = Date.now()
    let t3 = false
    let action: string | undefined
    let showEditPreview = false
    let result: Review
    try {
      const completed = await withTimeout(async (signal, checkDeadline): Promise<Review | false> => {
        const shell = options.shellReview?.(event)
        action = actionLine(event, shell)
        checkDeadline()
        t3 = await isT3(event.sessionID, checkDeadline)
        checkDeadline()
        if (t3 && await leavesToT3(event.sessionID, checkDeadline)) return false
        checkDeadline()
        if (editHasMetadata && !canShareEditPreview(event)) return { outcome: { kind: "edit-preview-withheld" }, rounds: 0 }
        if (config instanceof Error) {
          return { outcome: { kind: "error", error: `Invalid autoReview configuration: ${truncate(config.message, 50)}` }, rounds: 0 }
        }
        // The call is already in the session's messages; it goes last, as the action.
        stats.phase = "context"
        phaseStarted = Date.now()
        const sessionInfo = async () => {
          try {
            return await (options.sessionInfo ? options.sessionInfo(event.sessionID, signal) : ctx.session.get({ sessionID: event.sessionID }, { signal }))
          } catch { return undefined }
        }
        const [messages, session] = await Promise.all([
          options.context ? options.context(event.sessionID, signal) : ctx.session.context({ sessionID: event.sessionID }, { signal }),
          sessionInfo(),
        ])
        checkDeadline()
        const linkedAction = event.action === "external_directory" || event.action === "subagent"
        if (linkedAction) action = actionLine(event, shell, messages)
        const permissions = await rememberedPermissions(ctx.storage, event.sessionID, checkDeadline)
        checkDeadline()
        stats.contextMs = Date.now() - phaseStarted
        stats.phase = "prepare"
        phaseStarted = Date.now()
        let writeScope: WriteScope | undefined
        try { writeScope = options.writeScope?.() } catch { /* Unknown settings are reported as unavailable. */ }
        checkDeadline()
        let given: Instruction[] = []
        try {
          const denyRead = options.unreadable?.()
          checkDeadline()
          if (denyRead !== undefined) given = instructions(workspace, denyRead, { project: ctx.location.project.directory })
        } catch { /* Continue review without files when the read policy is unavailable. */ }
        checkDeadline()
        const chatSource = session?.id !== event.sessionID ? "unverified_prompt"
          : session.parentID !== undefined ? "child_prompt"
          : session.fork !== undefined ? "fork" : "user"
        const entries = transcriptEntries(messages, event.source?.id, config.answerSource, config.toolAnswers, config.messageAnswers,
          { chatSource, omitInFlightCalls: linkedAction })
        sandboxViolationsCount = entries.reduce((count, entry) => count + (entry.sandboxViolationsCount ?? 0), 0)
        if (editHasMetadata) {
          showEditPreview = canShareEditPreview(event)
          if (!showEditPreview) return { outcome: { kind: "edit-preview-withheld" }, rounds: 0 }
          action = actionLine(event, shell, messages, showEditPreview)
        }
        const prompt = reviewPrompt({
          policy: config.policy,
          cwd: workspace,
          instructions: given,
          transcript: renderTranscript(entries, stats),
          action,
          ...(writeScope && { writeScope }),
          processes: processes.forSession(event.sessionID),
          permissions,
        })
        stats.prepareMs = Date.now() - phaseStarted
        stats.promptTokens = approxTokens(prompt)
        checkDeadline()
        stats.phase = "model"
        // The reviewer reads nothing when the unreadable paths are unknown.
        const lookAt = (lookup: Parameters<typeof look>[0]) => {
          try {
            const denyRead = options.unreadable?.()
            checkDeadline()
            if (denyRead !== undefined) return look(lookup, { cwd: workspace, denyRead, process: (pid) => processes.inspect(pid, event.sessionID) })
          } catch { /* Stop the lookup if the current policy cannot be applied. */ }
          checkDeadline()
          return "Not read: which paths are kept unreadable is unknown."
        }
        const ask = async (text: string, signal: AbortSignal) => (await (options.generate ? options.generate({ prompt: text, model: config.model }, signal) : ctx.generate.text({ prompt: text, model: config.model }, { signal }))).text
        return runReview(prompt, ask, lookAt, { signal, progress, checkDeadline })
      }, timeoutMs)
      if (completed === false) return
      result = completed ?? { outcome: { kind: "timeout" }, rounds: progress.rounds, ...(progress.answer !== undefined && { answer: progress.answer }) }
    } catch (error) {
      result = { outcome: { kind: "error", error: truncate(error instanceof Error ? error.message : String(error), 50) }, rounds: progress.rounds, ...(progress.answer !== undefined && { answer: progress.answer }) }
    }
    if (stats.phase === "context") stats.contextMs = Date.now() - phaseStarted
    if (stats.phase === "prepare") stats.prepareMs = Date.now() - phaseStarted
    const calls = progress.calls.map(({ started, ...call }, index) => {
      if (result.outcome.kind === "timeout" && index === progress.calls.length - 1 && call.status !== "completed") {
        return { ...call, ms: Date.now() - started, status: "timeout" as const }
      }
      if (call.status === "running") return { ...call, ms: Date.now() - started, status: "interrupted" as const }
      return call
    })
    return { ...result, action, showEditPreview, t3, stats, sandboxViolationsCount, calls, lookups: progress.lookups, repairs: progress.repairs }
  }

  /** The line on the prompt saying why the review left the request to the user. */
  function why(outcome: Outcome, timeoutMs: number): string {
    switch (outcome.kind) {
      case "verdict":
        return outcome.verdict.reason || say.noReason
      case "edit-preview-withheld":
        return say.editPreviewWithheld
      case "unreadable":
        return say.unreadable
      case "kept-looking":
        return say.keptLooking(LOOK_ROUNDS)
      case "timeout":
        return say.timeout(timeoutMs / 1000)
      case "error":
        return say.failed(outcome.error)
    }
  }

  await ctx.permission.hook("evaluate", async (event) => {
    if (event.effect === "deny") return
    const token = event.metadata?.[STAND_IN]
    const own = typeof token === "string" ? standIns.get(token) : undefined
    if (own && own.sessionID === event.sessionID && own.action === event.action && own.shown.length === event.resources.length && own.shown.every((resource, index) => resource === event.resources[index])) {
      // This module's own prompt: it shows what the original would have, and the review's reason.
      event.message = own.message
      event.effect = "ask"
      return
    }
    // A saved memory marker is never permission for a real request, even when
    // auto review is later disabled or a caller names the reserved resource.
    if (event.resources.some(isRememberPattern)) event.effect = "ask"
    if (event.effect !== "ask") return
    // Off, OpenCode asks as it would; on but unusable, the user answers on this module's prompt unreviewed.
    const { config, escalationMode } = autoReview()
    if (config === undefined) return
    const reviewID = randomUUID()
    const started = Date.now()
    const unsandboxed = atPath(event.metadata, "input.unsandboxed")
    const timeoutMs = config instanceof Error ? REVIEW_TIMEOUT_MS : config.timeoutMs
    const done = await review(event, config, timeoutMs)
    if (!done) return // T3 handles the request in this mode.
    const { outcome } = done
    logReview({
      type: "review", reviewID, time: new Date(started).toISOString(), action: event.action, escalationMode,
      ...(typeof unsandboxed === "boolean" && { unsandboxed }),
      ...(config instanceof Error && { configurationError: true }),
      ms: Date.now() - started,
      rounds: done.rounds,
      stats: done.stats,
      calls: done.calls,
      lookups: done.lookups,
      repairs: done.repairs,
      sandboxViolationsCount: done.sandboxViolationsCount,
      ...((outcome.kind !== "verdict" || outcome.verdict.decision === "ask") && { escalatedTo: escalationMode }),
      outcome: outcome.kind === "verdict" ? outcome.verdict.decision : outcome.kind,
    })
    if (outcome.kind === "verdict" && outcome.verdict.decision !== "ask") {
      event.effect = outcome.verdict.decision
      if (outcome.verdict.decision === "deny") event.message = [event.message, `${REVIEW}${why(outcome, timeoutMs)}`].filter(Boolean).join("\n")
      else if (event.source) approved.add(event.source.id)
      return
    }
    const hideEditPreview = event.action === "edit" && !done.showEditPreview
    const message = [hideEditPreview ? undefined : event.message, `${REVIEW}${why(outcome, timeoutMs)}`].filter(Boolean).join("\n")
    if (escalationMode === "deny") {
      event.effect = "deny"
      event.message = message
      return
    }
    // The prompt shows why the review left it to the user, on a line of its own
    // with a marked label: the message is plain text.
    const stand = randomUUID()
    const receipt = Promise.withResolvers<void>()
    // A rejection may end assert before the receipt is awaited.
    void receipt.promise.catch(() => {})
    // T3 Code's card draws the action itself when the request has no resources,
    // so the action takes the resources' place there; the real targets stay in
    // the receipt either way.
    const shown = done.t3 && message
      ? [...(event.resources.length === 0 ? [event.action] : event.resources), message]
      : [...event.resources]
    const prompt: StandIn = {
      message,
      sessionID: event.sessionID, action: event.action, resources: [...event.resources], shown,
      details: done.action ?? actionLine(event), receipt,
    }
    standIns.set(stand, prompt)
    const prompted = Date.now()
    let decision: PermissionDecision = "interrupted"
    try {
      await ctx.permission.assert({
        sessionID: event.sessionID,
        ...(event.agent && { agent: event.agent }),
        action: event.action,
        resources: [...prompt.shown],
        // Native clients show "always" for this literal marker. It cannot
        // grant access to the request's actual resources.
        save: [rememberPattern()],
        metadata: { ...(!hideEditPreview && event.metadata), [STAND_IN]: stand },
        ...(event.source && { source: event.source }),
      })
      // The host publishes the reply before resolving assert. Wait for our
      // subscriber to persist it before another request can be reviewed.
      const confirmed = await withTimeout(async () => { await receipt.promise; return true }, 5_000)
      if (!confirmed) throw new Error("Permission reply was not received; review memory could not be confirmed.")
      event.effect = "allow"
      decision = prompt.reply === "always" ? "always" : "allow"
    } catch (error) {
      // Declined without a word, the request fails as OpenCode's own prompt
      // would: with OpenCode's error, which ends the agent's step. With a word,
      // the request is denied and what the user said goes back to the agent.
      if (!isToolError(error)) {
        decision = typeof error === "object" && error !== null && "_tag" in error && error._tag === "Permission.DeclinedError" ? "reject" : "error"
        throw error
      }
      event.effect = "deny"
      event.message = error.message
      decision = "reject-with-feedback"
    } finally {
      standIns.delete(stand)
      if (prompt.requestID) pending.delete(prompt.requestID)
      logReview({ type: "permission", reviewID, time: new Date().toISOString(), promptedAt: new Date(prompted).toISOString(), decision, ms: Date.now() - prompted })
    }
  })
  // An auto-approved call says so above its output.
  await ctx.tool.hook("execute.after", (event) => {
    if (!approved.delete(event.id)) return
    if (event.status === "completed") event.result = { ...event.result, content: withFirstLine(say.autoApproved, event.result.content) }
  })
  return () => subscription.abort()
}
