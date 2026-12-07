import { describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { look, parseLookups, READ_BYTES, READ_LINES } from "../../src/autoreview/look.ts"
import { tempDir } from "../tmp.ts"

describe("parseLookups", () => {
  test("reads the read and list lines, with numbers only where they are numbers", () => {
    expect(parseLookups('<read path="a.sh"/>\n<list path="~/x" />\n<READ path="b" offset="10" limit="x">\n<read/>\nnoise')).toEqual([
      { kind: "read", path: "a.sh" },
      { kind: "list", path: "~/x" },
      { kind: "read", path: "b", offset: 10 },
    ])
    expect(parseLookups("<decision>allow</decision>")).toEqual([])
  })

  test("takes an empty result line, as a model writes after seeing a round of results, as a request; one with content is not", () => {
    // As review models answered in the second and third rounds.
    expect(parseLookups('<result read="scripts/w.py" offset="340" limit="200"/>\n</result>')).toEqual([{ kind: "read", path: "scripts/w.py", offset: 340, limit: 200 }])
    expect(parseLookups('<result read="/a/check.ts"/>\n\n<result list="/a/scripts"/>')).toEqual([
      { kind: "read", path: "/a/check.ts" },
      { kind: "list", path: "/a/scripts" },
    ])
    expect(parseLookups('<result read="a">\n</result>\n<read path="b"/>')).toEqual([
      { kind: "read", path: "a" },
      { kind: "read", path: "b" },
    ])
    expect(parseLookups('<result read="a">\n1: x\n</result>')).toEqual([])
  })
})

describe("look", () => {
  function setup() {
    const home = tempDir("look-home")
    const cwd = join(home, "ws")
    mkdirSync(join(cwd, "sub"), { recursive: true })
    mkdirSync(join(home, ".secret"), { recursive: true })
    writeFileSync(join(cwd, "tool.sh"), "a\nb\nc\n")
    writeFileSync(join(home, ".secret", "key"), "k")
    writeFileSync(join(cwd, "token.pem"), "p")
    writeFileSync(join(cwd, "bin"), Buffer.from([1, 0, 2]))
    symlinkSync(join(home, ".secret", "key"), join(cwd, "link"))
    return { home, cwd, options: { cwd, home, denyRead: ["~/.secret", join(cwd, "**/*.pem")] } }
  }

  test("reads a text file from the session's directory, numbered, in part when asked", () => {
    const { options } = setup()
    expect(look({ kind: "read", path: "tool.sh" }, options)).toBe("1: a\n2: b\n3: c\n4: ")
    expect(look({ kind: "read", path: "tool.sh", offset: 2, limit: 1 }, options)).toBe("2: b\n… more below; read again with a later offset")
  })

  test("lists a directory, its folders marked", () => {
    const { options } = setup()
    expect(look({ kind: "list", path: "." }, options)).toBe("bin\nlink\nsub/\ntoken.pem\ntool.sh")
    expect(look({ kind: "list", path: "tool.sh" }, options)).toBe("Not a directory.")
    expect(look({ kind: "read", path: "sub" }, options)).toBe("A directory: list it instead.")
  })

  test("keeps away from what the sandbox keeps unreadable, through links and globs too", () => {
    const { options } = setup()
    const no = "Not read: this path is kept unreadable."
    expect(look({ kind: "read", path: "~/.secret/key" }, options)).toBe(no)
    expect(look({ kind: "list", path: "~/.secret" }, options)).toBe(no)
    expect(look({ kind: "read", path: "link" }, options)).toBe(no)
    expect(look({ kind: "read", path: "token.pem" }, options)).toBe(no)
  })

  test("uses the process cwd for relative deny rules and the workspace for relative lookups", () => {
    const root = tempDir("read-rule-base")
    const runtime = join(root, "runtime")
    const workspace = join(root, "workspace")
    mkdirSync(runtime)
    mkdirSync(workspace)
    const denied = join(runtime, "fixture.txt")
    writeFileSync(denied, "read-denied fixture")
    writeFileSync(join(workspace, "fixture.txt"), "workspace fixture")
    symlinkSync(denied, join(workspace, "alias.txt"))
    writeFileSync(join(runtime, "private1.txt"), "glob-denied fixture")
    const options = { cwd: workspace, denyRead: ["fixture.txt", "private[1-2].txt"] }
    const saved = process.cwd()
    try {
      process.chdir(runtime)
      expect(look({ kind: "read", path: "fixture.txt" }, options)).toBe("1: workspace fixture")
      for (const path of [denied, "alias.txt", join(runtime, "private1.txt")]) {
        expect(look({ kind: "read", path }, options)).toBe("Not read: this path is kept unreadable.")
      }
    } finally { process.chdir(saved) }
  })

  test("does not read binary files or what is not there, and stops a long file at its line budget", () => {
    const { cwd, options } = setup()
    expect(look({ kind: "read", path: "bin" }, options)).toBe("Not read: a binary file.")
    expect(look({ kind: "read", path: "nope" }, options)).toBe("Not found.")
    writeFileSync(join(cwd, "long"), Array.from({ length: READ_LINES + 5 }, (_, i) => `l${i}`).join("\n"))
    const lines = look({ kind: "read", path: "long" }, options).split("\n")
    expect(lines).toHaveLength(READ_LINES + 1)
    expect(lines.at(-1)).toBe("… more below; read again with a later offset")
  })

  test("offers another offset only for complete lines within the byte limit", () => {
    const { cwd, options } = setup()
    const suffix = "\nsecond\nthird\n"
    const prefix = "x".repeat(READ_BYTES - suffix.length) + suffix
    const path = "capped"
    writeFileSync(join(cwd, path), prefix + "outside the read limit\n")
    const boundary = "… lookup reads only the first 256 KiB. Offsets cannot read beyond this limit."
    expect(look({ kind: "read", path, offset: 2, limit: 1 }, options)).toBe([
      "2: second",
      '… more complete lines are available within the byte limit. Use offset="3" to continue.',
      boundary,
    ].join("\n"))
    expect(look({ kind: "read", path, offset: 3 }, options)).toBe(`3: third\n${boundary}`)
    expect(look({ kind: "read", path, offset: 4 }, options)).toBe(boundary)

    // An entire file of exactly READ_BYTES can end with a complete, unterminated line.
    writeFileSync(join(cwd, path), "x" + prefix.slice(0, -1))
    expect(look({ kind: "read", path, offset: 3 }, options)).toBe("3: third")
  })

  test("identifies a long line cut off at the byte boundary", () => {
    const { cwd, options } = setup()
    const path = "long-line"
    writeFileSync(join(cwd, path), "x".repeat(READ_BYTES - 1) + "é\nnext line\n")
    const boundary = "… lookup reads only the first 256 KiB. Offsets cannot read beyond this limit. Line 1 crosses the limit and was omitted."
    expect(look({ kind: "read", path }, options)).toBe(boundary)
    expect(look({ kind: "read", path, offset: 2 }, options)).toBe(boundary)
  })
})
