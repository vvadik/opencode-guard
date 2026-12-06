import { createHash } from "node:crypto"
import { appendFileSync, closeSync, constants, fchmodSync, fstatSync, lchmodSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolvePackageRoot } from "../package-root.ts"
import type { Lookup } from "./look.ts"
import type { Outcome, Verdict } from "./review.ts"
/** A source fingerprint distinguishes working copies without requiring git or a clean checkout. */
export function computeReviewRevision(metaUrl = import.meta.url): string {
  const hash = createHash("sha256").update("opencode-guard")
  const read = (file: string) => {
    try { hash.update(readFileSync(file)) } catch { /* A partial install still has a revision. */ }
  }
  const file = fileURLToPath(metaUrl)
  const directory = dirname(file)
  if (file.endsWith(".ts")) {
    read(join(directory, "../index.ts"))
    try {
      for (const entry of readdirSync(directory).filter((entry) => entry.endsWith(".ts")).sort()) read(join(directory, entry))
    } catch { /* The source directory may no longer exist. */ }
  } else {
    read(file)
    try {
      const { version } = JSON.parse(readFileSync(join(resolvePackageRoot(metaUrl), "package.json"), "utf8"))
      if (typeof version === "string") hash.update(version)
    } catch { /* The bundle is enough for a fingerprint. */ }
  }
  return hash.digest("hex").slice(0, 16)
}

export const reviewRevision = computeReviewRevision()

export interface ReviewStats {
  phase: "host" | "context" | "prepare" | "model"
  contextMs: number
  prepareMs: number
  promptTokens: number
  omitted: number
  truncated: number
}

type ReviewOutcome = Verdict["decision"] | Exclude<Outcome["kind"], "verdict">
type ReviewCall = { ms: number; promptTokens: number; status: "running" | "completed" | "error" | "timeout" | "interrupted" }
export type PermissionDecision = "allow" | "always" | "reject" | "reject-with-feedback" | "interrupted" | "error"
type Escalation = "ask" | "deny"

type LogEntry = { time: string } & (
  | { type: "skip" }
  | { type: "permission"; reviewID: string; promptedAt: string; decision: PermissionDecision; ms: number }
  | {
      type: "review"
      reviewID: string
      action: string
      outcome: ReviewOutcome
      ms: number
      escalationMode: Escalation
      escalatedTo?: Escalation
      configurationError?: true
      unsandboxed?: boolean
      rounds: number
      repairs: number
      stats: ReviewStats
      sandboxViolationsCount: number
      calls: readonly ReviewCall[]
      lookups: readonly { kind: Lookup["kind"]; ms: number; tokens: number }[]
    }
)

const actions = new Set(["shell", "edit", "read", "external_directory"])

/** Project only diagnostic fields. Card messages and stored consents are separate. */
function diagnosticEntry(entry: LogEntry) {
  const base = { schemaVersion: 3, type: entry.type, time: entry.time }
  if (entry.type === "skip") return { ...base, reason: "t3-mode-unavailable" }
  const request = { ...base, reviewID: entry.reviewID, ms: entry.ms }
  if (entry.type === "permission") return { ...request, promptedAt: entry.promptedAt, decision: entry.decision }
  const { phase, contextMs, prepareMs, promptTokens, omitted, truncated } = entry.stats
  return {
    ...request,
    action: actions.has(entry.action) ? entry.action : "other",
    codeRevision: reviewRevision,
    outcome: entry.outcome,
    escalationMode: entry.escalationMode,
    escalatedTo: entry.escalatedTo,
    unsandboxed: entry.unsandboxed,
    configurationError: entry.configurationError,
    rounds: entry.rounds,
    repairs: entry.repairs,
    sandboxViolationsCount: entry.sandboxViolationsCount,
    stats: { phase, contextMs, prepareMs, promptTokens, omitted, truncated },
    calls: entry.calls.map(({ ms, promptTokens, status }) => ({ ms, promptTokens, status })),
    lookups: entry.lookups.map(({ kind, ms, tokens }) => ({ kind, ms, tokens })),
  }
}

/** Read on every write, so tests and users can move it with XDG_STATE_HOME. */
export function reviewLogPath(env: Record<string, string | undefined> = process.env): string {
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode-guard", "reviews.jsonl")
}

/** Appends to the guard-owned journal. A log failure never stops a review. */
export function logReview(entry: LogEntry): void {
  try {
    const uid = process.getuid?.()
    if (uid === undefined) return
    const path = reviewLogPath()
    const directory = dirname(path)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const dir = lstatSync(directory)
    if (!dir.isDirectory() || dir.uid !== uid) return
    if ((dir.mode & 0o7777) !== 0o700) lchmodSync(directory, 0o700)

    const previous = lstatSync(path, { throwIfNoEntry: false })
    if (previous) {
      if (!previous.isFile() || previous.uid !== uid || previous.nlink !== 1) return
      // A read-only journal needs owner write access before it can be opened.
      if ((previous.mode & 0o200) === 0) lchmodSync(path, 0o600)
    }
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try {
      const current = lstatSync(directory)
      if (!current.isDirectory() || current.dev !== dir.dev || current.ino !== dir.ino) return
      const file = fstatSync(fd)
      if (!file.isFile() || file.uid !== uid || file.nlink !== 1) return
      if ((file.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600)
      appendFileSync(fd, `${JSON.stringify(diagnosticEntry(entry))}\n`)
    } finally {
      closeSync(fd)
    }
  } catch {}
}
