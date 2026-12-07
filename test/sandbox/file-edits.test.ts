import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { setupAutoReview } from "../../src/autoreview/index.ts"
import { STAND_IN } from "../../src/autoreview/memory.ts"
import { bindFileEdits, recheckFileEditApprovals } from "../../src/sandbox/file-edits.ts"
import { setupSandbox } from "../../src/sandbox/index.ts"
import { harness } from "../harness.ts"

async function fixture(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options)
  const bound = bindFileEdits(h.ctx.location)
  await setupSandbox(h.ctx as never, {
    workspace: h.workspace, section: () => ({ autoAllowEditInWritablePaths: options.reply === undefined }), fileEdits: bound.lookup,
  })
  const stop = options.reply ? await setupAutoReview(h.ctx as never, {
    workspace: h.workspace, section: () => ({ enabled: true, model: "fixture/reviewer", policy: ["Test fixture."] }), unreadable: () => [],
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
