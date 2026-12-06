import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolvePackageRoot } from "../package-root.ts"

export const fingerprint = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16)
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

/**
 * The review log: one JSON line per review, so which model reaches a verdict,
 * how fast, and why it reached none can be read afterwards. Kept in the
 * plugin's own state directory, not OpenCode's. It holds the commands and
 * paths reviewed, which can carry passwords typed into a command; never the
 * prompt.
 */

/** Read on every write, so tests and users can move it with XDG_STATE_HOME. */
export function reviewLogPath(env: Record<string, string | undefined> = process.env): string {
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode-guard", "reviews.jsonl")
}

/** Appends the entry; a log that cannot be written never stops a review. */
export function logReview(entry: Record<string, unknown>, path = reviewLogPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(entry)}\n`)
  } catch {}
}
