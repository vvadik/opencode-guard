import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, resolve } from "node:path"
import { containsGlobChars, denyGlobRegex, isAtOrUnder, normalizePathForSandbox, removeTrailingGlobSuffix } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js"

/**
 * The reviewer's look at local files before it decides: it cannot call tools
 * (one `generate.text` call carries no tools), so it asks in plain text, one
 * line per lookup, and the plugin reads for it. Only reading files and listing
 * directories, never a path kept unreadable: what is read goes to the review
 * model's provider.
 */

export type Lookup = { readonly kind: "read"; readonly path: string; readonly offset?: number; readonly limit?: number } | { readonly kind: "list"; readonly path: string } | { readonly kind: "process"; readonly pid: number }

/** The lookups an answer asks for, in order: `<read path="…" offset="…" limit="…"/>` and `<list path="…"/>`. */
export function parseLookups(text: string, strict = false): Lookup[] {
  const lookups: Lookup[] = []
  const attributes = (text: string): Record<string, string> => Object.fromEntries([...text.matchAll(/(\w+)\s*=\s*"([^"]*)"/g)].map((attr) => [attr[1]!.toLowerCase(), attr[2]!]))
  // A model that has seen a round of results may ask in their shape instead:
  // an empty `<result read="PATH"/>` or `<result list="PATH"/>` is a request
  // too, as nothing came back in it.
  const requests: { kind: string; attrs: Record<string, string>; at: number; length: number }[] = [
    ...[...text.matchAll(/<(read|list|process)\b([^>]*?)\/?>/gi)].map((match) => ({ kind: match[1]!, attrs: attributes(match[2]!), at: match.index, length: match[0].length })),
    ...[...text.matchAll(/<result\b([^>]*?)(?:\/>|>\s*<\/result>)/gi)].flatMap((match) => {
      const attrs = attributes(match[1]!)
      const kind = attrs.read !== undefined ? "read" : attrs.list !== undefined ? "list" : undefined
      return kind ? [{ kind, attrs: { ...attrs, path: attrs[kind]! }, at: match.index, length: match[0].length }] : []
    }),
  ].sort((a, b) => a.at - b.at)
  if (strict) {
    let end = 0
    for (const request of requests) {
      if (!/^(?:\s|<\/result>)*$/.test(text.slice(end, request.at))) return []
      end = request.at + request.length
    }
    if (!/^(?:\s|<\/result>)*$/.test(text.slice(end))) return []
  }
  for (const { kind, attrs } of requests) {
    if (kind.toLowerCase() === "process") {
      if (attrs.pid && /^\d+$/.test(attrs.pid) && Number.isSafeInteger(Number(attrs.pid)) && Number(attrs.pid) > 0) lookups.push({ kind: "process", pid: Number(attrs.pid) })
      else if (strict) return []
      continue
    }
    const path = attrs.path?.trim()
    if (!path) continue
    if (kind.toLowerCase() === "list") {
      lookups.push({ kind: "list", path })
      continue
    }
    const number = (value: string | undefined) => (value !== undefined && /^\d+$/.test(value.trim()) ? Number(value) : undefined)
    const offset = number(attrs.offset)
    const limit = number(attrs.limit)
    lookups.push({ kind: "read", path, ...(offset !== undefined && { offset }), ...(limit !== undefined && { limit }) })
  }
  return lookups
}

/** A sandbox deny pattern or the literal path of a masked credential file. */
export type ReadRule = string | { readonly literal: string }

export interface LookOptions {
  /** Where relative paths start: the session's directory. */
  readonly cwd: string
  readonly home?: string
  /** Paths kept unreadable. The runtime anchors relative rules at the process cwd. */
  readonly denyRead: readonly ReadRule[]
  readonly process?: (pid: number) => string
}

export const READ_BYTES = 256 * 1024
/** Lines a read gives without a limit. */
export const READ_LINES = 400
const LIST_ENTRIES = 200

const expandHome = (path: string, home: string) => path === "~" ? home : path.startsWith("~/") ? home + path.slice(1) : path

const expandLookup = (path: string, options: LookOptions) => {
  const full = expandHome(path, options.home ?? homedir())
  return isAbsolute(full) ? resolve(full) : resolve(options.cwd, full)
}

/** The path with every link on it resolved, as far as it exists; undefined when nothing of it does. */
function real(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/** True when `path` is kept unreadable: under a denied path, or matching a denied glob. */
export function readDenied(path: string, options: Pick<LookOptions, "home" | "denyRead">): boolean {
  return options.denyRead.some((entry) => {
    const rule = typeof entry === "string" ? removeTrailingGlobSuffix(entry) : entry.literal
    const glob = typeof entry === "string" && containsGlobChars(rule)
    const target = normalizePathForSandbox(options.home === undefined ? rule : expandHome(rule, options.home), { literal: !glob })
    if (glob) return new RegExp(denyGlobRegex(target)).test(path)
    const resolved = real(target) ?? target
    // Keep the reviewer's deny in force on either spelling of a literal path.
    return isAtOrUnder(path, target) || isAtOrUnder(path, resolved)
  })
}

/** Check both spellings before returning the actual path the reviewer can open. */
export function resolveReadablePath(requestPath: string, options: LookOptions): { path: string } | { reason: string } {
  // Denied as written and as resolved, before saying whether it is there.
  const full = expandLookup(requestPath, options)
  const path = real(full)
  if (readDenied(full, options) || (path !== undefined && readDenied(path, options))) return { reason: "Not read: this path is kept unreadable." }
  return path === undefined ? { reason: "Not found." } : { path }
}

/** Read at most the given number of bytes from a path already checked for access. */
export function readBytes(path: string, limit: number): Buffer {
  const buffer = Buffer.alloc(limit)
  const fd = openSync(path, "r")
  try {
    return buffer.subarray(0, readSync(fd, buffer, 0, limit, 0))
  } finally {
    closeSync(fd)
  }
}

/** What a lookup finds, as text for the reviewer; a reason instead when it cannot be done. */
export function look(lookup: Lookup, options: LookOptions): string {
  if (lookup.kind === "process") return options.process?.(lookup.pid) ?? "Process ownership is unavailable."
  const target = resolveReadablePath(lookup.path, options)
  if ("reason" in target) return target.reason
  const { path } = target
  let stat
  try {
    stat = statSync(path)
  } catch {
    return "Not found."
  }
  if (lookup.kind === "list") {
    if (!stat.isDirectory()) return "Not a directory."
    const entries = readdirSync(path, { withFileTypes: true })
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort()
    const shown = entries.slice(0, LIST_ENTRIES)
    return [...shown, ...(entries.length > shown.length ? [`… ${entries.length - shown.length} more`] : [])].join("\n") || "(empty)"
  }
  if (stat.isDirectory()) return "A directory: list it instead."
  if (!stat.isFile()) return "Not read: not a regular file."
  const buffer = readBytes(path, Math.min(stat.size, READ_BYTES))
  if (buffer.subarray(0, 8192).includes(0)) return "Not read: a binary file."
  const lines = buffer.toString().split("\n")
  const capped = buffer.length === READ_BYTES && stat.size > READ_BYTES
  const partialLine = capped && lines.pop() !== ""
  const first = Math.max(1, lookup.offset ?? 1)
  const shown = lines.slice(first - 1, first - 1 + (lookup.limit ?? READ_LINES))
  const next = first + shown.length
  const result = shown.map((line, i) => `${first + i}: ${line}`)
  if (next <= lines.length) result.push(capped
    ? `… more complete lines are available within the byte limit. Use offset="${next}" to continue.`
    : "… more below; read again with a later offset")
  if (capped) {
    const omitted = partialLine ? ` Line ${lines.length + 1} crosses the limit and was omitted.` : ""
    result.push(`… lookup reads only the first ${READ_BYTES / 1024} KiB. Offsets cannot read beyond this limit.${omitted}`)
  }
  return result.join("\n")
}
