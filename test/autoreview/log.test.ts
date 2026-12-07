import { expect, test } from "bun:test"
import { chmodSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { logReview, reviewLogPath } from "../../src/autoreview/log.ts"
import { tempDir } from "../tmp.ts"

const mode = (path: string) => statSync(path).mode & 0o7777
const time = "2026-12-07T00:00:00.000Z"

function withState(run: (state: string, path: string) => void) {
  const state = tempDir("review-log")
  const saved = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = state
  try { run(state, reviewLogPath()) }
  finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = saved
  }
}

test("makes fresh and existing guard logs private regardless of umask and preserves old bytes", () => {
  for (const mask of [0, 0o777]) {
    for (const existing of [false, true]) withState((state, path) => {
      chmodSync(state, 0o755)
      const directory = dirname(path)
      const legacy = existing ? '{"legacy":"fixture"}\n' : ""
      if (existing) {
        mkdirSync(directory)
        chmodSync(directory, 0o755)
        writeFileSync(path, legacy)
        chmodSync(path, mask === 0 ? 0o644 : 0o444)
      }
      const savedMask = process.umask(mask)
      try {
        logReview({ type: "skip", time })
        logReview({ type: "permission", time, promptedAt: time, reviewID: "fixture-id", decision: "allow", ms: 12 })
      } finally { process.umask(savedMask) }
      expect(mode(state)).toBe(0o755)
      expect(mode(directory)).toBe(0o700)
      expect(mode(path)).toBe(0o600)
      const raw = readFileSync(path, "utf8")
      expect(raw.startsWith(legacy)).toBe(true)
      const records = raw.slice(legacy.length).trimEnd().split("\n").map((line) => JSON.parse(line))
      expect(records).toEqual([
        { schemaVersion: 3, type: "skip", time, reason: "t3-mode-unavailable" },
        { schemaVersion: 3, type: "permission", time, promptedAt: time, reviewID: "fixture-id", decision: "allow", ms: 12 },
      ])
    })
  }
})

test("leaves symlinked directories and symlinked or hard-linked journals untouched", () => {
  for (const alias of ["directory symlink", "file symlink", "hard link"]) withState((_, path) => {
    const outside = tempDir("unrelated-log")
    const file = join(outside, "reviews.jsonl")
    chmodSync(outside, 0o755)
    writeFileSync(file, "unrelated fixture\n")
    chmodSync(file, 0o644)
    const directory = dirname(path)
    if (alias === "directory symlink") symlinkSync(outside, directory)
    else {
      mkdirSync(directory)
      if (alias === "file symlink") symlinkSync(file, path)
      else linkSync(file, path)
    }
    logReview({ type: "skip", time })
    expect(mode(outside)).toBe(0o755)
    expect(mode(file)).toBe(0o644)
    expect(readFileSync(file, "utf8")).toBe("unrelated fixture\n")
  })
})
