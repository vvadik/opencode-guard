import { readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import type { BunPlugin } from "bun"

export const runtime = "@anthropic-ai/sandbox-runtime"
export const runtimeVersion = "0.0.78"
const manager = `${runtime}/dist/sandbox/sandbox-manager.js`
const originalImport = "import { getDefaultWritePaths, "

/** Patch only the manager's implicit write list. The runtime still builds the profile. */
export function sandboxRuntimePatch(bundle = false): BunPlugin {
  const manifest = Bun.resolveSync(`${runtime}/package.json`, import.meta.dir)
  if (JSON.parse(readFileSync(manifest, "utf8")).version !== runtimeVersion) {
    throw new Error(`The guard's sandbox-runtime patch requires version ${runtimeVersion}`)
  }
  const managerFile = Bun.resolveSync(manager, import.meta.dir)
  return {
    name: "guard-sandbox-runtime",
    setup(build) {
      if (bundle) {
        build.onResolve({ filter: /^@anthropic-ai\/sandbox-runtime\/dist\/sandbox\/sandbox-manager\.js$/ }, () => ({ path: managerFile }))
        // Keep the other runtime modules in their installed package, including
        // code that locates platform assets relative to import.meta.url.
        build.onResolve({ filter: /^\.\.?\// }, (args) => {
          if (args.importer !== managerFile) return
          const subpath = relative(dirname(manifest), resolve(dirname(managerFile), args.path))
          return { path: `${runtime}/${subpath}`, external: true }
        })
      }
      build.onLoad({ filter: /\/sandbox-manager\.js$/ }, ({ path }) => {
        if (path !== managerFile) return
        const source = readFileSync(path, "utf8")
        if (source.split(originalImport).length !== 2) throw new Error("Could not patch sandbox-runtime's write defaults")
        return {
          loader: "js",
          contents: source.replace(originalImport, `import { homedir as guardHome } from "node:os";
import { join as guardJoin } from "node:path";
import { getDefaultWritePaths as runtimeDefaultWritePaths, `) + `
function getDefaultWritePaths(readRules) {
    const paths = runtimeDefaultWritePaths(readRules);
    if (getPlatform() !== "macos") return paths;
    const home = guardHome();
    const npmLogs = guardJoin(home, ".npm", "_logs");
    const claudeDebug = guardJoin(home, ".claude", "debug");
    return paths.filter(path => path !== npmLogs && path !== claudeDebug);
}
`,
        }
      })
    },
  }
}
