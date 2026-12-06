import { chmod, copyFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { sandboxRuntimePatch } from "./sandbox-runtime.ts"

const root = join(import.meta.dir, "..")
const dist = join(root, "dist")
for (const [entry, target] of [["index", "bun"], ["cli", "node"]] as const) {
  const result = await Bun.build({
    entrypoints: [join(root, "src", `${entry}.ts`)],
    outdir: dist,
    target,
    format: "esm",
    packages: "external",
    plugins: entry === "index" ? [sandboxRuntimePatch(true)] : [],
  })
  if (!result.success) throw new AggregateError(result.logs, `Could not build ${entry}`)
}
await copyFile(join(root, "src", "tui.tsx"), join(dist, "tui.tsx"))
for (const path of [join(dist, "cli.js"), join(root, "bin", "sandboxed-shell")]) {
  if (!(await stat(path)).isFile()) throw new Error(`Expected a file at ${path}`)
  await chmod(path, 0o755)
}
