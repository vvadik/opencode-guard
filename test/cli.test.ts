import { expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveConfigDir, resolveConfigPath } from "../src/config.ts"
import { tempDir } from "./tmp.ts"

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function fixture() {
  const dir = tempDir("cli")
  const config = join(dir, "config")
  const bin = join(dir, "bin")
  mkdirSync(bin)
  const script = (name: string, text: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 })
  const exec = (...args: string[]) => Bun.spawnSync([process.execPath, cli, ...args], {
    cwd: dir,
    env: { ...process.env, BUN_BE_BUN: "1", OPENCODE_CONFIG_DIR: config, PATH: `${bin}:/usr/bin:/bin` },
  })
  return { dir, config, script, exec }
}

test("resolves guard settings beside OpenCode settings", () => {
  expect(resolveConfigPath({ OPENCODE_CONFIG_DIR: "/own", XDG_CONFIG_HOME: "/xdg" }, "/home")).toBe("/own/opencode-guard.json")
  expect(resolveConfigDir({ XDG_CONFIG_HOME: "/xdg" }, "/home")).toBe("/xdg/opencode")
  expect(resolveConfigDir({}, "/home")).toBe("/home/.config/opencode")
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

test("doctor parses JSONC, reports wildcard allow, and checks models only by opt-in", () => {
  const { config, script, exec } = fixture()
  script("opencode", 'case "$1" in --version) echo opencode v2.3.2;; models) test "$2" = --standalone || exit 9; echo demo/local;; *) exit 9;; esac')
  mkdirSync(config)
  writeFileSync(join(config, "opencode-guard.json"), JSON.stringify({ sandbox: {}, autoReview: { enabled: true, model: "demo/local", policy: ["Ask."] } }))
  writeFileSync(join(config, "opencode.jsonc"), '{ /* rules */ "permissions": [{"action":"*","resource":"*","effect":"allow",}], }')
  const offline = JSON.parse(exec("doctor", "--json").stdout.toString()).checks
  expect(offline).toContainEqual(expect.objectContaining({ name: "Wildcard permission", status: "warn" }))
  expect(offline).toContainEqual({ name: "OpenCode", status: "pass", detail: "opencode v2.3.2" })
  expect(offline.some((check: { name: string }) => check.name === "Review model")).toBe(false)
  const optIn = JSON.parse(exec("doctor", "--check-model", "--json").stdout.toString()).checks
  expect(optIn).toContainEqual({ name: "Review model", status: "pass", detail: "demo/local" })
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
