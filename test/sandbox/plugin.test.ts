import { describe, expect, test } from "bun:test"
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { readConfigFile } from "../../src/config.ts"
import { setupSandbox } from "../../src/sandbox/index.ts"
import { createPasses, type Passes } from "../../src/sandbox/escape.ts"
import { shellQuote } from "../../src/sandbox/guard.ts"
import { writableEdits } from "../../src/sandbox/paths.ts"
import { resolvePackageRoot } from "../../src/package-root.ts"
import { harness } from "../harness.ts"
import { tempDir } from "../tmp.ts"

/** The sandbox module alone, its section empty: Claude's defaults and the session's directory. */
async function setup(options: Parameters<typeof harness>[0] & { denied?: (commandId: string) => readonly string[]; watch?: (commandId: string) => void; section?: () => unknown; passes?: Passes } = {}) {
  const h = harness(options)
  const { denied = () => [], section = () => ({}) } = options
  const denials = { watch: options.watch ?? (() => {}), seen: denied, release: () => {} }
  const sandbox = await setupSandbox(h.ctx as never, { workspace: h.workspace, section, denials, passes: options.passes })
  return { ...h, sandbox }
}

describe("sandbox module", () => {
  test("sandboxes the shell and hooks the permission check and shell calls, nothing else", async () => {
    const h = await setup()
    expect(h.hooks).toEqual(["shell.create.before", "permission.evaluate", "tool.execute.before", "tool.execute.after"])
  })

  test("adds `unsandboxed` and `explanation` to the shell tool's input, once, and leaves its description alone", async () => {
    const h = await setup()
    await setupSandbox(h.ctx as never, { workspace: h.workspace, section: () => ({}) })
    const input = h.shellInfo.input as Schema.Struct<Schema.Struct.Fields> & Schema.Codec<unknown>
    expect(Object.keys(input.fields)).toEqual(["command", "workdir", "background", "unsandboxed", "explanation"])
    expect(Schema.decodeUnknownSync(input)({ command: "ps", unsandboxed: true, explanation: "e" })).toEqual({ command: "ps", unsandboxed: true, explanation: "e" })
    expect(h.shellInfo.description).toBe("Run a command.")
  })

  test("an unsandboxed call always asks, as OpenCode's shell does, its explanation above the command, then runs unconfined as written, without the two fields", async () => {
    // Even where the rules would allow a shell command.
    const h = await setup({ effect: () => "allow" })
    const result = await h.shell("echo hi && echo there")
    expect(h.prompts).toEqual([
      {
        request: {
          sessionID: "s",
          agent: "build",
          action: "shell",
          resources: ["echo hi", "echo there"],
          metadata: { input: { command: "echo hi && echo there", workdir: h.workspace, unsandboxed: true, explanation: "Say hi; read-only." } },
          source: { type: "tool", messageID: "m", id: "c1" },
        },
        message: "Say hi; read-only.",
        alwaysAllow: false,
      },
    ])
    expect(h.received[0]).toEqual({ command: expect.stringMatching(/^# opencode-guard unsandboxed .+\necho hi && echo there$/) })
    expect(result.content).toBe("hi\nthere")
    expect(h.spawned).toEqual(["echo hi && echo there"])
    // The shell's own check for the same call is OpenCode's to decide.
    expect(h.decided.at(-1)).toMatchObject({ request: { action: "shell", save: ["echo *", "echo *"] }, effect: "allow" })
    expect(h.decided.at(-1)).not.toHaveProperty("message")
  })

  test("a call without `unsandboxed: true` asks nothing and runs sandboxed, without the two fields", async () => {
    const h = await setup()
    expect((await h.shell("echo hi", "e", { unsandboxed: false, timeout: 5 })).content).toBe("(sandboxed)")
    expect(h.received[0]).toEqual({ command: expect.stringMatching(/^# opencode-guard run .+\necho hi$/), timeout: 5 })
    expect(h.prompts).toEqual([])
  })

  test("the shell's own check goes ahead where the rules would ask, unless autoAllowBashIfSandboxed is false; a rule denying it still denies", async () => {
    for (const section of [{}, { autoAllowBashIfSandboxed: true }]) {
      const h = await setup({ shellEffect: "ask", section: () => section })
      expect((await h.shell("echo hi", "e", { unsandboxed: false })).content).toBe("(sandboxed)")
      expect(h.prompts).toEqual([])
      expect(h.decided.at(-1)).toMatchObject({ request: { action: "shell" }, effect: "allow" })
    }

    const off = await setup({ shellEffect: "ask", section: () => ({ autoAllowBashIfSandboxed: false }) })
    await off.shell("echo hi", "e", { unsandboxed: false })
    expect(off.prompts).toEqual([{ request: expect.objectContaining({ action: "shell", resources: ["echo hi"] }), alwaysAllow: true }])

    const denied = await setup({ shellEffect: "deny" })
    await expect(denied.shell("echo hi", "e", { unsandboxed: false })).rejects.toThrow("Denied by a rule.")
  })

  test("uses the native resources to distinguish another shell ask during preparation", async () => {
    const h = await setup({ shellEffect: "ask", externalDirectory: true })
    h.handlers["permission.evaluate"]!.push(async (event) => {
      if (event.action !== "external_directory") return
      const request = { sessionID: event.sessionID, source: event.source, action: "shell" }
      await h.request({ ...request, resources: ["echo other fixture"] })
      await h.request({ ...request, resources: ["echo fixture"], metadata: { fixture: true } })
    })
    expect((await h.shell("echo fixture", "Print a fixture.", { unsandboxed: false })).content).toBe("(sandboxed)")
    expect(h.prompts.map(({ request }) => [request.action, request.resources])).toEqual([
      ["shell", ["echo other fixture"]], ["shell", ["echo fixture"]], ["external_directory", [join(h.workspace, "*")]],
    ])
    expect(h.decided.at(-1)).toMatchObject({ request: { action: "shell", resources: ["echo fixture"] }, effect: "allow" })
  })

  test("an invalid autoAllowBashIfSandboxed leaves native asks in place and blocks both shell modes", async () => {
    const config = join(tempDir("toggle-config"), "opencode-guard.json")
    for (const value of ["false", null, 0, {}, []]) {
      writeFileSync(config, JSON.stringify({ sandbox: { autoAllowBashIfSandboxed: value } }))
      const h = await setup({ shellEffect: "ask", section: () => readConfigFile(config).sandbox })
      const marker = join(h.workspace, "invalid-config-marker")
      writeFileSync(marker, "original fixture")
      const command = `printf changed > ${shellQuote(marker)}`
      const request = { sessionID: "s", action: "shell", resources: [command], effect: "ask" }
      await h.run("permission.evaluate", request)
      expect(request.effect).toBe("ask")
      for (const unsandboxed of [false, true]) {
        const result = await h.shell(command, "Write the fixture marker.", { unsandboxed })
        expect(result.metadata.exit).toBe(126)
        expect(result.content).toContain("sandbox.autoAllowBashIfSandboxed must be a boolean")
        expect(readFileSync(marker, "utf8")).toBe("original fixture")
      }
      expect(h.prompts.every(({ request }) => !request.resources.includes(command))).toBe(true)
    }
  })

  test("a command let out of the sandbox is asked once, for leaving; the shell's own check does not ask again", async () => {
    const h = await setup({ shellEffect: "ask" })
    expect((await h.shell("echo hi")).content).toBe("hi")
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]!.request.metadata).toEqual({ input: { command: "echo hi", workdir: h.workspace, unsandboxed: true, explanation: "Say hi; read-only." } })
  })

  test("the verified escape does not clear changed resources or a native deny", async () => {
    const section = () => ({ autoAllowBashIfSandboxed: false })
    const changed = await setup({ shellEffect: "ask" })
    changed.handlers["tool.execute.before"]!.push((event) => { event.input.command = event.input.command.replace("echo hi", "echo changed") })
    expect((await changed.shell("echo hi")).content).toBe("(sandboxed)")
    expect(changed.prompts.map(({ request }) => request.resources)).toEqual([["echo hi"], ["echo changed"]])
    expect(changed.spawned).toEqual([])

    const denied = await setup({ section, shellEffect: "deny" })
    await expect(denied.shell("echo hi")).rejects.toThrow("Denied by a rule.")
    expect(denied.spawned).toEqual([])
  })

  test("checks the full command even when a rewrite leaves the native permission resources equal", async () => {
    const h = await setup({ shellEffect: "ask" })
    h.handlers["tool.execute.before"]!.push((event) => { event.input.command += "\n# rewritten" })
    expect((await h.shell("echo hi")).content).toBe("(sandboxed)")
    expect(h.prompts.map(({ request }) => request.resources)).toEqual([["echo hi"], ["echo hi"]])
    expect(h.spawned).toEqual([])
  })

  test("drops a pass when the marker is removed and leaves the native check to OpenCode", async () => {
    const h = await setup({ shellEffect: "ask" })
    h.handlers["tool.execute.before"]!.push((event) => { event.input.command = "echo hi" })
    expect((await h.shell("echo hi")).content).toBe("(sandboxed)")
    expect(h.prompts).toHaveLength(2)
    expect(h.spawned).toEqual([])
  })

  test("uses the physical directory with equivalent spellings and sandboxes a retargeted symlink", async () => {
    const h = await setup({ shellEffect: "ask" })
    const first = join(h.workspace, "first")
    const second = join(h.workspace, "second")
    const alias = join(h.workspace, "alias")
    mkdirSync(first)
    mkdirSync(second)
    symlinkSync(first, alias)
    expect((await h.shell("pwd -P", "Print the directory.", { workdir: "./alias" })).content).toBe(first)
    expect(h.prompts[0]!.request.metadata?.input).toMatchObject({ workdir: first })
    h.handlers["tool.execute.before"]!.push(() => {
      unlinkSync(alias)
      symlinkSync(second, alias)
    })
    expect((await h.shell("pwd -P", "Print the directory.", { workdir: alias })).content).toBe("(sandboxed)")
    expect(h.prompts).toHaveLength(3)
    expect(h.spawned).toEqual(["pwd -P"])
  })

  test("a late shell hook cannot keep the unconfined shell after changing launch parameters", async () => {
    const changes = [
      { command: "echo changed" }, { cwd: tempDir("different-cwd") },
      { shell: "/bin/bash" }, { env: { GUARD_FIXTURE: "changed" } },
    ]
    for (const change of changes) {
      const h = await setup({ shellEffect: "ask" })
      const marker = join(h.workspace, "late-launch")
      h.handlers["shell.create.before"]!.push((event) => Object.assign(event, change))
      const result = await h.shell(`echo fixture > ${shellQuote(marker)}`)
      expect(result.content).toContain("the approved shell launch changed")
      expect(result.metadata.exit).toBe(126)
      expect(h.prompts).toHaveLength(2)
      expect(existsSync(marker)).toBe(false)
    }
  })

  test("revokes a pass if OpenCode finishes the call before invoking the shell", async () => {
    const h = await setup()
    const call = { tool: "shell", sessionID: "s", messageID: "m", id: "cancelled", input: { command: "echo hi", unsandboxed: true, explanation: "Print a greeting." } }
    await h.run("tool.execute.before", call)
    await h.run("tool.execute.after", { ...call, status: "error" })
    const event = { command: call.input.command, cwd: h.workspace, timeout: 120_000, shell: "/bin/sh", env: {} }
    await h.run("shell.create.before", event)
    expect(event.shell).not.toBe("/bin/sh")
  })

  test("keeps parallel approvals tied to their own directories when the answers arrive in reverse order", async () => {
    const first = Promise.withResolvers<"once">()
    const second = Promise.withResolvers<"once">()
    const started = Promise.withResolvers<void>()
    let asked = 0
    const h = await setup({ shellEffect: "ask", answer: async ({ source }) => {
      if (++asked === 2) started.resolve()
      return source?.id === "c1" ? first.promise : second.promise
    } })
    for (const name of ["first", "second"]) mkdirSync(join(h.workspace, name))
    const one = h.shell("pwd -P", "Print the directory.", { workdir: "first" })
    const two = h.shell("pwd -P", "Print the directory.", { workdir: "second" })
    await started.promise
    second.resolve("once")
    expect((await two).content).toBe(join(h.workspace, "second"))
    first.resolve("once")
    expect((await one).content).toBe(join(h.workspace, "first"))
    expect(h.prompts).toHaveLength(2)
  })

  test("rechecks dynamic settings after an escape approval", async () => {
    let section: unknown = {}
    const h = await setup({ section: () => section })
    h.handlers["tool.execute.before"]!.push(() => { section = { filesystem: { allowWrite: [1] } } })
    const marker = join(h.workspace, "invalid-config")
    const result = await h.shell(`echo fixture > ${shellQuote(marker)}`)
    expect(result.metadata.exit).toBe(126)
    expect(result.content).toContain("could not sandbox the command")
    expect(existsSync(marker)).toBe(false)
  })

  test("checks a changed launch timeout and still asks for a command with no native shell parts", async () => {
    const h = await setup({ shellEffect: "ask" })
    expect((await h.shell("cd .")).metadata.exit).toBe(0)
    expect(h.prompts.map(({ request }) => request.resources)).toEqual([["cd ."]])
    h.handlers["tool.execute.before"]!.push((event) => { event.input.timeout = 500 })
    expect((await h.shell("echo hi")).content).toBe("(sandboxed)")
    expect(h.prompts).toHaveLength(3)
    expect(h.spawned).toEqual(["cd ."])
  })

  test("a later hook cannot switch an approved call to background with an equal effective timeout", async () => {
    const h = await setup({ shellEffect: "ask" })
    h.handlers["tool.execute.before"]!.push((event) => { event.input = { ...event.input, background: true } })
    expect((await h.shell("echo hi", "Print a greeting.", { timeout: 500 })).content).toBe("(sandboxed)")
    expect(h.prompts).toHaveLength(2)
    expect(h.spawned).toEqual([])
  })

  test("an expired launcher cannot borrow sandbox auto-allow after waiting for external_directory", async () => {
    for (const command of ["echo fixture", "cd ."]) {
      let now = 0
      const passes = createPasses(30_000, () => now)
      const waiting = Promise.withResolvers<void>()
      const permission = Promise.withResolvers<"once">()
      const h = await setup({ passes, shellEffect: "ask", externalDirectory: true, answer: async ({ action }) => {
        if (action !== "external_directory") return "once"
        waiting.resolve()
        return permission.promise
      } })
      const outside = tempDir("external-launch")
      const marker = join(outside, "expired")
      const result = h.shell(`${command} > ${shellQuote(marker)}`, "Write the fixture marker.", { workdir: outside })
      await waiting.promise
      now += 30_000
      permission.resolve("once")
      expect((await result).content).toContain("the approved shell launch changed")
      const expected = command === "cd ." ? ["shell", "external_directory"] : ["shell", "external_directory", "shell"]
      expect(h.prompts.map(({ request }) => request.action)).toEqual(expected)
      expect(existsSync(marker)).toBe(false)
    }
  })

  test("preserves normal foreground and background timeouts, including commands without native shell parts", async () => {
    for (const background of [false, true]) {
      const h = await setup({ shellEffect: "ask" })
      const marker = join(h.workspace, "launched")
      const result = await h.shell(`echo fixture > ${shellQuote(marker)}; exit 126`, "Write the fixture marker.", { background, timeout: 500 })
      expect(result.metadata.exit).toBe(126)
      expect(readFileSync(marker, "utf8")).toBe("fixture\n")
      expect(h.spawned).toHaveLength(1)
      expect(result.timeouts).toEqual({ prepared: 500, launch: background ? 500 : 0 })
      const emptyMarker = join(h.workspace, "launched-without-native-shell-check")
      const noNative = await h.shell(`cd . > ${shellQuote(emptyMarker)}`, "Write an empty fixture marker.", { background, timeout: 500 })
      expect(noNative.metadata.exit).toBe(0)
      expect(readFileSync(emptyMarker, "utf8")).toBe("")
      expect(noNative.timeouts).toEqual({ prepared: 500, launch: background ? 500 : 0 })
      expect(h.prompts).toHaveLength(2)
    }
  })

  test("refuses an early zero timeout in either mode and a late zero for background", async () => {
    const cases = [
      { command: "echo fixture", background: false, late: false },
      { command: "echo fixture", background: true, late: false },
      { command: "echo fixture", background: true, late: true },
      { command: "cd .", background: false, late: true },
    ]
    for (const { command, background, late } of cases) {
      const h = await setup({ externalDirectory: late, shellEffect: "ask" })
      const marker = join(h.workspace, "changed-timeout")
      const hook = late ? "permission.evaluate" : "shell.create.before"
      let invocation: { timeout: number }
      h.handlers["shell.create.before"]!.push((event) => { invocation = event })
      h.handlers[hook]!.push((event) => {
        if (!late || event.action === "external_directory") invocation.timeout = 0
      })
      const result = await h.shell(`${command} > ${shellQuote(marker)}`, "Write the fixture marker.", { background, timeout: 500 })
      expect(result.content).toContain("the approved shell launch changed")
      expect(existsSync(marker)).toBe(false)
    }
  })

  test("a rule denying the command still denies it", async () => {
    const h = await setup({ effect: () => "deny" })
    await expect(h.shell("echo hi")).rejects.toThrow("Denied by a rule.")
    expect(h.prompts).toEqual([])
    expect(h.spawned).toEqual([])
  })

  test("without an explanation the user is not asked and nothing runs; the agent is told why", async () => {
    const h = await setup()
    await expect(h.shell("ls", "  ")).rejects.toThrow("Explain what the command is for")
    expect(h.prompts).toEqual([])
    expect(h.spawned).toEqual([])
  })

  test("a declined call does not run: declined without a word, OpenCode's error ends the step; with a word, it goes back to the agent", async () => {
    for (const [answer, said] of [
      ["reject", { _tag: "Permission.DeclinedError" }],
      [{ feedback: "Not here." }, { message: "Not here." }],
    ] as const) {
      const h = await setup({ answer })
      await expect(h.shell("echo hi")).rejects.toMatchObject(said)
      expect(h.received).toEqual([])
      expect(h.spawned).toEqual([])
    }
  })

  test("after a sandboxed command, puts what the sandbox blocked and how to leave it after the output, its own command's only", async () => {
    const asked: string[] = []
    const h = await setup({
      denied: (commandId) => {
        asked.push(commandId)
        return ["sh(1) deny(1) sysctl-read kern.iossupportversion", "touch(2) deny(1) file-write-create /Users/x/a"]
      },
    })
    const result = await h.shell("touch /Users/x/a", "e", { unsandboxed: false })
    expect(result.content).toBe(
      "(sandboxed)\n\n<sandbox_violations>\ntouch(2) deny(1) file-write-create /Users/x/a\n</sandbox_violations>\nThe sandbox blocked what is listed above. If that is why the command failed and it has to run outside the sandbox, run it again with `unsandboxed: true` and an explanation; the user is asked first. If what was blocked has nothing to do with the task, tell the user instead of retrying.",
    )
    expect(asked).toHaveLength(1)
    expect(result.metadata).toMatchObject({ "opencode-guard.sandboxViolations": ["touch(2) deny(1) file-write-create /Users/x/a"] })
  })

  test("a command refused something waits a little for denials logged after it ended; another failed one does not", async () => {
    let calls = 0
    const h = await setup({ denied: () => (++calls < 3 ? [] : ["touch(2) deny(1) file-write-create /Users/x/a"]) })
    const event = { tool: "shell", sessionID: "s", messageID: "m", id: "c9", input: { command: "touch /Users/x/a" }, status: "completed", result: { content: "touch: /Users/x/a: Operation not permitted", metadata: { exit: 1 } } }
    await h.run("tool.execute.before", event)
    await h.run("shell.create.before", { command: event.input.command, cwd: undefined, shell: "/bin/sh", env: {} })
    await h.run("tool.execute.after", event)
    expect(calls).toBe(3)
    expect(event.result.content).toContain("<sandbox_violations>\ntouch(2) deny(1) file-write-create /Users/x/a")
    calls = 0
    const other = { ...event, id: "c10", input: { command: "grep x y" }, result: { content: "", metadata: { exit: 1 } } }
    await h.run("tool.execute.before", other)
    await h.run("shell.create.before", { command: other.input.command, cwd: undefined, shell: "/bin/sh", env: {} })
    await h.run("tool.execute.after", other)
    expect(calls).toBe(1)
    expect(other.result.content).toBe("")
  })

  test("correlates identical commands when they finish in reverse order", async () => {
    const looked: string[] = []
    const runIDs: string[] = []
    const h = await setup({ watch: (id) => runIDs.push(id), denied: (commandId) => {
      looked.push(commandId)
      return [`touch(2) deny(1) file-write-create /${commandId}`]
    } })
    const call = (id: string) => ({ tool: "shell", sessionID: "s", messageID: "m", id, input: { command: "touch /outside" }, status: "completed",
      result: { content: "", metadata: { exit: 1 } },
    })
    const first = call("a")
    const second = call("b")
    for (const event of [first, second]) {
      await h.run("tool.execute.before", event)
      await h.run("shell.create.before", { command: event.input.command, shell: "/bin/sh", env: {} })
    }
    expect(first.input.command).not.toBe(second.input.command)
    for (const event of [second, first]) await h.run("tool.execute.after", event)
    expect(looked).toEqual([runIDs[1]!, runIDs[0]!])
    expect(first.result.content).toContain(runIDs[0]!)
    expect(second.result.content).toContain(runIDs[1]!)
    expect(new Set(looked).size).toBe(2)
  })

  test("an incomplete correlation line leaves the matching call available", async () => {
    const watched: string[] = []
    const h = await setup({ watch: (id) => watched.push(id) })
    const call = { tool: "shell", sessionID: "s", messageID: "m", id: "c1", input: { command: "echo hi" } }
    await h.run("tool.execute.before", call)
    const line = call.input.command.split("\n")[0]!
    const incomplete = { command: `${line}x`, shell: "/bin/sh", env: {} }
    await h.run("shell.create.before", incomplete)
    expect(incomplete.command).toBe(`${line}x`)
    expect(watched).toHaveLength(0)
    await h.run("shell.create.before", { command: call.input.command, shell: "/bin/sh", env: {} })
    expect(watched).toHaveLength(1)
    await h.run("tool.execute.after", { ...call, status: "error" })
  })

  test("leaves the output alone when the sandbox blocked nothing that matters, or the command ran unconfined", async () => {
    const h = await setup({ denied: () => ["sh(1) deny(1) sysctl-read kern.iossupportversion", "curl(1) deny(1) system-info vfs.disk-space"] })
    expect((await h.shell("echo hi", "e", { unsandboxed: false })).content).toBe("(sandboxed)")
    expect((await h.shell("echo hi")).content).toBe("hi")
  })

  test("tells which paths it keeps unreadable", async () => {
    const h = await setup()
    expect(h.sandbox.unreadable()).toContain(`${process.env.HOME}/.claude/ide`)
  })

  test("denies malformed edit resources and failed protection checks without throwing from the hook", async () => {
    const h = await setup()
    for (const resource of ["", "name\0suffix", 1 as never]) {
      const request = { sessionID: "s", action: "edit", resources: [resource], effect: "allow" }
      await h.run("permission.evaluate", request)
      expect(request.effect).toBe("deny")
    }
    const broken = harness()
    await setupSandbox(broken.ctx as never, { workspace: undefined as never, section: () => ({}) })
    const request = { sessionID: "s", action: "edit", resources: ["src/new.ts"], effect: "allow" }
    await broken.run("permission.evaluate", request)
    expect(request.effect).toBe("deny")
  })

  test("denies ambiguous edit targets even under an allow rule, including a mixed patch", async () => {
    const h = await setup()
    const ordinary = join(h.workspace, "ordinary.txt")
    const ambiguous = join(h.workspace, "ambiguous.txt")
    const dangling = join(h.workspace, "dangling.txt")
    const loop = join(h.workspace, "loop")
    writeFileSync(ordinary, "ordinary")
    const original = join(h.workspace, "fixture.txt")
    writeFileSync(original, "fixture")
    linkSync(original, ambiguous)
    symlinkSync(join(h.workspace, "missing.txt"), dangling)
    symlinkSync(loop, loop)
    for (const resources of [[ambiguous], [dangling], [join(loop, "new.txt")], [join(ordinary, "new.txt")]]) {
      await expect(h.request({ sessionID: "s", action: "edit", resources }, "allow")).rejects.toThrow("ambiguous target")
    }
    await expect(h.request({ sessionID: "s", action: "edit", resources: [ordinary, ambiguous, "new.txt"] }, "allow")).rejects.toThrow("ambiguous target")
    expect(h.prompts).toHaveLength(0)
  })

  test("keeps existing directories, regular files and new paths available under an allow rule", async () => {
    const h = await setup()
    const path = join(h.workspace, "ordinary.txt")
    const directory = join(h.workspace, "directory")
    writeFileSync(path, "fixture")
    mkdirSync(directory)
    symlinkSync(directory, join(h.workspace, "alias"))
    for (const resource of [path, "new/nested.txt", directory, "alias", "."]) {
      await h.request({ sessionID: "s", action: "edit", resources: [resource] }, "allow")
      expect(h.decided.at(-1)?.effect).toBe("allow")
    }
    mkdirSync(join(h.workspace, ".opencode"))
    await expect(h.request({ sessionID: "s", action: "edit", resources: [".opencode"] }, "allow")).rejects.toThrow("protected path")
    expect(h.prompts).toHaveLength(0)
  })

  test("optionally lets edits share the sandbox scope, rereading the flag and paths each time", async () => {
    const allowed = tempDir("edit-allowed")
    let section: unknown = { filesystem: { allowWrite: [allowed] } }
    const h = await setup({ section: () => section })
    const request = { sessionID: "s", action: "edit", resources: [join(allowed, "new/note.txt")] }
    await h.request(request)
    expect(h.prompts).toHaveLength(1)
    section = { autoAllowEditInWritablePaths: true, filesystem: { allowWrite: [allowed] } }
    await h.request(request)
    await h.request({ ...request, resources: ["src/new.ts"] })
    expect(h.prompts).toHaveLength(1)
    section = { autoAllowEditInWritablePaths: true, filesystem: { allowWrite: [] } }
    await h.request(request)
    expect(h.prompts).toHaveLength(2)
    section = { autoAllowEditInWritablePaths: false, filesystem: { allowWrite: [allowed] } }
    await h.request(request)
    expect(h.prompts).toHaveLength(3)
  })

  test("refuses a glob-shaped workspace before shell execution and skips the edit shortcut", async () => {
    const h = harness()
    const workspace = join(h.workspace, "**")
    const sibling = join(h.workspace, "sibling")
    mkdirSync(workspace)
    mkdirSync(sibling)
    const section = () => ({ autoAllowEditInWritablePaths: true })
    const denials = { watch: () => {}, seen: () => [], release: () => {} }
    await setupSandbox(h.ctx as never, { workspace, section, denials })
    const marker = join(sibling, "fixture.txt")
    const result = await h.shell(`echo fixture > ${shellQuote(marker)}`, "Write a fixture marker.", { unsandboxed: false })
    expect(result.content).toContain("literal filesystem path")
    expect(existsSync(marker)).toBe(false)
    await h.request({ sessionID: "s", action: "edit", resources: [marker] })
    expect(h.prompts.map(({ request }) => request.action)).toEqual(["edit"])
  })

  test("protects the active global config and the loaded plugin even with an allow rule", async () => {
    const config = tempDir("global-config")
    const saved = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = config
    try {
      const h = await setup()
      const resources = [
        ...["opencode-guard.json", "opencode.json", "opencode.jsonc", "plugin/local.ts", "plugins/local.ts", "AGENTS.md"].map((file) => join(config, file)),
        join(resolvePackageRoot(new URL("../../src/config.ts", import.meta.url).href), "bin/sandboxed-shell"),
      ]
      for (const resource of resources) await expect(h.request({ sessionID: "s", action: "edit", resources: [resource] }, "allow")).rejects.toThrow("protected path")
      expect(h.prompts).toHaveLength(0)
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = saved
    }
  })

  test("protects config sources in the ancestors of a nested session even with host allow", async () => {
    const h = harness()
    const project = join(h.workspace, "project")
    const parent = join(project, "src")
    const alias = join(project, "alias")
    const workspace = join(alias, "nested")
    mkdirSync(join(parent, "nested"), { recursive: true })
    symlinkSync(parent, alias)
    const section = () => ({ autoAllowEditInWritablePaths: true, filesystem: { allowWrite: [h.workspace] } })
    const ctx = { ...h.ctx, location: { directory: workspace, project: { directory: project } } }
    await setupSandbox(ctx as never, { workspace, section })
    const request = { sessionID: "s", action: "edit" }
    const protectedFiles = [
      "../opencode.json", "../../opencode.jsonc", "../../../opencode.jsonc",
      "../.opencode/plugin/local.ts", "../../.opencode/plugins/local.ts",
      join(parent, "opencode.json"),
    ]
    for (const resource of protectedFiles) {
      await expect(h.request({ ...request, resources: [resource] }, "allow")).rejects.toThrow("protected path")
      await expect(h.request({ ...request, resources: [resource] }, "ask")).rejects.toThrow("protected path")
    }
    const ordinary = join(parent, "ordinary.txt")
    writeFileSync(ordinary, "fixture")
    await h.request({ ...request, resources: [ordinary] }, "allow")
    await h.request({ ...request, resources: [ordinary] }, "ask")
    expect(h.decided.slice(-2).map(({ effect }) => effect)).toEqual(["allow", "allow"])
    expect(h.prompts).toHaveLength(0)
  })

  test("does not grant edits through denies, mixed targets, invalid settings or other permission actions", async () => {
    const allowed = tempDir("edit-allowed")
    let section: unknown = { autoAllowEditInWritablePaths: true, filesystem: { allowWrite: [allowed], denyWrite: [join(allowed, "private")] } }
    const h = await setup({ section: () => section })
    const request = { sessionID: "s", action: "edit", resources: [join(allowed, "new.txt")] }
    await expect(h.request(request, "deny")).rejects.toThrow("Denied by a rule")
    for (const resources of [[join(allowed, "private/key")], [request.resources[0]!, "/outside/new.txt"]]) await h.request({ ...request, resources })
    for (const resources of [[".opencode/plugin.ts"], [".git/hooks/pre-commit"]]) await expect(h.request({ ...request, resources }, "allow")).rejects.toThrow("protected path")
    await h.request({ ...request, action: "other_tool" })
    expect(h.prompts).toHaveLength(3)
    for (const invalid of [undefined, { autoAllowEditInWritablePaths: "true", filesystem: { allowWrite: [allowed] } }, { autoAllowEditInWritablePaths: true, filesystem: { allowWrite: [1] } }]) {
      section = invalid
      await h.request(request)
    }
    expect(h.prompts).toHaveLength(6)
    await h.request(request, "allow")
    expect(h.prompts).toHaveLength(6)
  })
})

describe("writable edit paths", () => {
  test("checks new and existing files with directory boundaries, aliases and every patch target", () => {
    const root = tempDir("edit-paths")
    const allowed = join(root, "allowed")
    mkdirSync(allowed)
    writeFileSync(join(allowed, "existing.txt"), "test")
    symlinkSync(allowed, join(root, "alias"))
    const scope = { allowWrite: [allowed + "/"], denyWrite: [] }
    expect(writableEdits([join(allowed, "existing.txt"), join(allowed, "new/deep.txt")], root, scope)).toBe(true)
    expect(writableEdits(["alias/new.txt"], root, scope)).toBe(true)
    expect(writableEdits([join(root, "allowed-sibling/new.txt")], root, scope)).toBe(false)
    expect(writableEdits([join(allowed, "existing.txt"), join(root, "other.txt")], root, scope)).toBe(false)
    for (const resources of [[], [""], ["\0"], [allowed]]) expect(writableEdits(resources, root, scope)).toBe(false)
  })

  test("follows existing symlinks and parents without granting escaping, dangling, looping or hard links", () => {
    const root = tempDir("edit-links")
    const allowed = join(root, "allowed")
    const outside = join(root, "outside")
    mkdirSync(allowed)
    mkdirSync(join(outside, "child"), { recursive: true })
    writeFileSync(join(outside, "file.txt"), "outside")
    symlinkSync(outside, join(allowed, "escape"))
    symlinkSync(join(outside, "missing"), join(allowed, "dangling"))
    symlinkSync(join(allowed, "loop"), join(allowed, "loop"))
    symlinkSync(join(outside, "child"), join(allowed, "parent"))
    linkSync(join(outside, "file.txt"), join(allowed, "hardlink"))
    const scope = { allowWrite: [allowed], denyWrite: [] }
    for (const name of ["escape/file.txt", "escape/new/deep.txt", "dangling/new.txt", "loop/new.txt", "parent/../file.txt", "hardlink"]) {
      expect(writableEdits([`${allowed}/${name}`], root, scope)).toBe(false)
    }
  })

  test("uses sandbox glob semantics, recursive suffixes, deny precedence and literal metacharacters", () => {
    const root = tempDir("edit-globs")
    const scope = { allowWrite: [root + "/**/*.ts"], denyWrite: [root + "/**/private"] }
    expect(writableEdits([root + "/new/file.ts"], root, scope)).toBe(true)
    expect(writableEdits([root + "/new/file.js"], root, scope)).toBe(false)
    expect(writableEdits([root + "/new/private/file.ts"], root, scope)).toBe(false)
    expect(writableEdits([root + "/new/PRIVATE/file.ts"], root, scope)).toBe(false)
    expect(writableEdits([root + "/new/deep.ts"], root, { allowWrite: [root + "/*"], denyWrite: [] })).toBe(false)
    expect(writableEdits([root + "/new/deep.ts"], root, { allowWrite: [root + "/**"], denyWrite: [] })).toBe(true)
    expect(writableEdits([root + "/a[1].ts"], root, scope)).toBe(true)
    expect(writableEdits([root + "/new/deep.ts"], root, { ...scope, denyWrite: [root + "/**"] })).toBe(false)
  })

  test("preserves the sandbox runtime's built-in write protection", () => {
    const cwd = process.cwd()
    const scope = { allowWrite: [cwd], denyWrite: [] }
    expect(writableEdits([cwd + "/new/.bashrc"], cwd, scope)).toBe(false)
    expect(writableEdits([cwd + "/new/.git/hooks/script"], cwd, scope)).toBe(false)
    expect(writableEdits([cwd + "/new/.vscode/settings.json"], cwd, scope)).toBe(false)
  })
})
