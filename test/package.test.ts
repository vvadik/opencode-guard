import { expect, test } from "bun:test"
import { accessSync, constants } from "node:fs"
import { join } from "node:path"
import pkg from "../package.json"

test("the tagged Git package can load without npm Git dependency preparation", () => {
  // OpenCode 2.3.2 uses pacote, which installs dev dependencies from a Git
  // checkout if the package has workspaces or any of these preparation hooks.
  expect(pkg).not.toHaveProperty("workspaces")
  for (const hook of ["preinstall", "install", "postinstall", "prepare", "prepack", "build"]) {
    expect(pkg.scripts).not.toHaveProperty(hook)
  }
  for (const entry of [pkg.exports["./server"], pkg.exports["./tui"], pkg.bin["opencode-guard"]]) {
    accessSync(join(import.meta.dir, "..", entry), constants.R_OK)
  }
  accessSync(join(import.meta.dir, "../bin/sandboxed-shell"), constants.X_OK)
})
