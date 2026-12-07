import { Plugin } from "@opencode/plugin"
import { Plugin as EffectPlugin } from "@opencode/plugin/effect"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { setupAutoReview } from "./autoreview/index.ts"
import type { AutoReviewOptions } from "./autoreview/index.ts"
import { readConfigFile } from "./config.ts"
import { modelRef } from "./model.ts"
import { setupSandbox } from "./sandbox/index.ts"
import { bindFileEdits, type FileEditLookup, recheckFileEditApprovals, verifiedEditPreviewPaths } from "./sandbox/file-edits.ts"

/**
 * Two modules that know nothing of each other, each with its own section of
 * the plugin's config. The sandbox runs shell commands confined and asks
 * before one leaves it (src/sandbox). Auto review takes over every request that
 * would prompt, its own included: a model allows, denies or asks the user on
 * a prompt whose "always allow" remembers
 * the decision for this session's later reviews
 * (src/autoreview). Here they are wired together: the sandbox's hooks first, so
 * its request carries the agent's explanation by the time auto review sees it,
 * and the reviewer kept away from what the sandbox keeps unreadable.
 */
export async function setup(ctx: Plugin.Context, requests: Pick<AutoReviewOptions, "generate" | "context" | "sessionInfo"> = {}, fileEdits?: FileEditLookup) {
  // Only the session's own directory: the project directory is the enclosing
  // git root, which can be far wider (a home directory kept in git).
  const workspace = ctx.location.directory
  const sandbox = await setupSandbox(ctx, { workspace, section: () => readConfigFile().sandbox, fileEdits })
  const stop = await setupAutoReview(ctx, { workspace, section: () => readConfigFile().autoReview,
    unreadable: sandbox.unreadable, writeScope: sandbox.writeScope, shellReview: sandbox.shellReview,
    editPreviewPaths: (event) => verifiedEditPreviewPaths(fileEdits, event), ...requests,
  })
  if (fileEdits) await recheckFileEditApprovals(ctx, fileEdits)
  return stop
}

// The Promise API ignores request options in OpenCode 2.1–2.2. Run generation
// on the host's Effect so aborting a review interrupts its actual model request.
export default EffectPlugin.define({
  id: "opencode-guard",
  effect: (host) => Effect.gen(function* () {
    const run = Effect.runPromiseWith(yield* Effect.context())
    const edits = bindFileEdits(host.location)
    yield* host.tool.transform(edits.transform)
    yield* fromPromise(Plugin.define({ id: "opencode-guard", setup: (ctx) => setup(ctx, {
      generate: (input, signal) => run(host.generate.text({ prompt: input.prompt, model: modelRef(input.model) }), { signal }),
      context: (sessionID, signal) => run(host.session.context({ sessionID: Session.ID.make(sessionID) }), { signal }),
      sessionInfo: (sessionID, signal) => run(host.session.get({ sessionID: Session.ID.make(sessionID) }), { signal }),
    }, edits.lookup) })).effect(host)
  }),
})
