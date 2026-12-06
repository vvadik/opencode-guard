import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export function resolvePackageRoot(metaUrl: string): string {
  const directory = dirname(fileURLToPath(metaUrl))
  for (const root of [dirname(directory), dirname(dirname(directory))]) {
    try {
      if (JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name === "opencode-guard") return root
    } catch { /* Check the other supported layout. */ }
  }
  throw new Error("Could not locate the opencode-guard package")
}
