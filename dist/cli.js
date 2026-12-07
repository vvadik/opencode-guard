#!/usr/bin/env node

// src/cli.ts
import { spawnSync } from "node:child_process";
import { accessSync as accessSync2, constants as constants2, existsSync, mkdirSync, readFileSync as readFileSync3, realpathSync as realpathSync2, statSync as statSync3, writeFileSync } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { basename as basename2, dirname as dirname4, join as join5, resolve as resolve3 } from "node:path";
import { parseArgs } from "node:util";
import { names, systemDirectory } from "@opencode/core/config/discovery";
import { normalize } from "@opencode/core/config/normalize";
import { match } from "@opencode/core/util/wildcard";

// src/autoreview/config.ts
import { homedir } from "node:os";
function atPath(value, path) {
  return path.split(".").reduce((item, key) => typeof item === "object" && item !== null && Object.hasOwn(item, key) ? item[key] : undefined, value);
}
function toolAnswerSource(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const { tool, answerPath, when } = value;
  const path = (value) => typeof value === "string" && /^[\w-]+(?:\.[\w-]+)*$/.test(value);
  return typeof tool === "string" && /^[\w.-]+$/.test(tool) && path(answerPath) && (when === undefined || typeof when === "object" && when !== null && !Array.isArray(when) && Object.entries(when).every(([key, value]) => path(key) && ["string", "number", "boolean"].includes(typeof value)));
}
function messageAnswerSource(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const { message, ...rest } = value;
  return Object.keys(rest).length === 0 && typeof message === "string" && /^[\w-]+$/.test(message);
}
var CONTROL = ";&|<>$`(){}\\\\\\n\\r";
var expandHome = (text, home) => text.replace(/(^|\s)~(?=\/)/g, `$1${home}`);
function commandMatcher(patterns, home = homedir()) {
  const regexes = patterns.map((pattern) => new RegExp(`^${expandHome(pattern.trim(), home).split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(`[^${CONTROL}]*`)}$`));
  return (command) => {
    const text = expandHome(command.trim(), home);
    return regexes.some((regex) => regex.test(text));
  };
}
var REVIEW_TIMEOUT_MS = 60000;
function readEscalationMode(rawSection) {
  return atPath(rawSection, "escalationMode") === "deny" ? "deny" : "ask";
}
function loadAutoReview(autoReview) {
  if (autoReview === undefined)
    return;
  if (typeof autoReview !== "object" || autoReview === null || Array.isArray(autoReview))
    throw new Error("autoReview must be an object");
  const section = autoReview;
  if (!Object.hasOwn(section, "enabled"))
    return;
  if (typeof section.enabled !== "boolean")
    throw new Error("autoReview.enabled must be a boolean");
  if (!section.enabled)
    return;
  const { model, variant, policy, answerSources, escalationMode, timeoutMs = REVIEW_TIMEOUT_MS } = section;
  if (escalationMode !== undefined && escalationMode !== "ask" && escalationMode !== "deny")
    throw new Error('autoReview.escalationMode must be "ask" or "deny"');
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 5000 || timeoutMs > 600000)
    throw new Error("autoReview.timeoutMs must be an integer from 5000 to 600000");
  if (typeof model !== "string" || !/^[^/]+\/.+/.test(model))
    throw new Error('autoReview.model must look like "provider/model"');
  if (variant !== undefined && (typeof variant !== "string" || variant === ""))
    throw new Error("autoReview.variant must be a variant name");
  if (!Array.isArray(policy) || policy.length === 0 || !policy.every((line) => typeof line === "string"))
    throw new Error("autoReview.policy must be a list of lines");
  if (answerSources !== undefined && (!Array.isArray(answerSources) || !answerSources.every((source) => typeof source === "string" ? source.trim() !== "" : toolAnswerSource(source) || messageAnswerSource(source)))) {
    throw new Error("autoReview.answerSources must be a list of command patterns, tool answer sources or message answer sources");
  }
  const slash = model.indexOf("/");
  return {
    escalationMode: readEscalationMode(autoReview),
    timeoutMs,
    model: { providerID: model.slice(0, slash), id: model.slice(slash + 1), ...variant !== undefined && { variant } },
    policy: policy.join(`
`),
    answerSource: commandMatcher((answerSources ?? []).filter((source) => typeof source === "string")),
    toolAnswers: (answerSources ?? []).filter(toolAnswerSource),
    messageAnswers: (answerSources ?? []).filter(messageAnswerSource)
  };
}

// src/config.ts
import { readFileSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join, resolve } from "node:path";
function resolveConfigDir(env = process.env, home = homedir2()) {
  const override = env.OPENCODE_CONFIG_DIR?.trim();
  if (override)
    return resolve(override);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg ? resolve(xdg, "opencode") : join(home, ".config", "opencode");
}
function resolveConfigPath(env = process.env, home = homedir2()) {
  return join(resolveConfigDir(env, home), "opencode-guard.json");
}
var CONFIG_PATH = resolveConfigPath();
function readConfigFile(path = resolveConfigPath()) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(`${path}: expected an object`);
  return raw;
}

// src/package-root.ts
import { readFileSync as readFileSync2 } from "node:fs";
import { dirname, join as join2 } from "node:path";
import { fileURLToPath } from "node:url";
function resolvePackageRoot(metaUrl) {
  const directory = dirname(fileURLToPath(metaUrl));
  for (const root of [dirname(directory), dirname(dirname(directory))]) {
    try {
      if (JSON.parse(readFileSync2(join2(root, "package.json"), "utf8")).name === "opencode-guard")
        return root;
    } catch {}
  }
  throw new Error("Could not locate the opencode-guard package");
}

// src/sandbox/guard.ts
import { accessSync, constants, statSync } from "node:fs";
import { dirname as dirname2, join as join3 } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/sandbox/escape.ts
var UNSANDBOXED = [
  "Every command runs in a sandbox by default. Writes are limited to this session's workspace, configured allowWrite paths, and runtime exceptions for system devices and /tmp/claude scratch space. Protected paths and denyWrite rules still apply. Writes in ~/.npm/_logs and ~/.claude/debug require workspace coverage or an explicit allowWrite rule. Reads and network access follow the sandbox settings.",
  "Set this to true to run the command outside the sandbox, only after a command just failed because the sandbox blocked it and it really has to run unconfined.",
  "Signs that the sandbox blocked it: a `<sandbox_violations>` block after the output, which lists what was denied; `Operation not permitted` on a file or network operation; a setuid program such as `ps` refusing to run; a connection the settings block. Commands also fail for reasons that have nothing to do with the sandbox (missing files, wrong arguments, network trouble); those are not a reason to leave it.",
  "When the sandbox caused the failure, run the command again with this set, rather than asking in prose first or working around the sandbox: the call itself asks the user before it runs.",
  "A block on a credential, a file or a host the task does not involve is the sandbox doing its job: tell the user instead of retrying."
].join(" ");
var PASSES = Symbol.for("opencode-guard.escape-approvals");

// src/sandbox/guard.ts
function resolveWrapper(metaUrl = import.meta.url) {
  const wrapper = join3(resolvePackageRoot(metaUrl), "bin", "sandboxed-shell");
  if (!statSync(wrapper).isFile())
    throw new Error(`Expected a shell wrapper file at ${wrapper}`);
  accessSync(wrapper, constants.X_OK);
  return wrapper;
}
var moduleDirectory = dirname2(fileURLToPath2(import.meta.url));
var WRAPPER = join3(moduleDirectory, moduleDirectory.endsWith("/sandbox") ? "../../bin/sandboxed-shell" : "../bin/sandboxed-shell");
var SESSION_ID_ENV = "OPENCODE_SESSION_ID";
var WRAPPED_COMMAND_ENV = "OPENCODE_GUARD_COMMAND";
var HOST_ENV = new Set(["AGENT", "OPENCODE", "AI_AGENT", SESSION_ID_ENV, WRAPPED_COMMAND_ENV]);

// src/sandbox/sandbox.ts
import { SandboxRuntimeConfigSchema } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-config.js";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-manager.js";
import { containsGlobChars as containsGlobChars2, normalizePathForSandbox as normalizePathForSandbox2 } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js";

// src/sandbox/paths.ts
import { lstatSync, realpathSync, statSync as statSync2 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { basename, dirname as dirname3, isAbsolute, join as join4, resolve as resolve2 } from "node:path";
import { macGetMandatoryDenyEntries } from "@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js";
import { containsGlobChars, denyGlobRegex, expandTilde, globToRegex, isAtOrUnder, normalizePathForSandbox, removeTrailingGlobSuffix } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js";
var OPENCODE_CONFIG_FILES = ["opencode.json", "opencode.jsonc"];
function existingConfigTarget(path) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const code = error.code;
    if (code === "ENOENT" || code === "ENOTDIR")
      return;
    throw error;
  }
}
function protectedPaths(workspace, writableWorkspace = workspace) {
  const configDir = resolveConfigDir();
  const roots = new Set([workspace, writableWorkspace, editTarget(workspace, true).path]);
  const configRoots = new Set([...roots, ...ancestorDirectories(workspace).flatMap((dir) => [dir, editTarget(dir, true).path])]);
  const projectDirs = Array.from(configRoots, (root) => join4(root, ".opencode"));
  const globalDirs = new Set([configDir, existingConfigTarget(configDir) ?? configDir]);
  const globalNames = [...OPENCODE_CONFIG_FILES, "plugin", "plugins", "AGENTS.md", basename(resolveConfigPath())];
  const configPaths = new Set([
    ...Array.from(configRoots).flatMap((root) => OPENCODE_CONFIG_FILES.map((name) => join4(root, name))),
    ...projectDirs,
    ...Array.from(globalDirs).flatMap((dir) => globalNames.map((name) => join4(dir, name)))
  ]);
  const configTargets = [...configPaths, ...projectDirs.flatMap((dir) => OPENCODE_CONFIG_FILES.map((name) => join4(dir, name)))].map(existingConfigTarget).filter((path) => path !== undefined);
  return [...new Set([
    ...Array.from(roots).flatMap((root) => [
      join4(root, ".git", "hooks"),
      join4(root, ".git", "config"),
      ...claudeProtectedPaths(root)
    ]),
    ...configPaths,
    ...configTargets,
    resolvePackageRoot(import.meta.url)
  ])];
}
var CLAUDE_CONFIG = [
  ".claude/skills",
  ".claude/hooks",
  ".claude/commands",
  ".claude/agents",
  ".claude/workflows",
  ".claude/routines",
  ".claude/output-styles",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/launch.json",
  ".claude/scheduled_tasks.json",
  ".claude/loop.md",
  ".mcp.json"
];
var CLAUDE_STATE = [
  "shell-snapshots",
  "session-env",
  "plugins",
  "rules",
  "projects",
  "backups",
  "local",
  "jobs",
  "daemon",
  "state",
  "cowork_plugins",
  "CLAUDE.md",
  "daemon.json",
  "policy-limits.json",
  "seed-admin",
  "bridge-spawn"
];
var CLAUDE_SECRETS = ["seed-admin", "bridge-spawn", "ide"];
function ancestorDirectories(workspace, stop) {
  const levels = [];
  for (let dir = resolve2(workspace);; dir = dirname3(dir)) {
    levels.push(dir);
    if (dir === stop || dirname3(dir) === dir)
      break;
  }
  return levels;
}
function claudeProtectedPaths(workspace) {
  const home = homedir3();
  const levels = ancestorDirectories(workspace, home);
  return [...levels.flatMap((dir) => CLAUDE_CONFIG.map((path) => join4(dir, path))), ...CLAUDE_STATE.map((path) => join4(home, ".claude", path))];
}
function claudeUnreadable() {
  return CLAUDE_SECRETS.map((path) => join4(homedir3(), ".claude", path));
}
function editTarget(path, allowDirectory = false) {
  const missing = [];
  for (;; ) {
    try {
      const real = realpathSync(path);
      const stat = statSync2(real, { bigint: true });
      const directory = stat.isDirectory() && (missing.length > 0 || allowDirectory);
      if (!directory && (missing.length > 0 || !stat.isFile() || stat.nlink > 1n))
        throw new Error("Not an unambiguous edit target");
      return { path: join4(real, ...missing), ancestor: real, device: stat.dev, inode: stat.ino };
    } catch (error) {
      if (error.code !== "ENOENT")
        throw error;
      try {
        lstatSync(path);
        throw new Error("Unresolved symlink");
      } catch (error) {
        if (error.code !== "ENOENT")
          throw error;
      }
      const name = basename(path);
      if (!name || name === "." || name === ".." || dirname3(path) === path)
        throw new Error("Unresolved parent");
      missing.unshift(name);
      path = dirname3(path);
    }
  }
}

// src/sandbox/sandbox.ts
function sandboxSection(sandbox) {
  if (typeof sandbox !== "object" || sandbox === null || Array.isArray(sandbox))
    throw new Error("the plugin's config has no sandbox section");
  return sandbox;
}
function runtimeKeys() {
  let schema = SandboxRuntimeConfigSchema;
  while (schema._def?.schema)
    schema = schema._def.schema;
  return new Set(Object.keys(schema.shape));
}
function literalSandboxPath(path) {
  if (containsGlobChars2(path)) {
    throw new Error(`sandbox-runtime cannot represent ${JSON.stringify(path)} as a literal filesystem path. Use workspace and guard paths without *, ?, [ or ].`);
  }
  return path;
}
function sandboxConfig(sandbox, workspace) {
  if (Object.hasOwn(sandbox, "autoAllowBashIfSandboxed") && typeof sandbox.autoAllowBashIfSandboxed !== "boolean") {
    throw new Error("sandbox.autoAllowBashIfSandboxed must be a boolean");
  }
  const keys = runtimeKeys();
  const shared = Object.fromEntries(Object.entries(sandbox).filter(([key]) => keys.has(key) && key !== "network" && key !== "filesystem"));
  for (const [name, section, lists] of [
    ["filesystem", sandbox.filesystem, ["allowRead", "denyRead", "allowWrite", "denyWrite"]],
    ["network", sandbox.network, ["allowedDomains", "deniedDomains"]]
  ]) {
    if (section === undefined)
      continue;
    if (typeof section !== "object" || section === null || Array.isArray(section))
      throw new Error(`sandbox.${name} must be an object`);
    for (const key of lists) {
      const value = section[key];
      if (value !== undefined && (!Array.isArray(value) || !value.every((item) => typeof item === "string"))) {
        throw new Error(`sandbox.${name}.${key} must be a list of strings`);
      }
    }
  }
  const fs = sandbox.filesystem ?? {};
  const { unrestricted, ...network } = sandbox.network ?? {};
  if ("httpProxyPort" in network || "socksProxyPort" in network)
    throw new Error("sandbox.network does not accept external proxy ports");
  if (unrestricted !== undefined && typeof unrestricted !== "boolean")
    throw new Error("sandbox.network.unrestricted must be a boolean");
  if (unrestricted && (("allowedDomains" in network) || ("deniedDomains" in network)))
    throw new Error("sandbox.network.unrestricted cannot be combined with domain rules");
  const writableWorkspace = literalSandboxPath(normalizePathForSandbox2(workspace, { literal: true }));
  const config = SandboxRuntimeConfigSchema.parse({
    ...shared,
    network: { allowedDomains: [], deniedDomains: [], ...network, strictAllowlist: true },
    filesystem: {
      allowRead: fs.allowRead ?? [],
      denyRead: [...fs.denyRead ?? [], ...claudeUnreadable().map(literalSandboxPath)],
      allowWrite: [...fs.allowWrite ?? [], writableWorkspace],
      denyWrite: [...fs.denyWrite ?? [], ...protectedPaths(workspace, writableWorkspace).map(literalSandboxPath)]
    }
  });
  if (unrestricted)
    delete config.network.allowedDomains;
  return config;
}

// src/cli.ts
var levels = ["low", "moderate", "high", "critical"];
function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: { ...process.env, BUN_BE_BUN: options.bun ? "1" : undefined },
    encoding: "utf8",
    timeout: options.timeout ?? 1e4,
    maxBuffer: 32 * 1024 * 1024
  });
}
function object(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected a JSON object");
  return value;
}
function isLevel(severity) {
  return typeof severity === "string" && levels.some((level) => level === severity);
}
function findingsFrom(report, bun) {
  if ("error" in report)
    throw new Error(String(atPath(report.error, "summary") ?? report.error));
  const entries = bun ? report.advisories ?? report : report.vulnerabilities;
  return Object.entries(object(entries)).flatMap(([name, entries]) => {
    return (Array.isArray(entries) ? entries : [entries]).flatMap((advisory) => {
      const severity = atPath(advisory, "severity");
      if (severity === "info")
        return [];
      if (!isLevel(severity))
        throw new Error(`Invalid audit severity for ${name}`);
      const module = atPath(advisory, "module_name") ?? atPath(advisory, "name");
      return [{ name: typeof module === "string" ? module : name, severity }];
    });
  });
}
function findLockfile(directory) {
  return ["bun.lock", "package-lock.json"].find((name) => existsSync(join5(directory, name)));
}
function selfAuditDirectory() {
  const root = resolvePackageRoot(import.meta.url);
  if (findLockfile(root))
    return root;
  for (let parent = dirname4(root);parent !== dirname4(parent); parent = dirname4(parent)) {
    if (basename2(parent) === "node_modules" && findLockfile(dirname4(parent)))
      return dirname4(parent);
  }
  return root;
}
function audit(directory, level, prod) {
  const counts = { low: 0, moderate: 0, high: 0, critical: 0 };
  const base = { directory, level, prod, counts, findings: [] };
  const lockfile = findLockfile(directory);
  if (!lockfile)
    return { ...base, status: "skipped", message: "Audit was not performed because no bun.lock or package-lock.json was found." };
  const bun = lockfile === "bun.lock";
  const args = ["audit", "--json", "--audit-level=low", ...prod ? [bun ? "--prod" : "--omit=dev"] : []];
  const options = { cwd: directory, timeout: 60000 };
  let result = run(bun ? "bun" : "npm", args, options);
  if (bun && result.error?.code === "ENOENT")
    result = run("opencode", args, { ...options, bun: true });
  try {
    if (result.error)
      throw result.error;
    if (result.status !== 0 && result.status !== 1)
      throw new Error(result.stderr.trim() || `Audit exited with ${result.status ?? result.signal}`);
    const findings = findingsFrom(object(JSON.parse(result.stdout)), bun);
    if (result.status === 1 && findings.length === 0)
      throw new Error(result.stderr.trim() || "Audit failed without reporting vulnerabilities");
    for (const finding of findings)
      counts[finding.severity]++;
    const vulnerable = levels.slice(levels.indexOf(level)).some((severity) => counts[severity] > 0);
    return { ...base, lockfile, findings, status: vulnerable ? "vulnerable" : "passed" };
  } catch (error) {
    return { ...base, lockfile, status: "error", message: error.message };
  }
}
function auditLines(result) {
  if (result.message)
    return [result.message];
  return [
    `Audit ${result.status} (${result.lockfile}, threshold ${result.level})`,
    levels.map((level) => `${level} ${result.counts[level]}`).join(", "),
    ...new Set(result.findings.map(({ name, severity }) => `${name} (${severity})`))
  ];
}
function readJsonc(text) {
  const strings = /"(?:\\[\s\S]|[^"\\])*"/.source;
  const clean = text.replace(new RegExp(`${strings}|/\\*[\\s\\S]*?\\*/|//[^\\r\\n]*`, "g"), (token) => token.startsWith("/") ? " " : token);
  return object(JSON.parse(clean.replace(new RegExp(`${strings}|,(?=\\s*[}\\]])`, "g"), (token) => token === "," ? "" : token)));
}
var configFiles = (dir) => names.map((name) => join5(dir, name));
function canonical(path) {
  try {
    return realpathSync2(path);
  } catch {
    return path;
  }
}
function localConfigPaths(cwd) {
  const configHome = process.env.XDG_CONFIG_HOME || join5(homedir4(), ".config");
  const global = resolve3(process.env.OPENCODE_CONFIG_DIR ?? join5(configHome, "opencode"));
  const system = systemDirectory();
  const globals = configFiles(global);
  const configRoots = [global, system].map(canonical);
  if (configRoots.includes(canonical(cwd)))
    return globals;
  const parents = [];
  for (let dir = cwd;; dir = dirname4(dir)) {
    parents.push(dir);
    if (dir === dirname4(dir))
      break;
  }
  parents.reverse();
  const home = process.env.OPENCODE_TEST_HOME ?? homedir4();
  const globalSources = [...globals, ...configFiles(system), join5(home, ".claude"), join5(home, ".agents")];
  const excluded = new Set([...configRoots, ...globalSources.map(canonical)]);
  const projectSource = (path) => !excluded.has(canonical(path));
  const direct = parents.flatMap(configFiles).filter(projectSource);
  const supplementary = parents.map((dir) => join5(dir, ".opencode")).filter(projectSource).flatMap(configFiles);
  return [...globals, ...direct, ...supplementary];
}
function inspectShellPermissions(cwd) {
  const paths = [];
  const limitations = [];
  let winner;
  for (const path of localConfigPaths(cwd)) {
    let text;
    try {
      if (!statSync3(path).isFile()) {
        limitations.push(`${path} is not a regular file`);
        continue;
      }
      text = readFileSync3(path, "utf8");
    } catch (error) {
      const code = error.code;
      if (code !== "ENOENT" && code !== "ENOTDIR")
        limitations.push(`${path} could not be read`);
      continue;
    }
    paths.push(path);
    if (/\{(?:env|file):[^}]+}/.test(text)) {
      limitations.push(`${path} uses configuration substitutions`);
      continue;
    }
    let raw;
    try {
      raw = readJsonc(text);
    } catch {
      throw new Error(`${path} is not a valid OpenCode JSONC document`);
    }
    const config = normalize(raw);
    if (config.type === "rejected")
      throw new Error(`${path} must contain an OpenCode configuration object`);
    if (config.diagnostics.some(({ kind, path: [key] }) => kind === "invalid" && (key === "permissions" || key === "permission" || key === "tools")))
      limitations.push(`${path} has invalid permission settings`);
    const rule = config.encoded.permissions?.findLast(({ action, resource }) => match("shell", action) && /^\*+$/.test(resource));
    if (rule)
      winner = { path, effect: rule.effect };
  }
  return { paths, limitations, winner };
}
function doctor(checkModel, checkAudit) {
  const checks = [];
  function check(name, verify) {
    try {
      const result = verify();
      checks.push(typeof result === "string" ? { name, status: "pass", detail: result } : { name, status: "warn", detail: result.warning });
    } catch (error) {
      checks.push({ name, status: "fail", detail: error.message });
    }
  }
  check("macOS", () => {
    if (process.platform !== "darwin")
      throw new Error("macOS is required");
    return process.arch;
  });
  check("Seatbelt", () => {
    const executable = "/usr/bin/sandbox-exec";
    accessSync2(executable, constants2.X_OK);
    const result = run(executable, ["-p", "(version 1) (allow default)", "/usr/bin/true"]);
    if (result.status !== 0) {
      const detail = result.error?.message ?? result.stderr?.trim();
      return { warning: `Unable to start Seatbelt from this process${detail ? `: ${detail}` : ""}` };
    }
    return "Seatbelt can start from this process";
  });
  check("OpenCode", () => {
    const result = run("opencode", ["--version"]);
    const version = result.stdout?.trim() ?? "";
    const match = /^(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)([-+].*)?$/i.exec(version);
    if (result.status !== 0 || !match)
      throw new Error(result.error?.message ?? (result.stderr.trim() || "Could not determine OpenCode version"));
    const [, major, minor, patch, suffix] = match;
    if (+major < 2 || +major === 2 && (+minor < 3 || +minor === 3 && (+patch < 2 || +patch === 2 && suffix?.startsWith("-"))))
      throw new Error(`OpenCode ${version} is below 2.3.2`);
    return version;
  });
  let model;
  check("Guard configuration", () => {
    const path = resolveConfigPath();
    const raw = readConfigFile(path);
    sandboxConfig(sandboxSection(raw.sandbox), process.cwd());
    const config = loadAutoReview(raw.autoReview);
    if (config)
      model = `${config.model.providerID}/${config.model.id}`;
    else {
      const configured = atPath(raw.autoReview, "model");
      if (typeof configured === "string" && /^[^/]+\/.+/.test(configured))
        model = configured;
    }
    return path;
  });
  check("Shell wrapper", () => resolveWrapper(import.meta.url));
  check("OpenCode permissions", () => {
    const { paths, limitations, winner } = inspectShellPermissions(process.cwd());
    if (winner?.effect === "allow") {
      checks.push({ name: "Wildcard permission", status: "warn", detail: `${winner.path} grants shell * → allow in the evaluated static files if the plugin fails to load` });
    }
    const rule = winner ? `Last evaluated blanket rule is shell * → ${winner.effect} (${winner.path}).` : "No evaluated blanket shell rule.";
    const detail = `Static OpenCode 2.3.2 files in load order (${paths.join(", ") || "none found"}). ${rule}`;
    return limitations.length ? { warning: `${detail} Incomplete static check (${limitations.join(", ")}).` } : detail;
  });
  checks.push({
    name: "OpenCode permission coverage",
    status: "warn",
    detail: "Offline scope is top-level rules in local global and project files. Managed and system settings, explicit or inline host overrides, integrations, agent and plugin rules, and live session or saved permissions are unassessed."
  });
  if (checkModel)
    check("Review model", () => {
      if (!model)
        throw new Error("No valid autoReview.model is configured");
      const result = run("opencode", ["models", "--standalone"], { timeout: 30000 });
      if (result.status !== 0)
        throw new Error(result.error?.message ?? (result.stderr.trim() || "Could not list models"));
      if (!result.stdout.split(/\r?\n/).some((line) => line.trim() === model))
        throw new Error(`${model} is absent from opencode models`);
      return model;
    });
  const dependencyAudit = checkAudit ? audit(selfAuditDirectory(), "moderate", false) : undefined;
  return { checks, ...dependencyAudit && { audit: dependencyAudit } };
}
function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help") {
    console.log("Usage: opencode-guard <doctor|audit|init> [options]");
    return command ? 0 : 2;
  }
  switch (command) {
    case "doctor": {
      const { values } = parseArgs({ args, options: { "check-model": { type: "boolean" }, audit: { type: "boolean" }, json: { type: "boolean" } } });
      const result = doctor(values["check-model"] ?? false, values.audit ?? false);
      console.log(values.json ? JSON.stringify(result) : [
        ...result.checks.map(({ name, status, detail }) => `${status.toUpperCase()} ${name} · ${detail}`),
        ...result.audit ? auditLines(result.audit) : []
      ].join(`
`));
      return Number(result.checks.some(({ status }) => status === "fail") || result.audit !== undefined && result.audit.status !== "passed");
    }
    case "audit": {
      const { values } = parseArgs({ args, options: { cwd: { type: "string" }, self: { type: "boolean" }, level: { type: "string", default: "moderate" }, prod: { type: "boolean" }, json: { type: "boolean" } } });
      if (values.self && values.cwd !== undefined)
        throw new Error("Choose either --cwd or --self");
      if (!isLevel(values.level))
        throw new Error("--level must be low, moderate, high or critical");
      const result = audit(values.self ? selfAuditDirectory() : resolve3(values.cwd ?? process.cwd()), values.level, values.prod ?? false);
      console.log(values.json ? JSON.stringify(result) : auditLines(result).join(`
`));
      return result.status === "passed" ? 0 : result.status === "vulnerable" ? 1 : 2;
    }
    case "init": {
      const { values } = parseArgs({ args, options: { force: { type: "boolean" } } });
      const path = resolveConfigPath();
      mkdirSync(dirname4(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ sandbox: { network: { allowedDomains: [] } }, autoReview: { enabled: false, escalationMode: "ask", timeoutMs: 60000 } }, null, 2) + `
`, { flag: values.force ? "w" : "wx" });
      console.log(path);
      return 0;
    }
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}
try {
  process.exitCode = main();
} catch (error) {
  console.error(`opencode-guard: ${error.message}`);
  process.exitCode = 2;
}
