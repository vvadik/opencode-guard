import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, relative } from "node:path"
import { look } from "../../src/autoreview/look.ts"
import { systemDenials } from "../../src/sandbox/denials.ts"
import { shellQuote } from "../../src/sandbox/guard.ts"
import { writableEdits } from "../../src/sandbox/paths.ts"
import { sandboxConfig, sandboxSection, wrapCommand } from "../../src/sandbox/sandbox.ts"
import { tempDir } from "../tmp.ts"

const claude = {
  enabled: true,
  autoAllowBashIfSandboxed: true,
  enableWeakerNetworkIsolation: true,
  network: { allowAllUnixSockets: true, allowLocalBinding: true, allowMachLookup: ["*"], allowedDomains: ["100.64.0.1"] },
  filesystem: { allowWrite: ["~/.cache", "/tmp"], denyWrite: ["~/.cache/secret"] },
}

describe("sandboxConfig", () => {
  test("takes Claude's sandbox settings and drops Claude-only keys", () => {
    const config = sandboxConfig(claude, "/ws")
    expect(config.network.allowedDomains).toEqual(["100.64.0.1"])
    expect(config.network.allowMachLookup).toEqual(["*"])
    expect(config.network.allowAllUnixSockets).toBe(true)
    expect(config.enableWeakerNetworkIsolation).toBe(true)
    expect(config).not.toHaveProperty("enabled")
    expect(config).not.toHaveProperty("autoAllowBashIfSandboxed")
  })

  test("adds the session directory as writable and its OpenCode config as read-only", () => {
    const { filesystem } = sandboxConfig(claude, "/ws")
    expect(filesystem.allowWrite).toEqual(["~/.cache", "/tmp", "/ws"])
    expect(filesystem.denyWrite).toEqual(expect.arrayContaining(["~/.cache/secret", "/ws/.opencode", "/ws/opencode.json", "/ws/opencode.jsonc", "/ws/.git/hooks", "/ws/.git/config"]))
  })

  test("refuses a workspace whose actual name would be interpreted as a pattern", () => {
    const root = tempDir("literal-workspace")
    const workspace = join(root, "**")
    const alias = join(root, "alias")
    mkdirSync(workspace)
    symlinkSync(workspace, alias)
    for (const path of [workspace, alias, join(root, "team[west]")]) {
      expect(() => sandboxConfig({}, path)).toThrow("literal filesystem path")
    }
  })

  test("derives protections in the physical workspace and preserves user glob rules", () => {
    const root = tempDir("physical-workspace")
    const workspace = join(root, "workspace")
    const alias = join(root, "alias")
    mkdirSync(workspace)
    symlinkSync(workspace, alias)
    const allowWrite = join(root, "fixture-*.txt")
    const denyWrite = join(root, "fixture-private?.txt")
    const { filesystem } = sandboxConfig({ filesystem: { allowWrite: [allowWrite], denyWrite: [denyWrite] } }, alias)
    expect(filesystem.allowWrite).toEqual([allowWrite, alias])
    expect(filesystem.denyWrite).toEqual(expect.arrayContaining([denyWrite, join(workspace, ".opencode"), join(workspace, ".claude", "settings.json")]))
  })

  test("refuses glob syntax in a generated protection outside the workspace", () => {
    const root = tempDir("literal-config")
    const saved = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = join(root, "settings[fixture]")
    try {
      expect(() => sandboxConfig({}, root)).toThrow("literal filesystem path")
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = saved
    }
  })

  test("protects standard names under a linked global config directory before they exist", () => {
    const root = tempDir("linked-global-config-root")
    const workspace = join(root, "workspace")
    const physical = join(root, "settings")
    const link = join(root, "config")
    mkdirSync(workspace)
    mkdirSync(physical)
    symlinkSync(physical, link)
    const saved = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = link
    try {
      const { filesystem } = sandboxConfig({ filesystem: { allowWrite: [root] } }, workspace)
      for (const name of ["opencode.json", "opencode.jsonc", "opencode-guard.json", "plugin", "plugins", "AGENTS.md"]) {
        expect(filesystem.denyWrite).toContain(join(link, name))
        expect(filesystem.denyWrite).toContain(join(physical, name))
      }
      expect(filesystem.allowWrite).toEqual([root, workspace])
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = saved
    }
  })

  test("refuses a linked config whose physical name cannot be represented as a literal", () => {
    const workspace = tempDir("literal-linked-config")
    const target = join(workspace, "settings[fixture].json")
    writeFileSync(target, "{}")
    symlinkSync(target, join(workspace, "opencode.json"))
    expect(() => sandboxConfig({}, workspace)).toThrow(`cannot represent ${JSON.stringify(target)} as a literal filesystem path`)
  })

  test("keeps what Claude Code's own sandbox keeps: its config here and above, its state and secrets", () => {
    const ws = join(homedir(), "code", "proj")
    const { filesystem } = sandboxConfig(claude, ws)
    expect(filesystem.denyWrite).toEqual(
      expect.arrayContaining([
        join(ws, ".claude", "settings.json"),
        join(ws, ".claude", "skills"),
        join(ws, ".mcp.json"),
        join(homedir(), "code", ".claude", "hooks"),
        join(homedir(), ".claude", "settings.json"),
        join(homedir(), ".claude", "plugins"),
      ]),
    )
    expect(filesystem.denyWrite).not.toContain("/.claude/settings.json")
    expect(filesystem.denyRead).toEqual(expect.arrayContaining([join(homedir(), ".claude", "seed-admin"), join(homedir(), ".claude", "ide")]))
  })

  test("closes the network by default and preserves local socket options", () => {
    const { network } = sandboxConfig({ network: { allowMachLookup: ["*"] } }, "/ws")
    expect(network.allowedDomains).toEqual([])
    expect(network.strictAllowlist).toBe(true)
    expect(network.allowMachLookup).toEqual(["*"])
  })

  test("works with an empty sandbox section and rejects invalid settings", () => {
    expect(sandboxConfig({}, "/ws").network).toMatchObject({ allowedDomains: [], strictAllowlist: true })
    expect(() => sandboxConfig({ network: { allowedDomains: ["*"] } }, "/ws")).toThrow()
  })

  test("requires explicit unrestricted networking and rejects external proxies and malformed lists", () => {
    expect(sandboxConfig({ network: { unrestricted: true } }, "/ws").network).not.toHaveProperty("allowedDomains")
    expect(sandboxConfig({ network: { strictAllowlist: false } }, "/ws").network.strictAllowlist).toBe(true)
    for (const network of [
      { unrestricted: true, allowedDomains: [] }, { unrestricted: true, deniedDomains: [] },
      { httpProxyPort: 123 }, { unrestricted: true, socksProxyPort: 123 }, { allowedDomains: "example.com" },
    ]) expect(() => sandboxConfig({ network }, "/ws")).toThrow()
    expect(() => sandboxConfig(sandboxSection({ filesystem: { allowWrite: "/tmp" } }), "/ws")).toThrow("sandbox.filesystem.allowWrite")
  })
})

describe("sandboxSection", () => {
  test("takes the section as read from the config file, and throws without one", () => {
    expect(sandboxSection(claude)).toEqual(claude)
    for (const missing of [undefined, null, [], "x"]) expect(() => sandboxSection(missing)).toThrow("no sandbox section")
  })
})

// Seatbelt cannot nest: inside another agent's sandbox these runs are skipped.
const nested = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]).exitCode !== 0

describe.skipIf(nested)("wrapCommand (real sandbox)", () => {
  test("keeps optional home directories read-only unless an explicit write rule covers the target", async () => {
    const home = tempDir("sandbox-write-home")
    const workspace = join(home, "workspace")
    const npmLogs = join(home, ".npm/_logs")
    const claudeDebug = join(home, ".claude/debug")
    const allowed = join(npmLogs, "allowed")
    for (const dir of [workspace, allowed, claudeDebug]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(npmLogs, "read.txt"), "npm fixture")
    writeFileSync(join(claudeDebug, "read.txt"), "claude fixture")
    const saved = process.env.HOME
    process.env.HOME = home
    try {
      const run = async (filesystem: { allowWrite?: string[]; denyWrite?: string[] }, command: string) => {
        const config = sandboxConfig({ filesystem }, workspace)
        const wrapped = await wrapCommand(command, "/bin/zsh", config, `home-scope-${process.pid}`)
        return Bun.spawnSync(["/bin/sh", "-c", wrapped], { cwd: workspace })
      }
      const workspaceFile = join(workspace, "fixture.txt")
      const npmSibling = join(npmLogs, "sibling.txt")
      const claudeSibling = join(claudeDebug, "sibling.txt")
      const defaults = await run({}, [
        `/bin/cat ${shellQuote(join(npmLogs, "read.txt"))} ${shellQuote(join(claudeDebug, "read.txt"))}`,
        "printf fixture > /dev/null && echo device-ok",
        ...[workspaceFile, npmSibling, claudeSibling].map((path) => `printf fixture > ${shellQuote(path)}`),
      ].join("\n"))
      expect(defaults.stdout.toString()).toContain("npm fixtureclaude fixture")
      expect(defaults.stdout.toString()).toContain("device-ok")
      expect(readFileSync(workspaceFile, "utf8")).toBe("fixture")
      expect(existsSync(npmSibling)).toBe(false)
      expect(existsSync(claudeSibling)).toBe(false)
      const allowedFile = join(allowed, "fixture.txt")
      const globFile = join(claudeDebug, "allowed-fixture.txt")
      const denied = join(allowed, "denied.txt")
      await run({ allowWrite: [allowed, join(claudeDebug, "allowed-*.txt")], denyWrite: [denied] },
        [allowedFile, globFile, npmSibling, claudeSibling, denied].map((path) => `printf fixture > ${shellQuote(path)}`).join("\n"))
      expect(readFileSync(allowedFile, "utf8")).toBe("fixture")
      expect(readFileSync(globFile, "utf8")).toBe("fixture")
      expect(existsSync(npmSibling)).toBe(false)
      expect(existsSync(claudeSibling)).toBe(false)
      expect(existsSync(denied)).toBe(false)
    } finally {
      if (saved === undefined) delete process.env.HOME
      else process.env.HOME = saved
    }
  })

  test("Seatbelt and the reviewer anchor a relative read deny at the host process cwd", async () => {
    const root = tempDir("relative-read-rule")
    const workspace = join(root, "workspace")
    const closed = join(root, "rules", "closed")
    mkdirSync(workspace)
    mkdirSync(closed, { recursive: true })
    const blocked = join(closed, "fixture.txt")
    writeFileSync(blocked, "blocked fixture")
    writeFileSync(join(workspace, "fixture.txt"), "workspace fixture")
    symlinkSync(blocked, join(workspace, "alias.txt"))
    const config = sandboxConfig({ filesystem: { denyRead: [relative(process.cwd(), closed) + "/**"] } }, workspace)
    const lookup = { cwd: workspace, denyRead: config.filesystem.denyRead }
    expect(look({ kind: "read", path: "fixture.txt" }, lookup)).toBe("1: workspace fixture")
    expect(look({ kind: "read", path: "alias.txt" }, lookup)).toBe("Not read: this path is kept unreadable.")
    const wrapped = await wrapCommand("/bin/cat fixture.txt; /bin/cat alias.txt", "/bin/zsh", config, `relative-read-${process.pid}`)
    const proc = Bun.spawnSync(["/bin/sh", "-c", wrapped], { cwd: workspace })
    expect(proc.stdout.toString()).toBe("workspace fixture")
    expect(proc.stderr.toString()).toMatch(/operation not permitted/i)
    expect(proc.exitCode).not.toBe(0)
  })

  test("enforces the physical protections and user's glob rules with the same writable scope as the edit shortcut", async () => {
    const root = tempDir("literal-seatbelt")
    const workspace = join(root, "workspace")
    const alias = join(root, "alias")
    const sibling = join(root, "workspace-sibling")
    mkdirSync(workspace)
    mkdirSync(sibling)
    symlinkSync(workspace, alias)
    const inside = join(workspace, "new.txt")
    const protectedFile = join(workspace, "opencode.json")
    const outside = join(sibling, "new.txt")
    const allowedByGlob = join(root, "fixture-allowed.txt")
    const deniedByGlob = join(root, "fixture-private1.txt")
    writeFileSync(allowedByGlob, "before")
    writeFileSync(deniedByGlob, "before")
    const config = sandboxConfig({
      filesystem: {
        allowWrite: [workspace, join(root, "fixture-*.txt")],
        denyWrite: [join(root, "fixture-private?.txt")],
      },
    }, alias)
    const paths = [inside, allowedByGlob, protectedFile, outside, deniedByGlob]
    expect(paths.map((file) => writableEdits([file], alias, config.filesystem))).toEqual([true, true, false, false, false])
    const command = paths.map((file) => `printf permitted > ${shellQuote(file)}`).join("\n")
    const wrapped = await wrapCommand(command, "/bin/zsh", config, `literal-${process.pid}`)
    const proc = Bun.spawnSync(["/bin/sh", "-c", wrapped])
    expect(readFileSync(inside, "utf8")).toBe("permitted")
    expect(readFileSync(allowedByGlob, "utf8")).toBe("permitted")
    expect(existsSync(protectedFile)).toBe(false)
    expect(existsSync(outside)).toBe(false)
    expect(readFileSync(deniedByGlob, "utf8")).toBe("before")
    expect(proc.stderr.toString()).toMatch(/operation not permitted/i)
  })

  test("keeps global plugin directories and parent config sources read-only under an explicit write root", async () => {
    const root = tempDir("sandbox-config-sources")
    const configDir = join(root, "config")
    const project = join(root, "project")
    const parent = join(project, "src")
    const workspace = join(parent, "nested")
    const paths = [
      join(configDir, "plugin", "local.ts"),
      join(configDir, "plugins", "local.ts"),
      join(parent, "opencode.json"),
      join(project, "opencode.jsonc"),
      join(parent, ".opencode", "plugin", "local.ts"),
      join(project, ".opencode", "plugins", "local.ts"),
    ]
    mkdirSync(workspace, { recursive: true })
    for (const path of paths) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, "fixture")
    }
    const saved = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = configDir
    try {
      expect(sandboxConfig({}, workspace).filesystem.allowWrite).toEqual([workspace])
      const config = sandboxConfig({ filesystem: { allowWrite: [root] } }, workspace)
      const absent = join(parent, ".opencode", "opencode.jsonc")
      const ordinary = join(parent, "ordinary.txt")
      const command = [...paths, absent, ordinary].map((path) => `printf changed > ${shellQuote(path)}`).join("\n")
      const wrapped = await wrapCommand(command, "/bin/zsh", config, `config-sources-${process.pid}`)
      const proc = Bun.spawnSync(["/bin/sh", "-c", wrapped], { cwd: workspace })
      expect(proc.exitCode).toBe(0)
      expect(proc.stderr.toString()).toMatch(/operation not permitted/i)
      for (const path of paths) expect(readFileSync(path, "utf8")).toBe("fixture")
      expect(existsSync(absent)).toBe(false)
      expect(readFileSync(ordinary, "utf8")).toBe("changed")
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = saved
    }
  })

  test("denies writes to linked config names and physical targets under an explicitly writable parent", async () => {
    const root = tempDir("sandbox-linked-config-sources")
    const project = join(root, "project")
    const workspace = join(project, "nested")
    const configDir = join(root, "config")
    const data = join(root, "fixtures")
    mkdirSync(workspace, { recursive: true })
    mkdirSync(configDir)
    mkdirSync(data)
    const links = [
      { link: join(project, "opencode.jsonc"), target: join(data, "project.jsonc"), directory: false },
      { link: join(project, ".opencode"), target: join(data, "project-settings"), directory: true },
      { link: join(configDir, "AGENTS.md"), target: join(data, "global-instructions.txt"), directory: false },
      { link: join(configDir, "plugins"), target: join(data, "global-plugins"), directory: true },
    ]
    const existing: string[] = []
    const absent: string[] = []
    for (const { link, target, directory } of links) {
      if (directory) {
        mkdirSync(target)
        writeFileSync(join(target, "existing.txt"), "fixture")
        existing.push(join(link, "existing.txt"), join(target, "existing.txt"))
        absent.push(join(link, "new.txt"), join(target, "new.txt"))
      } else {
        writeFileSync(target, "fixture")
        existing.push(link, target)
      }
      symlinkSync(target, link)
    }
    const saved = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = configDir
    try {
      const config = sandboxConfig({ filesystem: { allowWrite: [root] } }, workspace)
      expect(config.filesystem.allowWrite).toEqual([root, workspace])
      expect(config.filesystem.denyWrite).toEqual(expect.arrayContaining(links.flatMap(({ link, target }) => [link, target])))
      const ordinary = join(data, "ordinary.txt")
      const command = [
        ...[...existing, ...absent].map((path) => `printf changed > ${shellQuote(path)}`),
        ...links.map(({ link }) => `/bin/rm ${shellQuote(link)}`),
        `printf changed > ${shellQuote(ordinary)}`,
      ].join("\n")
      const wrapped = await wrapCommand(command, "/bin/zsh", config, `linked-config-sources-${process.pid}`)
      const proc = Bun.spawnSync(["/bin/sh", "-c", wrapped], { cwd: workspace })
      expect(proc.exitCode).toBe(0)
      expect(proc.stderr.toString()).toMatch(/operation not permitted/i)
      for (const { link, target } of links) expect(readlinkSync(link)).toBe(target)
      for (const path of existing) expect(readFileSync(path, "utf8")).toBe("fixture")
      for (const path of absent) expect(existsSync(path)).toBe(false)
      expect(readFileSync(ordinary, "utf8")).toBe("changed")
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = saved
    }
  })

  test("writes only where the config allows, and the system log has what it denied under the command's id", async () => {
    const denials = systemDenials()
    const id = `probe-${process.pid}`
    denials.watch(id)
    await Bun.sleep(1_000) // `log stream` starting
    const workspace = tempDir("real")
    const outside = join(homedir(), `.guard-probe-${process.pid}`)
    const config = sandboxConfig({ filesystem: { allowWrite: [] } }, workspace)
    const command = `touch ${workspace}/ok && echo inside-ok; touch ${workspace}/.opencode-x; mkdir -p ${workspace}/.opencode 2>&1 | tail -1; touch ${outside} 2>&1 | tail -1`
    const wrapped = await wrapCommand(command, "/bin/zsh", config, id)
    const proc = Bun.spawn(["/bin/sh", "-c", wrapped], { stdout: "pipe", stderr: "pipe" })
    const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
    await proc.exited
    expect(out).toContain("inside-ok")
    expect(out).toContain(`${outside}: Operation not permitted`)
    expect(out).toContain(`${workspace}/.opencode: Operation not permitted`)
    for (let i = 0; i < 20 && !denials.seen(id).some((line) => line.includes(outside)); i++) await Bun.sleep(100)
    expect(denials.seen(id)).toContainEqual(expect.stringContaining(`file-write-create ${outside}`))
    denials.release(id)
  })
})
