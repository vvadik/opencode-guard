import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { STAND_IN } from "../../src/autoreview/memory.ts"
import { bindFileEdits } from "../../src/sandbox/file-edits.ts"
import { setupSandbox } from "../../src/sandbox/index.ts"
import { harness } from "../harness.ts"

async function fixture() {
  const h = harness()
  const bound = bindFileEdits(h.ctx.location)
  await setupSandbox(h.ctx as never, {
    workspace: h.workspace, section: () => ({ autoAllowEditInWritablePaths: true }), fileEdits: bound.lookup,
  })
  let next = 0
  function edit(name: string, input: unknown, resources: string[], effect = "allow", metadata?: Record<string, unknown>) {
    const context = { sessionID: "s", messageID: "m", id: `edit-${++next}` }
    const request = { sessionID: context.sessionID, action: "edit", resources, metadata, source: { type: "tool", messageID: context.messageID, id: context.id } }
    const tool: Pick<Tool.Info, "execute"> = {
      execute: () => Effect.tryPromise({
        try: () => h.request(request, effect), catch: (error) => new Tool.Error({ message: (error as Error).message }),
      }).pipe(Effect.as({ content: [] })),
    }
    const editor = { update(id: string, update: (tool: Pick<Tool.Info, "execute">) => void) { if (id === name) update(tool) } }
    bound.transform(editor as ToolEditor)
    return Effect.runPromise(tool.execute(input, context as Tool.Context))
  }
  return { ...h, edit }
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
})
