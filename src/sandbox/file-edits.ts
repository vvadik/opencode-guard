import { dirname, parse, relative, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { FileAccess } from "@opencode/core/file-access"
import type { Plugin } from "@opencode/plugin"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import { Tool } from "@opencode/schema/tool"
import { isAtOrUnder } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js"
import { Effect, Result } from "effect"
import { protectedEdits, snapshotEditTargets } from "./paths.ts"

export const EDIT_TARGET_DENIED = "opencode-guard: editing a protected path or ambiguous target is denied"

type FileEdit = {
  paths: readonly string[]
  resources: readonly string[]
  captureTargets(): boolean
  targetsUnchanged(): boolean
  previewPaths(): readonly string[] | undefined
}
export type FileEditLookup = (event: PermissionEvaluation) => FileEdit | undefined

export function verifiedEditPreviewPaths(lookup: FileEditLookup | undefined, event: PermissionEvaluation) {
  const edit = lookup?.(event)
  if (edit?.resources.length === event.resources.length && edit.resources.every((resource, i) => resource === event.resources[i])) {
    return edit.previewPaths()
  }
}

/** Decode targets using the same patch parser OpenCode resolves from its own dependencies. */
async function inputPaths(tool: string, input: unknown): Promise<readonly string[]> {
  const fields = input as { path?: unknown; patchText?: unknown } | null
  if (tool !== "patch") return typeof fields?.path === "string" ? [fields.path] : []
  if (typeof fields?.patchText !== "string") return []
  if (!fields.patchText) throw new Tool.Error({ message: "patchText is required" })
  const core = dirname(Bun.resolveSync("@opencode/core/file-access", import.meta.dir))
  const { parse: parsePatch }: { parse: (text: string) => Result.Result<readonly { path: string; movePath?: string }[], { message: string }> } =
    await import(Bun.resolveSync("@opencode/util/patch", core))
  const parsed = parsePatch(fields.patchText)
  if (Result.isFailure(parsed)) throw new Tool.Error({ message: `patch verification failed: ${parsed.failure.message}` })
  if (parsed.success.length === 0) throw new Tool.Error({ message: "patch rejected: empty patch" })
  return parsed.success.flatMap(({ path, movePath }) => movePath ? [path, movePath] : [path])
}

export function bindFileEdits(location: { directory: string; project: { directory: string } }) {
  const workspace = resolve(location.directory)
  const project = resolve(location.project.directory)
  const active = new Map<string, FileEdit>()
  const key = (sessionID: string, messageID: string, id: string) => JSON.stringify([sessionID, messageID, id])
  const resource = (path: string) => {
    const internal = isAtOrUnder(path, workspace) || (project !== parse(project).root && isAtOrUnder(path, project))
    return (internal ? relative(workspace, path) || "." : path).replaceAll("\\", "/")
  }
  const lookup: FileEditLookup = (event) => {
    const source = event.source
    if (source?.type === "tool") return active.get(key(event.sessionID, source.messageID, source.id))
  }
  const transform = (editor: ToolEditor) => {
    for (const name of ["edit", "write", "patch"]) editor.update(name, (tool) => {
      const execute = tool.execute
      // The host calls execute with the decoded input after all execute.before hooks.
      tool.execute = (input, context) => Effect.gen(function* () {
        const requested = yield* Effect.tryPromise({
          try: () => inputPaths(name, input),
          catch: (error) => error instanceof Tool.Error ? error : new Tool.Error({ message: EDIT_TARGET_DENIED }),
        })
        const paths = [...new Set(requested.map((path) => FileAccess.resolvePath(workspace, path)))]
        const resources = [...new Set(paths.map(resource))]
        if (paths.length === 0 || paths.length !== resources.length || protectedEdits(paths, workspace)) {
          return yield* new Tool.Error({ message: EDIT_TARGET_DENIED })
        }
        const call = key(context.sessionID, context.messageID, context.id)
        const beforePreview = snapshotEditTargets(paths)
        let initial: ReturnType<typeof snapshotEditTargets>
        const targetsUnchanged = () => initial !== undefined && isDeepStrictEqual(initial, snapshotEditTargets(paths))
        const edit: FileEdit = {
          paths, resources,
          captureTargets: () => (initial ??= snapshotEditTargets(paths)) !== undefined,
          targetsUnchanged,
          previewPaths: () => {
            // OpenCode has already built the preview by the time it asks.
            if (!initial || !isDeepStrictEqual(beforePreview, initial) || !targetsUnchanged()) return
            return [...paths, ...initial.map(({ path }) => path)]
          },
        }
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => { active.set(call, edit) }),
          () => execute(input, context),
          () => Effect.sync(() => { if (active.get(call) === edit) active.delete(call) }),
        )
      })
    })
  }
  return { lookup, transform }
}

/** Register after auto review, which awaits both generation and its replacement card inside evaluate. */
export async function recheckFileEditApprovals(ctx: Plugin.Context, lookup: FileEditLookup) {
  await ctx.permission.hook("evaluate", (event) => {
    if (event.action !== "edit" || event.effect !== "allow") return
    const edit = lookup(event)
    if (edit && (!edit.targetsUnchanged() || protectedEdits(edit.paths, ctx.location.directory))) {
      event.effect = "deny"
      event.message = "opencode-guard: file edit targets changed while permission was being evaluated"
    }
  })
}
