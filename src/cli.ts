#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { atPath, loadAutoReview } from "./autoreview/config.ts"
import { readConfigFile, resolveConfigDir, resolveConfigPath } from "./config.ts"
import { resolvePackageRoot } from "./package-root.ts"
import { resolveWrapper } from "./sandbox/guard.ts"
import { sandboxConfig, sandboxSection } from "./sandbox/sandbox.ts"

const levels = ["low", "moderate", "high", "critical"] as const
type Level = typeof levels[number]
type Finding = { name: string; severity: Level }
type Audit = { directory: string; level: Level; prod: boolean; lockfile?: string; counts: Record<Level, number>; findings: Finding[]; status: "passed" | "vulnerable" | "skipped" | "error"; message?: string }

function run(command: string, args: string[], options: { cwd?: string; timeout?: number; bun?: boolean } = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: { ...process.env, BUN_BE_BUN: options.bun ? "1" : undefined },
    encoding: "utf8",
    timeout: options.timeout ?? 10_000,
    maxBuffer: 32 * 1024 * 1024,
  })
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a JSON object")
  return value as Record<string, unknown>
}

function isLevel(severity: unknown): severity is Level {
  return typeof severity === "string" && levels.some((level) => level === severity)
}

function findingsFrom(report: Record<string, unknown>, bun: boolean): Finding[] {
  if ("error" in report) throw new Error(String(atPath(report.error, "summary") ?? report.error))
  const entries = bun ? report.advisories ?? report : report.vulnerabilities
  return Object.entries(object(entries)).flatMap(([name, entries]) => {
    return (Array.isArray(entries) ? entries : [entries]).flatMap((advisory) => {
      const severity = atPath(advisory, "severity")
      if (severity === "info") return []
      if (!isLevel(severity)) throw new Error(`Invalid audit severity for ${name}`)
      const module = atPath(advisory, "module_name") ?? atPath(advisory, "name")
      return [{ name: typeof module === "string" ? module : name, severity }]
    })
  })
}

function findLockfile(directory: string) {
  return ["bun.lock", "package-lock.json"].find((name) => existsSync(join(directory, name)))
}

function selfAuditDirectory() {
  const root = resolvePackageRoot(import.meta.url)
  if (findLockfile(root)) return root
  for (let parent = dirname(root); parent !== dirname(parent); parent = dirname(parent)) {
    if (basename(parent) === "node_modules" && findLockfile(dirname(parent))) return dirname(parent)
  }
  return root
}

function audit(directory: string, level: Level, prod: boolean): Audit {
  const counts = { low: 0, moderate: 0, high: 0, critical: 0 }
  const base = { directory, level, prod, counts, findings: [] }
  const lockfile = findLockfile(directory)
  if (!lockfile) return { ...base, status: "skipped", message: "Audit was not performed because no bun.lock or package-lock.json was found." }
  const bun = lockfile === "bun.lock"
  const args = ["audit", "--json", "--audit-level=low", ...(prod ? [bun ? "--prod" : "--omit=dev"] : [])]
  const options = { cwd: directory, timeout: 60_000 }
  let result = run(bun ? "bun" : "npm", args, options)
  if (bun && (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") result = run("opencode", args, { ...options, bun: true })
  try {
    if (result.error) throw result.error
    if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr.trim() || `Audit exited with ${result.status ?? result.signal}`)
    const findings = findingsFrom(object(JSON.parse(result.stdout)), bun)
    if (result.status === 1 && findings.length === 0) throw new Error(result.stderr.trim() || "Audit failed without reporting vulnerabilities")
    for (const finding of findings) counts[finding.severity]++
    const vulnerable = levels.slice(levels.indexOf(level)).some((severity) => counts[severity] > 0)
    return { ...base, lockfile, findings, status: vulnerable ? "vulnerable" : "passed" }
  } catch (error) {
    return { ...base, lockfile, status: "error", message: (error as Error).message }
  }
}

function auditLines(result: Audit): string[] {
  if (result.message) return [result.message]
  return [
    `Audit ${result.status} (${result.lockfile}, threshold ${result.level})`,
    levels.map((level) => `${level} ${result.counts[level]}`).join(", "),
    ...new Set(result.findings.map(({ name, severity }) => `${name} (${severity})`)),
  ]
}

function readJsonc(path: string): Record<string, unknown> {
  const strings = /"(?:\\[\s\S]|[^"\\])*"/.source
  const clean = readFileSync(path, "utf8").replace(new RegExp(`${strings}|/\\*[\\s\\S]*?\\*/|//[^\\r\\n]*`, "g"), (token) => token.startsWith("/") ? " " : token)
  return object(JSON.parse(clean.replace(new RegExp(`${strings}|,(?=\\s*[}\\]])`, "g"), (token) => token === "," ? "" : token)))
}

type Check = { name: string; status: "pass" | "warn" | "fail"; detail: string }
function doctor(checkModel: boolean, checkAudit: boolean) {
  const checks: Check[] = []
  function check(name: string, verify: () => string | { warning: string }) {
    try {
      const result = verify()
      checks.push(typeof result === "string" ? { name, status: "pass", detail: result } : { name, status: "warn", detail: result.warning })
    }
    catch (error) { checks.push({ name, status: "fail", detail: (error as Error).message }) }
  }
  check("macOS", () => {
    if (process.platform !== "darwin") throw new Error("macOS is required")
    return process.arch
  })
  check("Seatbelt", () => {
    const executable = "/usr/bin/sandbox-exec"
    accessSync(executable, constants.X_OK)
    const result = run(executable, ["-p", "(version 1) (allow default)", "/usr/bin/true"])
    if (result.status !== 0) {
      const detail = result.error?.message ?? result.stderr?.trim()
      return { warning: `Unable to start Seatbelt from this process${detail ? `: ${detail}` : ""}` }
    }
    return "Seatbelt can start from this process"
  })
  check("OpenCode", () => {
    const result = run("opencode", ["--version"])
    const version = result.stdout?.trim() ?? ""
    const match = /^(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)([-+].*)?$/i.exec(version)
    if (result.status !== 0 || !match) throw new Error(result.error?.message ?? (result.stderr.trim() || "Could not determine OpenCode version"))
    const [, major, minor, patch, suffix] = match
    if (+major! < 2 || (+major! === 2 && (+minor! < 3 || (+minor! === 3 && (+patch! < 2 || (+patch! === 2 && suffix?.startsWith("-"))))))) throw new Error(`OpenCode ${version} is below 2.3.2`)
    return version
  })
  let model: string | undefined
  check("Guard configuration", () => {
    const path = resolveConfigPath()
    const raw = readConfigFile(path)
    sandboxConfig(sandboxSection(raw.sandbox), process.cwd())
    const config = loadAutoReview(raw.autoReview)
    if (config) model = `${config.model.providerID}/${config.model.id}`
    else {
      const configured = atPath(raw.autoReview, "model")
      if (typeof configured === "string" && /^[^/]+\/.+/.test(configured)) model = configured
    }
    return path
  })
  check("Shell wrapper", () => resolveWrapper(import.meta.url))
  const paths = [...new Set([resolveConfigDir(), process.cwd()].flatMap((dir) => ["opencode.json", "opencode.jsonc"].map((name) => resolve(dir, name))))].filter(existsSync)
  check("OpenCode permissions", () => {
    for (const path of paths) {
      const { permissions } = readJsonc(path)
      if (permissions === undefined) continue
      if (!Array.isArray(permissions) || permissions.some((rule) =>
        typeof atPath(rule, "action") !== "string" || typeof atPath(rule, "resource") !== "string" ||
        !["allow", "ask", "deny"].some((effect) => effect === atPath(rule, "effect")),
      )) throw new Error(`${path} permissions must contain OpenCode V2 rules with action, resource and effect`)
      const shellRule = permissions.findLast((rule) => {
        const action = atPath(rule, "action")
        return (action === "*" || action === "shell") && atPath(rule, "resource") === "*"
      })
      if (atPath(shellRule, "effect") === "allow") {
        checks.push({ name: "Wildcard permission", status: "warn", detail: `${path} grants shell * → allow if the plugin fails to load` })
      }
    }
    return paths.join(", ") || "No opencode.json(c) found"
  })
  if (checkModel) check("Review model", () => {
    if (!model) throw new Error("No valid autoReview.model is configured")
    const result = run("opencode", ["models", "--standalone"], { timeout: 30_000 })
    if (result.status !== 0) throw new Error(result.error?.message ?? (result.stderr.trim() || "Could not list models"))
    if (!result.stdout.split(/\r?\n/).some((line) => line.trim() === model)) throw new Error(`${model} is absent from opencode models`)
    return model
  })
  const dependencyAudit = checkAudit ? audit(selfAuditDirectory(), "moderate", false) : undefined
  return { checks, ...(dependencyAudit && { audit: dependencyAudit }) }
}

function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!command || command === "--help") {
    console.log("Usage: opencode-guard <doctor|audit|init> [options]")
    return command ? 0 : 2
  }
  switch (command) {
    case "doctor": {
      const { values } = parseArgs({ args, options: { "check-model": { type: "boolean" }, audit: { type: "boolean" }, json: { type: "boolean" } } })
      const result = doctor(values["check-model"] ?? false, values.audit ?? false)
      console.log(values.json ? JSON.stringify(result) : [
        ...result.checks.map(({ name, status, detail }) => `${status.toUpperCase()} ${name} · ${detail}`),
        ...(result.audit ? auditLines(result.audit) : []),
      ].join("\n"))
      return Number(result.checks.some(({ status }) => status === "fail") || (result.audit !== undefined && result.audit.status !== "passed"))
    }
    case "audit": {
      const { values } = parseArgs({ args, options: { cwd: { type: "string" }, self: { type: "boolean" }, level: { type: "string", default: "moderate" }, prod: { type: "boolean" }, json: { type: "boolean" } } })
      if (values.self && values.cwd !== undefined) throw new Error("Choose either --cwd or --self")
      if (!isLevel(values.level)) throw new Error("--level must be low, moderate, high or critical")
      const result = audit(values.self ? selfAuditDirectory() : resolve(values.cwd ?? process.cwd()), values.level, values.prod ?? false)
      console.log(values.json ? JSON.stringify(result) : auditLines(result).join("\n"))
      return result.status === "passed" ? 0 : result.status === "vulnerable" ? 1 : 2
    }
    case "init": {
      const { values } = parseArgs({ args, options: { force: { type: "boolean" } } })
      const path = resolveConfigPath()
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify({ sandbox: { network: { allowedDomains: [] } }, autoReview: { enabled: false, escalationMode: "ask", timeoutMs: 60000 } }, null, 2) + "\n", { flag: values.force ? "w" : "wx" })
      console.log(path)
      return 0
    }
    default:
      throw new Error(`Unknown command: ${command}`)
  }
}

try { process.exitCode = main() }
catch (error) {
  console.error(`opencode-guard: ${(error as Error).message}`)
  process.exitCode = 2
}
