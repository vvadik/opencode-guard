import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { setupAutoReview } from "../../src/autoreview/index.ts"
import { memoryPrefix, STAND_IN } from "../../src/autoreview/memory.ts"
import { bindFileEdits, recheckFileEditApprovals, verifiedEditPreviewPaths } from "../../src/sandbox/file-edits.ts"
import { setupSandbox } from "../../src/sandbox/index.ts"
import { harness } from "../harness.ts"

async function fixture(options: Parameters<typeof harness>[0] & { sandbox?: () => unknown; escalationMode?: "ask" | "deny" } = {}) {
  const h = harness(options)
  const bound = bindFileEdits(h.ctx.location)
  const sandbox = await setupSandbox(h.ctx as never, {
    workspace: h.workspace, section: options.sandbox ?? (() => ({ autoAllowEditInWritablePaths: options.reply === undefined })), fileEdits: bound.lookup,
  })
  const stop = options.reply ? await setupAutoReview(h.ctx as never, {
    workspace: h.workspace, section: () => ({ enabled: true, model: "fixture/reviewer", policy: ["Test fixture."], ...(options.escalationMode && { escalationMode: options.escalationMode }) }),
    unreadable: sandbox.unreadable, editPreviewPaths: (event) => verifiedEditPreviewPaths(bound.lookup, event),
  }) : undefined
  await recheckFileEditApprovals(h.ctx as never, bound.lookup)
  let next = 0
  function edit(name: string, input: unknown, resources: string[], effect = "allow", metadata?: Record<string, unknown>, commit?: () => void) {
    const context = { sessionID: "s", messageID: "m", id: `edit-${++next}` }
    const request = { sessionID: context.sessionID, action: "edit", resources, metadata, source: { type: "tool", messageID: context.messageID, id: context.id } }
    const tool: Pick<Tool.Info, "execute"> = {
      execute: () => Effect.tryPromise({
        try: async () => { await h.request(request, effect); commit?.() },
        catch: (error) => new Tool.Error({ message: (error as Error).message }),
      }).pipe(Effect.as({ content: [] })),
    }
    const editor = { update(id: string, update: (tool: Pick<Tool.Info, "execute">) => void) { if (id === name) update(tool) } }
    bound.transform(editor as ToolEditor)
    return Effect.runPromise(tool.execute(input, context as Tool.Context))
  }
  return { ...h, edit, stop }
}

describe("native file edit targets", () => {
  test("checks the literal backslash and tilde paths behind the permission resource", async () => {
    const h = await fixture()
    const protectedDir = join(h.workspace, ".opencode")
    const protectedFile = join(protectedDir, "fixture.txt")
    mkdirSync(protectedDir)
    mkdirSync(join(h.workspace, "~"))
    writeFileSync(protectedFile, "fixture")
    symlinkSync(protectedFile, join(h.workspace, "notes\\fixture.txt"))
    symlinkSync(protectedFile, join(h.workspace, "~", "fixture.txt"))
    await expect(h.edit("edit", { path: "notes\\fixture.txt", oldString: "fixture", newString: "revised" }, ["notes/fixture.txt"])).rejects.toThrow("protected path")
    await expect(h.edit("write", { path: "./~/fixture.txt", content: "revised" }, ["~/fixture.txt"])).rejects.toThrow("protected path")
    expect(h.decided).toEqual([])
    expect(readFileSync(protectedFile, "utf8")).toBe("fixture")

    writeFileSync(join(h.workspace, "plain.txt"), "fixture")
    await h.edit("write", { path: "./~/ordinary.txt", content: "fixture" }, ["~/ordinary.txt"], "ask")
    await h.edit("edit", { path: "plain.txt", oldString: "fixture", newString: "revised" }, ["plain.txt"], "ask")
    await h.edit("write", { path: "notes\\ordinary.txt", content: "fixture" }, ["notes/ordinary.txt"], "ask")
    expect(h.decided.map(({ effect }) => effect)).toEqual(["allow", "allow", "allow"])
    expect(h.prompts).toEqual([])
  })

  test("denies native edits to both spellings of linked OpenCode configs and new files below linked directories under host allow", async () => {
    const h = await fixture()
    const configDir = join(h.workspace, "config")
    const parent = join(h.workspace, "fixtures")
    const projectConfig = join(parent, "project.jsonc")
    const projectDir = join(parent, "project-settings")
    const nestedConfig = join(parent, "nested.json")
    const globalConfig = join(parent, "global.jsonc")
    const globalPlugins = join(parent, "global-plugins")
    mkdirSync(configDir)
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(globalPlugins)
    for (const path of [projectConfig, nestedConfig, globalConfig]) writeFileSync(path, "{}\n")
    const projectLink = join(h.workspace, ".opencode")
    const projectFile = join(h.workspace, "opencode.jsonc")
    const globalFile = join(configDir, "opencode.jsonc")
    const globalDir = join(configDir, "plugins")
    symlinkSync(projectDir, projectLink)
    symlinkSync(projectConfig, projectFile)
    symlinkSync(nestedConfig, join(projectDir, "opencode.json"))
    symlinkSync(globalConfig, globalFile)
    symlinkSync(globalPlugins, globalDir)
    const saved = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = configDir
    try {
      for (const path of [projectConfig, projectFile, nestedConfig, join(projectLink, "opencode.json"), globalConfig, globalFile]) {
        await expect(h.edit("edit", { path, oldString: "{}", newString: '{"fixture":true}' }, [relative(h.workspace, path)], "allow")).rejects.toThrow("protected path")
        expect(readFileSync(path, "utf8")).toBe("{}\n")
      }
      for (const path of [projectDir, projectLink, globalPlugins, globalDir].map((dir) => join(dir, "new.txt"))) {
        const patchText = ["*** Begin Patch", `*** Add File: ${path}`, "+fixture", "*** End Patch"].join("\n")
        await expect(h.edit("write", { path, content: "fixture" }, [relative(h.workspace, path)], "allow")).rejects.toThrow("protected path")
        await expect(h.edit("patch", { patchText }, [relative(h.workspace, path)], "allow")).rejects.toThrow("protected path")
        expect(existsSync(path)).toBe(false)
      }
      const ordinary = join(parent, "ordinary.txt")
      await h.edit("write", { path: ordinary, content: "fixture" }, [relative(h.workspace, ordinary)], "allow", undefined, () => writeFileSync(ordinary, "fixture"))
      expect(readFileSync(ordinary, "utf8")).toBe("fixture")
      expect(h.decided.map(({ effect }) => effect)).toEqual(["allow"])
      expect(h.prompts).toEqual([])
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = saved
    }
  })

  test("verifies the whole patch batch and both move paths under native allow", async () => {
    const h = await fixture()
    const patch = (destination: string) => ({ patchText: [
      "*** Begin Patch", "*** Add File: extra.txt", "+fixture",
      "*** Update File: before.txt", `*** Move to: ${destination}`, "@@", "-before", "+after", "*** End Patch",
    ].join("\n") })
    writeFileSync(join(h.workspace, "before.txt"), "before\n")
    await h.edit("patch", patch("after.txt"), ["extra.txt", "before.txt", "after.txt"], "ask")
    expect(h.decided.at(-1)?.effect).toBe("allow")
    await expect(h.edit("patch", patch("after.txt"), ["extra.txt", "before.txt"])).rejects.toThrow("ambiguous target")
    await expect(h.edit("patch", patch(".opencode/fixture.txt"), ["extra.txt", "before.txt", ".opencode/fixture.txt"])).rejects.toThrow("protected path")
    await expect(h.edit("patch", patch("after.txt"), ["extra.txt", "before.txt", "different.txt"])).rejects.toThrow("ambiguous target")

    const collision = { patchText: ["*** Begin Patch", "*** Add File: a/b", "+fixture", "*** Add File: a\\b", "+fixture", "*** End Patch"].join("\n") }
    await expect(h.edit("patch", collision, ["a/b"])).rejects.toThrow("ambiguous target")
    expect(h.prompts).toEqual([])
  })

  test("reports native diagnostics when patch text is missing, malformed, or has no hunks", async () => {
    const h = await fixture()
    await expect(h.edit("patch", { patchText: "" }, [])).rejects.toThrow("patchText is required")
    await expect(h.edit("patch", { patchText: "fixture" }, [])).rejects.toThrow("patch verification failed: The first line of the patch must be '*** Begin Patch'")
    await expect(h.edit("patch", { patchText: "*** Begin Patch\n*** End Patch" }, [])).rejects.toThrow("patch rejected: empty patch")
    expect(h.decided).toEqual([])
  })

  test("keeps an unbound request and an appended permission card on the native ask path", async () => {
    const h = await fixture()
    await h.request({ sessionID: "s", action: "edit", resources: ["ordinary.txt"] })
    await h.edit("write", { path: "ordinary.txt", content: "fixture" }, ["ordinary.txt", "Review reason"], "allow", { [STAND_IN]: "fixture" })
    expect(h.prompts.map(({ request }) => request.resources)).toEqual([["ordinary.txt"], ["ordinary.txt", "Review reason"]])
    await expect(h.edit("write", { path: "ordinary.txt", content: "fixture" }, ["ordinary.txt"], "deny")).rejects.toThrow("Denied by a rule.")
  })

  test("rejects an ordinary file replaced while the model reviews the edit", async () => {
    const reviewing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const h = await fixture({ reply: async () => {
      reviewing.resolve()
      await resume.promise
      return "<decision>allow</decision>"
    } })
    const file = join(h.workspace, "fixture.txt")
    writeFileSync(file, "before")
    try {
      const result = h.edit("edit", { path: "fixture.txt", oldString: "before", newString: "edited" }, ["fixture.txt"], "ask", undefined,
        () => writeFileSync(file, "edited"))
      const outcome = result.catch((error: unknown) => error)
      await reviewing.promise
      renameSync(file, join(h.workspace, "original.txt"))
      writeFileSync(file, "replacement")
      resume.resolve()
      expect(await outcome).toMatchObject({ message: expect.stringContaining("file edit targets changed while permission was being evaluated") })
      expect(readFileSync(file, "utf8")).toBe("replacement")
    } finally { resume.resolve(); h.stop?.() }
  })

  test("checks every patch target after the guard's permission card", async () => {
    const card = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<"once">()
    const h = await fixture({
      reply: async () => "<decision>ask</decision><reason>Confirm the fixture move.</reason>",
      answer: async () => { card.resolve(); return resume.promise },
    })
    const from = join(h.workspace, "before.txt")
    const to = join(h.workspace, "after.txt")
    const extra = join(h.workspace, "extra.txt")
    writeFileSync(from, "before\n")
    const patchText = ["*** Begin Patch", "*** Add File: extra.txt", "+fixture", "*** Update File: before.txt",
      "*** Move to: after.txt", "@@", "-before", "+after", "*** End Patch"].join("\n")
    const commit = () => { writeFileSync(extra, "fixture"); renameSync(from, to) }
    try {
      const result = h.edit("patch", { patchText }, ["extra.txt", "before.txt", "after.txt"], "ask", undefined, commit)
      const outcome = result.catch((error: unknown) => error)
      await card.promise
      writeFileSync(to, "new destination")
      resume.resolve("once")
      expect(await outcome).toMatchObject({ message: expect.stringContaining("file edit targets changed while permission was being evaluated") })
      expect(existsSync(extra)).toBe(false)
      expect(readFileSync(from, "utf8")).toBe("before\n")
      expect(readFileSync(to, "utf8")).toBe("new destination")
    } finally { resume.resolve("once"); h.stop?.() }
  })

  test.each(["allow", "ask"] as const)("allows a stable creation, edit, and move after review returns %s", async (decision) => {
    const h = await fixture({ reply: async () => decision === "allow" ? "<decision>allow</decision>" : "<decision>ask</decision><reason>Confirm the fixture operation.</reason>" })
    const file = join(h.workspace, "created.txt")
    const moved = join(h.workspace, "moved.txt")
    try {
      await h.edit("write", { path: "created.txt", content: "fixture" }, ["created.txt"], "ask", undefined, () => writeFileSync(file, "fixture"))
      await h.edit("edit", { path: "created.txt", oldString: "fixture", newString: "changed" }, ["created.txt"], "ask", undefined, () => writeFileSync(file, "changed"))
      const patchText = ["*** Begin Patch", "*** Update File: created.txt", "*** Move to: moved.txt", "@@", "-changed", "+changed", "*** End Patch"].join("\n")
      await h.edit("patch", { patchText }, ["created.txt", "moved.txt"], "ask", undefined, () => renameSync(file, moved))
      expect(existsSync(file)).toBe(false)
      expect(readFileSync(moved, "utf8")).toBe("changed")
      expect(h.reviews).toHaveLength(3)
    } finally { h.stop?.() }
  })
})

describe("file edit previews and review receipts", () => {
  const before = "fixture previous text"
  const after = "fixture replacement text"
  const diff = `-${before}\n+${after}`
  const file = (file: string, patch = diff) => ({ file, patch, status: "modified" })
  const preview = { files: [file("closed.txt")], diff, filepath: "closed.txt" }
  const closed = "file edit preview withheld"

  test("reviews a worktree_remove permission with only its resources", async () => {
    const h = await fixture({ answer: "always", reply: async () => "<decision>ask</decision><reason>Confirm worktree removal.</reason>" })
    const resources = ["fixture-worktree"]
    mkdirSync(join(h.workspace, resources[0]!))
    const source = { type: "tool", messageID: "m", id: "remove" }
    const details = JSON.stringify({ edit: { resources } })
    h.ctx.session.context = async () => [{ type: "assistant", id: "m", content: [{
      type: "tool", name: "worktree_remove", id: source.id, state: { status: "running", input: { directory: resources[0], force: false } },
    }] }] as never
    try {
      await h.request({ sessionID: "s", action: "edit", resources, save: ["*"], source })
      expect(h.reviews).toHaveLength(1)
      const prompt = h.reviews[0]!.prompt
      expect(prompt).toContain(`\n${details}\n\n# Looking at files`)
      expect(prompt).not.toContain('"force":')
      expect(h.prompts[0]).toMatchObject({ request: { resources }, alwaysAllow: true, message: "Auto review: Confirm worktree removal." })
      expect([...h.storage.values()]).toMatchObject([{ action: "edit", resources, details }])
    } finally { h.stop?.() }
  })

  test.each(["denyRead", "credential deny", "credential mask"] as const)("keeps %s edit previews, input and original messages out of new receipts and later model requests", async (rule) => {
    let sandbox: unknown
    const h = await fixture({ sandbox: () => sandbox, answer: "always", reply: async () => "<decision>allow</decision>" })
    const target = join(h.workspace, rule === "credential mask" ? "token[1].txt" : "closed.txt")
    sandbox = rule === "denyRead" ? { filesystem: { denyRead: [join(h.workspace, "closed.*")] } } : {
      credentials: { files: [{ path: target, mode: rule === "credential deny" ? "deny" : "mask" }] },
      ...(rule === "credential mask" && { network: { tlsTerminate: {} } }),
    }
    writeFileSync(target, before)
    if (rule === "credential mask") symlinkSync(target, join(h.workspace, "closed.txt"))
    const name = rule === "denyRead" ? "edit" : "write"
    const input = name === "edit" ? { path: "closed.txt", oldString: before, newString: after } : { path: "closed.txt", content: after }
    h.handlers["permission.evaluate"]!.unshift((event) => { if (event.metadata === preview) event.message = diff })
    try {
      await h.edit(name, input, ["closed.txt"], "ask", preview)
      expect(h.reviews).toEqual([])
      expect(h.prompts).toHaveLength(1)
      expect(h.prompts[0]).toMatchObject({ request: { resources: ["closed.txt"] }, alwaysAllow: true, message: expect.stringContaining(closed) })
      expect(Object.keys(h.prompts[0]!.request.metadata!)).toEqual([STAND_IN])
      expect([...h.storage.values()]).toMatchObject([{ action: "edit", resources: ["closed.txt"], details: '{"edit":{"resources":["closed.txt"]}}', message: expect.stringContaining(closed) }])

      h.ctx.session.context = async () => [{ type: "assistant", id: "m", content: [{
        type: "tool", name, id: "edit-1", state: { status: "completed", input, metadata: preview },
      }] }] as never
      await h.request({ sessionID: "s", action: "shell", resources: ["pwd"] })
      expect(h.reviews).toHaveLength(1)
      expect(h.reviews[0]!.prompt).toContain('"decision":"always","action":"edit","resources":["closed.txt"]')
      for (const text of [h.reviews[0]!.prompt, JSON.stringify([...h.storage.values()]), JSON.stringify(h.prompts)]) {
        expect(text).not.toContain(before)
        expect(text).not.toContain(after)
      }
    } finally { h.stop?.() }
  })

  test.each(["ask", "deny"] as const)("uses local %s for a patch with a readable hunk and a move touching a denied path", async (escalationMode) => {
    let sandbox: unknown
    const h = await fixture({ sandbox: () => sandbox, escalationMode, answer: "always", reply: async () => "<decision>allow</decision>" })
    const files = [file("plain.txt", "+fixture public hunk"), file("after.txt")]
    const metadata = { files, diff, details: { before, after } }
    writeFileSync(join(h.workspace, "before.txt"), before)
    writeFileSync(join(h.workspace, "plain.txt"), "fixture public hunk")
    const resources = ["plain.txt", "before.txt", "after.txt"]
    const patchText = ["*** Begin Patch", "*** Update File: plain.txt", "@@", "-fixture public hunk", "+fixture updated public hunk", "*** Update File: before.txt",
      "*** Move to: after.txt", "@@", `-${before}`, `+${after}`, "*** End Patch"].join("\n")
    try {
      for (const end of ["before.txt", "after.txt"]) {
        sandbox = { filesystem: { denyRead: [join(h.workspace, end)] } }
        const result = h.edit("patch", { patchText }, resources, "ask", metadata)
        if (escalationMode === "deny") await expect(result).rejects.toThrow(closed)
        else await result
      }
      expect(h.reviews).toEqual([])
      const count = escalationMode === "ask" ? 2 : 0
      expect(h.prompts).toHaveLength(count)
      expect(h.storage.size).toBe(count)
      for (const receipt of h.storage.values()) {
        expect(receipt.resources).toEqual(resources)
        expect(receipt.details).toBe(JSON.stringify({ edit: { resources } }))
      }
      for (const text of [before, after, "fixture public hunk"]) {
        expect(JSON.stringify([...h.storage.values()])).not.toContain(text)
        expect(JSON.stringify(h.prompts)).not.toContain(text)
      }
      await expect(h.edit("patch", { patchText }, resources, "deny", metadata)).rejects.toThrow("Denied by a rule.")
      expect(h.prompts).toHaveLength(count)
    } finally { h.stop?.() }
  })

  test("reviews and remembers readable edit and patch diffs, including a new move destination", async () => {
    const h = await fixture({ answer: "always", reply: async () => "<decision>ask</decision><reason>Confirm this fixture.</reason>" })
    writeFileSync(join(h.workspace, "plain.txt"), before)
    const patchText = ["*** Begin Patch", "*** Add File: new.txt", "+fixture new file", "*** Update File: plain.txt",
      "*** Move to: moved.txt", "@@", `-${before}`, `+${after}`, "*** End Patch"].join("\n")
    try {
      await h.edit("edit", { path: "plain.txt", oldString: before, newString: after }, ["plain.txt"], "ask", { files: [file("plain.txt")] })
      await h.edit("patch", { patchText }, ["new.txt", "plain.txt", "moved.txt"], "ask", { files: [file("new.txt", "+fixture new file"), file("moved.txt")] })
      expect(h.reviews).toHaveLength(2)
      for (const { prompt } of h.reviews) expect(prompt).toContain(JSON.stringify(diff).slice(1, -1))
      expect(h.reviews[1]!.prompt).toContain("+fixture new file")
      expect([...h.storage.values()].map(({ details }) => JSON.parse(details).edit.patch)).toEqual([diff, `+fixture new file\n${diff}`])
    } finally { h.stop?.() }
  })

  test("omits an old edit receipt's preview and card details from an unrelated review", async () => {
    const storage = new Map()
    let sandbox: unknown
    const h = await fixture({ storage, sandbox: () => sandbox, reply: async () => "<decision>allow</decision>" })
    sandbox = { filesystem: { denyRead: [join(h.workspace, "closed.txt")] } }
    const requestID = "per_old"
    const key = `${memoryPrefix("s")}${requestID}`
    const receipt = { requestID, action: "edit", resources: ["closed.txt"], details: JSON.stringify({ edit: { files: ["closed.txt"], patch: diff } }), message: "fixture old card text" }
    storage.set(key, receipt)
    writeFileSync(join(h.workspace, "closed.txt"), before)
    try {
      await h.request({ sessionID: "s", action: "shell", resources: ["pwd"] })
      expect(h.reviews).toHaveLength(1)
      const prompt = h.reviews[0]!.prompt
      for (const text of [before, after, receipt.message]) expect(prompt).not.toContain(text)
      expect(prompt).toContain('"decision":"always","action":"edit","resources":["closed.txt"]')
      expect(prompt).toContain('"approved_request":{"requestID":"per_old","action":"edit","resources":["closed.txt"],"details_withheld":true}')
      expect([...storage]).toEqual([[key, receipt]])
    } finally { h.stop?.() }
  })

  test("keeps a new Always receipt's text out of later reviews after read access changes", async () => {
    let sandbox: unknown = {}
    const cardText = "fixture new card text"
    const replies = [`<decision>ask</decision><reason>${cardText}</reason>`, "<decision>allow</decision>", "<decision>allow</decision>"]
    const h = await fixture({ sandbox: () => sandbox, answer: "always", reply: async () => replies.shift()! })
    const target = join(h.workspace, "closed.txt")
    writeFileSync(target, before)
    writeFileSync(join(h.workspace, "ordinary.txt"), "fixture ordinary original")
    try {
      await h.edit("edit", { path: "closed.txt", oldString: before, newString: after }, ["closed.txt"], "ask", preview)
      expect(h.reviews[0]!.prompt).toContain(JSON.stringify(diff).slice(1, -1))
      const saved = structuredClone([...h.storage])
      expect(saved.map(([, receipt]) => receipt)).toMatchObject([{ details: expect.stringContaining(before), message: expect.stringContaining(cardText) }])
      sandbox = { credentials: { files: [{ path: target, mode: "deny" }] } }
      await h.request({ sessionID: "s", action: "shell", resources: ["pwd"] })
      const ordinaryDiff = "-fixture ordinary original\n+fixture ordinary updated"
      await h.edit("edit", { path: "ordinary.txt", oldString: "fixture ordinary original", newString: "fixture ordinary updated" },
        ["ordinary.txt"], "ask", { files: [file("ordinary.txt", ordinaryDiff)] })
      expect(h.reviews).toHaveLength(3)
      expect(h.reviews[2]!.prompt).toContain(JSON.stringify(ordinaryDiff).slice(1, -1))
      for (const { prompt } of h.reviews.slice(1)) {
        for (const text of [before, after, cardText]) expect(prompt).not.toContain(text)
        expect(prompt).toContain('"decision":"always","action":"edit","resources":["closed.txt"]')
        expect(prompt).toContain('"details_withheld":true')
      }
      expect([...h.storage]).toEqual(saved)
    } finally { h.stop?.() }
  })

  test("does not disclose fallback details when the read policy or file edit binding is unavailable", async () => {
    let sandbox: unknown
    const h = await fixture({ sandbox: () => sandbox, answer: "always", reply: async () => "<decision>allow</decision>" })
    const metadata = { details: { before }, input: { content: after } }
    try {
      await h.edit("write", { path: "closed.txt", content: after }, ["closed.txt"], "ask", metadata)
      sandbox = {}
      await h.request({ sessionID: "s", action: "edit", resources: ["closed.txt"], metadata })
      expect(h.reviews).toEqual([])
      expect(h.prompts.map(({ message }) => message)).toEqual([expect.stringContaining(closed), expect.stringContaining(closed)])
      for (const text of [before, after]) {
        expect(JSON.stringify([...h.storage.values()])).not.toContain(text)
        expect(JSON.stringify(h.prompts)).not.toContain(text)
      }
    } finally { h.stop?.() }
  })
})
