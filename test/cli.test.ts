import { expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveConfigDir, resolveConfigPath } from "../src/config.ts"
import { tempDir } from "./tmp.ts"

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function fixture(launcher: string[] = []) {
  const dir = tempDir("cli")
  const config = join(dir, "config")
  const bin = join(dir, "bin")
  mkdirSync(bin)
  const script = (name: string, text: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 })
  const execFrom = (cwd: string, ...args: string[]) => Bun.spawnSync([...launcher, process.execPath, cli, ...args], {
    cwd,
    env: { ...process.env, BUN_BE_BUN: "1", OPENCODE_CONFIG_DIR: config, PATH: `${bin}:/usr/bin:/bin` },
  })
  return { dir, config, script, execFrom, exec: (...args: string[]) => execFrom(dir, ...args) }
}

test("resolves guard settings beside OpenCode settings", () => {
  expect(resolveConfigPath({ OPENCODE_CONFIG_DIR: "/own", XDG_CONFIG_HOME: "/xdg" }, "/home")).toBe("/own/opencode-guard.json")
  expect(resolveConfigDir({ XDG_CONFIG_HOME: "/xdg" }, "/home")).toBe("/xdg/opencode")
  expect(resolveConfigDir({}, "/home")).toBe("/home/.config/opencode")
  expect(resolveConfigDir({ OPENCODE_CONFIG_DIR: " ./a/../config " }, "/home")).toBe(resolve("config"))
  expect(resolveConfigDir({ OPENCODE_CONFIG_DIR: " \t ", XDG_CONFIG_HOME: " ./a/../xdg " }, "/home")).toBe(resolve("xdg", "opencode"))
  expect(resolveConfigDir({ XDG_CONFIG_HOME: "  " }, "/home")).toBe("/home/.config/opencode")
})

test("init writes closed defaults and only overwrites with --force", () => {
  const { config, exec } = fixture()
  const path = join(config, "opencode-guard.json")
  expect(exec("init").exitCode).toBe(0)
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ sandbox: { network: { allowedDomains: [] } } })
  writeFileSync(path, "unchanged")
  expect(exec("init").exitCode).toBe(2)
  expect(readFileSync(path, "utf8")).toBe("unchanged")
  expect(exec("init", "--force").exitCode).toBe(0)
})

test("doctor parses JSONC and checks models only by opt-in", () => {
  const { config, script, exec } = fixture()
  script("opencode", 'case "$1" in --version) echo opencode v2.3.2;; models) test "$2" = --standalone || exit 9; echo demo/local;; *) exit 9;; esac')
  mkdirSync(config)
  writeFileSync(join(config, "opencode-guard.json"), JSON.stringify({ sandbox: {}, autoReview: { enabled: true, model: "demo/local", policy: ["Ask."] } }))
  writeFileSync(join(config, "opencode.jsonc"), '{ /* rules */ "permissions": [{"action":"shell","resource":"*","effect":"ask",}], }')
  const offline = JSON.parse(exec("doctor", "--json").stdout.toString()).checks
  expect(offline).toContainEqual(expect.objectContaining({ name: "OpenCode permissions", status: "pass" }))
  expect(offline).toContainEqual({ name: "OpenCode", status: "pass", detail: "opencode v2.3.2" })
  expect(offline.some((check: { name: string }) => check.name === "Review model")).toBe(false)
  const optIn = JSON.parse(exec("doctor", "--check-model", "--json").stdout.toString()).checks
  expect(optIn).toContainEqual({ name: "Review model", status: "pass", detail: "demo/local" })
})

test("doctor reports a non-boolean enabled value as a guard configuration failure", () => {
  const { config, script, exec } = fixture()
  script("opencode", 'test "$1" = --version || exit 9; echo opencode v2.3.2')
  mkdirSync(config)
  const path = join(config, "opencode-guard.json")
  const review = { model: "demo/local", policy: ["Ask."], escalationMode: "deny" }
  for (const autoReview of [review, { ...review, enabled: false }, { ...review, enabled: true }, { ...review, enabled: "true" }]) {
    writeFileSync(path, JSON.stringify({ sandbox: {}, autoReview }))
    const result = exec("doctor", "--json")
    const invalid = "enabled" in autoReview && autoReview.enabled === "true"
    expect(result.exitCode).toBe(invalid ? 1 : 0)
    expect(JSON.parse(result.stdout.toString()).checks).toContainEqual({
      name: "Guard configuration", status: invalid ? "fail" : "pass", detail: invalid ? "autoReview.enabled must be a boolean" : path,
    })
  }
})

const wildcard = { action: "*", resource: "*", effect: "allow" }
const shellAllow = { action: "shell", resource: "*", effect: "allow" }
const shellAsk = { action: "shell", resource: "*", effect: "ask" }

test.each([
  { label: "shell allow", permissions: [shellAllow], warn: true },
  { label: "global allow", permissions: [wildcard], warn: true },
  { label: "global allow overridden by shell ask", permissions: [wildcard, shellAsk], warn: false },
  { label: "nonmatching later rule", permissions: [shellAllow, { ...shellAsk, resource: "echo hi" }], warn: true },
])("doctor uses the last matching wildcard rule for $label", ({ permissions, warn }) => {
  const { config, script, exec } = fixture()
  script("opencode", "echo opencode v2.3.2")
  expect(exec("init").exitCode).toBe(0)
  writeFileSync(join(config, "opencode.json"), JSON.stringify({ permissions }))
  const checks = JSON.parse(exec("doctor", "--json").stdout.toString()).checks
  expect(checks.some((check: { name: string; status: string }) => check.name === "Wildcard permission" && check.status === "warn")).toBe(warn)
})

test("doctor finds the parent shell allow when run from a subdirectory", () => {
  const { dir, script, exec, execFrom } = fixture()
  script("opencode", 'test "$1" = --version || exit 9; echo opencode v2.3.2')
  expect(exec("init").exitCode).toBe(0)
  const repo = join(dir, "repo")
  const nested = join(repo, "subdir")
  mkdirSync(nested, { recursive: true })
  const path = join(repo, "opencode.json")
  writeFileSync(path, JSON.stringify({ permissions: [shellAllow] }))
  const result = execFrom(nested, "doctor", "--json")
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout.toString()).checks).toContainEqual({
    name: "Wildcard permission", status: "warn", detail: expect.stringContaining(path),
  })
})

test("doctor reports the winning parent config and applies higher-priority files from a nested directory", () => {
  const { dir, config, script, exec, execFrom } = fixture()
  script("opencode", 'test "$1" = --version || exit 9; echo opencode v2.3.2')
  expect(exec("init").exitCode).toBe(0)
  const repo = join(dir, "repo")
  const nested = join(repo, "subdir")
  mkdirSync(nested, { recursive: true })
  const installRule = (file: string, rule: { action: string; resource: string; effect: string }) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ permissions: [rule] }))
  }
  const globalJson = join(config, "opencode.json")
  const globalJsonc = join(config, "opencode.jsonc")
  const parentJson = join(repo, "opencode.json")
  const parentJsonc = join(repo, "opencode.jsonc")
  const nestedJson = join(nested, "opencode.json")
  const supplementaryJson = join(repo, ".opencode", "opencode.json")
  const supplementaryJsonc = join(repo, ".opencode", "opencode.jsonc")
  for (const [file, rule] of [
    [globalJson, shellAllow], [globalJsonc, shellAsk], [parentJson, wildcard], [parentJsonc, shellAsk],
    [nestedJson, { ...shellAsk, effect: "deny" }], [supplementaryJson, { action: "sh*", resource: "**", effect: "allow" }],
    [supplementaryJsonc, { ...shellAsk, effect: "deny" }],
  ] as const) {
    installRule(file, rule)
    const result = execFrom(nested, "doctor", "--json")
    expect(result.exitCode, result.stdout.toString() || result.stderr.toString()).toBe(0)
    const checks = JSON.parse(result.stdout.toString()).checks as { name: string; status: string; detail: string }[]
    const wildcardWarning = checks.find((check) => check.name === "Wildcard permission")
    if (rule.effect === "allow") expect(wildcardWarning).toMatchObject({ status: "warn", detail: expect.stringContaining(file) })
    else expect(wildcardWarning).toBeUndefined()
    expect(checks.find((check) => check.name === "OpenCode permissions")).toMatchObject({
      status: "pass", detail: expect.stringContaining(`shell * → ${rule.effect} (${file})`),
    })
  }
})

test("doctor marks config substitutions and live permission layers as unassessed offline", () => {
  const { config, script, exec } = fixture()
  script("opencode", 'test "$1" = --version || exit 9; echo opencode v2.3.2')
  expect(exec("init").exitCode).toBe(0)
  const path = join(config, "opencode.jsonc")
  writeFileSync(path, '{ "permissions": [{ "action": "shell", "resource": "*", "effect": "{file:fixture.txt}" }] }')
  const result = exec("doctor", "--json")
  expect(result.exitCode).toBe(0)
  const checks = JSON.parse(result.stdout.toString()).checks
  expect(checks).toContainEqual({ name: "OpenCode permissions", status: "warn", detail: expect.stringContaining(path) })
  expect(checks).toContainEqual({ name: "OpenCode permission coverage", status: "warn", detail: expect.stringContaining("live session") })
})

test.skipIf(process.platform !== "darwin")("doctor warns and exits successfully when Seatbelt cannot start", () => {
  const seatbelt = ["/usr/bin/sandbox-exec", "-p"]
  const alreadySandboxed = Bun.spawnSync([...seatbelt, "(version 1) (allow default)", "/usr/bin/true"]).exitCode !== 0
  const { script, exec } = fixture(alreadySandboxed ? [] : [...seatbelt, '(version 1) (allow default) (deny process-exec (literal "/usr/bin/true"))'])
  script("opencode", "echo opencode v2.3.2")
  expect(exec("init").exitCode).toBe(0)
  const result = exec("doctor", "--json")
  expect(result.exitCode, result.stdout.toString() || result.stderr.toString()).toBe(0)
  expect(JSON.parse(result.stdout.toString()).checks).toContainEqual(expect.objectContaining({ name: "Seatbelt", status: "warn" }))
})

test("audit distinguishes unavailable checks, severity thresholds, and both lockfiles", () => {
  const { dir, script, exec } = fixture()
  const skipped = exec("audit", "--json")
  expect(skipped.exitCode).toBe(2)
  expect(JSON.parse(skipped.stdout.toString()).status).toBe("skipped")
  writeFileSync(join(dir, "package-lock.json"), "{}")
  script("npm", 'case "$*" in *--omit=dev*) echo \'{"vulnerabilities":{"a":{"name":"a","severity":"moderate"}}}\'; exit 1;; *) exit 9;; esac')
  const npm = exec("audit", "--cwd", dir, "--prod", "--json")
  expect(npm.exitCode).toBe(1)
  expect(JSON.parse(npm.stdout.toString())).toMatchObject({ status: "vulnerable", counts: { moderate: 1 } })
  expect(exec("audit", "--level", "high", "--prod").exitCode).toBe(0)
  writeFileSync(join(dir, "bun.lock"), "{}")
  script("opencode", 'test "$BUN_BE_BUN" = 1 || exit 9; echo \'{"b":[{"severity":"high"}]}\'; exit 1')
  const bun = exec("audit", "--level", "high", "--json")
  expect(bun.exitCode).toBe(1)
  expect(JSON.parse(bun.stdout.toString())).toMatchObject({ lockfile: "bun.lock", findings: [{ name: "b", severity: "high" }] })
})
