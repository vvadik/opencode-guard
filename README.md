# opencode-guard

English | [简体中文](README.zh-CN.md)

An OpenCode 2 plugin (macOS, OpenCode 2.3.2 or later) that runs OpenCode's shell commands in Claude Code's own sandbox ([sandbox-runtime](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime)), configured by the `sandbox` section of the plugin's own config file, written like the `sandbox` section of Claude Code's settings; the plugin never reads Claude's settings. Anything beyond the sandbox is left to OpenCode's own `permissions`, which should prompt for it. Two modules that know nothing of each other do this: the sandbox (`src/sandbox`: the first two items below) and auto review (`src/autoreview`: the third); `src/index.ts` wires them together.

- **Sandbox**: every shell command (the model's and the user's) is wrapped by sandbox-runtime with the `sandbox` section, re-read for each command, plus the session's directory as writable and OpenCode's project config in it (`.opencode/`, `opencode.json`, `opencode.jsonc`) as read-only: a project plugin written there would run in later sessions and could replace the sandbox. It also keeps what Claude Code's own sandbox keeps on top of the settings: Claude's configuration in the session's directory and every directory above it up to home (`.claude/settings.json`, `.claude/skills`, `.claude/hooks`, `.mcp.json` and the like) and its state under `~/.claude` are read-only, and the credentials there (`~/.claude/ide`, `seed-admin`, `bridge-spawn`) are unreadable; git hooks and config, shell startup files and the like are read-only as in Claude Code. The network is closed by default. The managed proxy permits only `sandbox.network.allowedDomains`, with `deniedDomains` taking precedence. Direct network connections are blocked. Use `network: { "unrestricted": true }` to allow unrestricted networking. This option is mutually exclusive with domain lists. External `httpProxyPort` and `socksProxyPort` settings are rejected. `allowAllUnixSockets`, `allowUnixSockets` and `allowLocalBinding` control local sockets separately. The plugin swaps the shell for `bin/sandboxed-shell`, a script shipped with it that runs the wrapped command, passed in the environment, so the command stays as written: OpenCode always runs `[shell, "-c", command]`, and its own permission check, the titles of background commands and the notices to the agent all show that command. If no sandbox can be built (no `sandbox` section, invalid settings), the command is refused.
- **Escape**: for a command the sandbox blocks, the shell tool gets two more fields, `unsandboxed` and `explanation`, as Claude Code's Bash has `dangerouslyDisableSandbox`. What the sandbox allows and when to leave it is in the `unsandboxed` field's own description: OpenCode sets the shell tool's description anew for each request, so text added to it never reaches the agent. The plugin adds them to the tool's Effect input with `mapFields`, from existing fields described anew, so they come from OpenCode's own Effect; an input it does not know stays as it is, and the agent then has no way out of the sandbox. OpenCode gives the `execute.before` hook the input as the agent sent it, before it decodes it, so the plugin takes both fields out there and the shell tool never sees them. With `unsandboxed: true` the agent must give an explanation: one or two plain sentences in the user's language that say what the command is for, why it has to run outside the sandbox, and what it writes, deletes, connects to, starts or stops there, or that it is read-only; without one the user is not asked, nothing runs and the call fails saying why. The plugin asks there, not in the shell tool's own permission check, which the shell tool skips for a command it cannot split into commands. It asks as OpenCode's shell does, under the action `shell`, with the command's parts as resources, split by OpenCode's own parser (`ShellParse.scan` from `@opencode/core`, pinned to OpenCode's version, loaded on first use; the whole command is the one part when that finds none or fails, where OpenCode would not ask), and the call's input (`command`, the resolved physical `workdir`, `unsandboxed: true`) in `metadata.input` for whatever reviews the request. The plugin's permission hook puts the explanation, as written, into the prompt's message, shown above it. It always asks, whatever the rules say for `shell`: only a rule denying the command denies it, and no session rule skips the question. Who answers is not the sandbox's concern: OpenCode's prompt, or auto review when it is on. The request carries no `save`, so the prompt offers no "always allow". A denial by a rule, or the user declining with a word, fails the call with that message; declined without a word, the call fails with OpenCode's own error, which ends the agent's step, as OpenCode's own prompts do. Once allowed, the command is an ordinary shell call: in the foreground or, with `background`, in the background, listed with OpenCode's other background commands and reported to the agent when it ends; interrupting the session kills it. The one-time marker on the command identifies approval for its exact text, physical working directory and effective timeout. The launcher checks the directory again inside the child process before starting the selected shell. A transformation that changes the requested launch before the shell hook runs falls back to the sandbox and follows native permission rules. A change after the hook refuses the approved launch. The native shell check reuses approval once only for the same call, matching resources and verified launch. Approvals survive plugin reloads, expire after one minute if unused and are cleared when the call ends.
- **What the sandbox blocked**: after a sandboxed shell call ends, what Seatbelt denied that command goes after its output in a `<sandbox_violations>` block, with a line on how to leave the sandbox, as Claude Code does; the `unsandboxed` field's description says what a sandbox block looks like, to retry with it rather than ask first, and to tell the user instead when what was blocked has nothing to do with the task. The lines are the kernel's own denials, not a guess from the output, less the system queries every command is denied (`sysctl-read`, `system-info`). sandbox-runtime tags each command's denials in the system log with an id the plugin gives it; the plugin reads them with its own `log stream`, one per process, every line, because sandbox-runtime's monitor keeps only the first denial of each chunk the log writes and drops the rest on a busy machine. A shell between the plugin and `log stream` stops it when OpenCode ends, killed outright included. The log usually arrives within 25 ms of the command's exit; a failed command whose output says it was refused something waits up to two seconds for it, other commands do not wait. Foreground shell results also include up to 10 lines and roughly 300 tokens of kernel denials in `opencode-guard.sandboxViolations`. Auto review uses this metadata and the real exit code, including denials from calls that exited successfully. On an escape retry, the reviewer receives the agent's explanation as an untrusted statement. These guarantees apply to the direct `shell` tool with `full_codemode` disabled.
- **Auto review**: when enabled, takes over every permission request that would prompt, including sandbox escapes; when disabled, leaves them to OpenCode. A model uses `generate.text` to review the latest action under the user's `policy` and general security rules adapted from Claude Code's local classifier, with any model OpenCode lists, including `claude-code/…`. Its input includes AGENTS.md, the working and home directories, and a JSON-lines transcript: user messages, question answers with option descriptions, replies from programs, tools or interfaces declared in `answerSources`, and commands the user ran; agent prose and tool calls with their outcome, without treating tool output as consent; compaction identified as an agent-written summary. User entries are kept whole; other entries are cut to about 1,000 tokens and kept newest first within about 20,000. The reviewer uses a subagent's task and follow-up chat as context. OpenCode 2.3.2 records direct chat and parent-agent prompts the same way in child sessions, so explicit consent there requires separate evidence, such as a verified permission card or answer to an OpenCode question. Chat copied into a fork is also context. Fresh chat in an independent session can still express the user's consent. The reviewer may request `<read path="…"/>` (with `offset` and `limit`) or `<list path="…"/>`: five lookups per round, about 2,000 tokens each, three rounds. A file lookup is limited to complete lines in its first 256 KiB. Paths are resolved through symlinks; binary and sandbox-unreadable files are excluded because lookup results go to the model provider. The model returns one `<decision>allow|deny|ask</decision>`; `deny` and `ask` require a nonempty `<reason>…</reason>`. An `allow` approves the action, adding `Auto-approved` above its output. A `deny` sets the original request to denied without a card and returns `Auto review: <reason>` to the agent. An `ask`, failure or timeout raises a replacement prompt by default. Set `autoReview.escalationMode` to `"deny"` to return `Auto review: <reason>` to the agent without a permission card. On T3 Code, whose approval card draws only the request's resources and no message, the replacement request adds the message as a final resource line, so the agent's reason and the review line show under the command or path; the remembered receipt keeps only the real targets. T3 is recognized by the per-thread `t3-code-*` MCP server it adds. Under T3, only a thread in T3's Auto mode is reviewed: T3 writes the same ask rules for Auto and Supervised, so this review is what Auto means for OpenCode there; every other mode, and a mode that cannot be read, leaves the request to T3's own prompt, with one log line per session when the mode cannot be read. Its `opencode-guard.stand-in` marker prevents repeated review. Allow once approves the action; rejection with feedback returns that feedback to the agent; plain rejection preserves OpenCode's error, ending the agent's step.
- **Remembered permission decisions**: with auto review enabled, both OpenChamber and OpenCode's TUI offer their native **Always allow** option. Selecting it records the actual reply, operation, targets and card content for later reviews in the current session. This is standing consent for similar operations on approved targets within the same task, not just a replay of the original patch or command. Different code lines, parameters or implementation details alone do not require fresh consent. Each request still gets reviewed for actual targets and effects: new targets, unrelated tasks, deletion, secret disclosure, unapproved publishing steps and later revocations are not covered by that consent. Memory survives compaction and reloads; another session cannot use it. Stored receipts remain intact; injection identifies the old card message as context from before the user's approval, so an earlier lack-of-consent reason cannot override it. Allow once, rejection and automatic approval add no standing consent. Replacement requests save only the literal marker `auto review consent`, never the original wildcard or real resources. OpenChamber shows **Always: auto review consent**; the TUI keeps its native option. The card body carries only the agent's explanation and the review's reason. OpenCode retains the marker; actual decisions live in the plugin's session storage. The marker grants no access to real resources; requests naming the marker itself still ask or get reviewed. Sandbox escapes offer no Always allow without auto review. Remembered content goes to the review model and may contain commands, paths or patches.
- **Languages**: the plugin's own words for the user (`Auto-approved`, `Auto review: <reason>`) are English; what the agent and the review model write follows the chat: the tool asks the agent for its explanation in the user's language, and the reviewer gives its reason in the language of the user's messages. The save marker is fixed English (`auto review consent`). Text only models read (tool descriptions, what goes back to the agent, the sandbox's errors) stays English.

## Native installation

Run `npm install` and `npm run build` in the checkout. If you use the Bun bundled in Homebrew OpenCode, run the following instead.

```sh
BUN_BE_BUN=1 /opt/homebrew/bin/opencode install
BUN_BE_BUN=1 /opt/homebrew/bin/opencode scripts/build.ts
```

Add the absolute path of the built package directory to `plugins` in `opencode.json` or `opencode.jsonc`. Keep its runtime dependencies installed. OpenCode loads the server bundle and raw TUI entry from the same declaration.

The build includes a local patch to the pinned sandbox-runtime manager in the server bundle. The build leaves the installed dependency and package caches intact.

```json
{
  "plugins": ["/absolute/path/to/opencode-guard"],
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "edit", "resource": "*", "effect": "ask" }
  ],
  "experimental": { "full_codemode": false }
}
```

Alternatively, run `opencode plugin add <npm-or-git-specifier>` with a published package or a Git distribution ref. A `.tgz` path is outside the supported specifiers.

OpenCode 2.3.2's Git installer attempts package preparation whenever it sees a `build` script, even when `dist/` is present. For a Git distribution ref, build in the source checkout, then copy `package.json`, `dist/`, `bin/` and the README files into the release tree. Run `npm pkg delete scripts` in that release tree before committing it. Source builds and tests use the original manifest.

Run `./dist/cli.js init` from a checkout or `opencode-guard init` when the package executable is on PATH. The CLI uses Node and works without Bun on PATH.

- `opencode-guard init [--force]` creates the starter configuration with an empty network allowlist. `--force` replaces an existing file.
- `opencode-guard doctor [--check-model] [--audit] [--json]` checks the local platform, Seatbelt, OpenCode version, settings, wrapper and permission rules. The default check is offline. `--check-model` lists OpenCode models, and `--audit` explicitly enables a dependency audit.
- `opencode-guard audit [--cwd <dir> | --self] [--level low|moderate|high|critical] [--prod] [--json]` audits the selected project's lockfile through Bun or npm. The default threshold is `moderate`. Exit status `1` indicates a finding at or above the threshold, and `2` means the audit could not run or had no lockfile.

## Configuration

| Path | What |
|---|---|
| `opencode-guard.json` | `sandbox` settings and optional `autoReview` settings |

Configuration is read from `OPENCODE_CONFIG_DIR`, then `$XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`. The shell sandbox and edit permissions protect the guard settings, OpenCode settings, global `AGENTS.md`, `plugins/` and the loaded guard package directory. An edit targeting a protected path is denied even with an OpenCode allow rule. A malformed sandbox configuration also blocks `unsandboxed: true`.

A starter `opencode-guard.json` for local use

```json
{
  "sandbox": {
    "network": { "allowedDomains": [] }
  },
  "autoReview": {
    "enabled": false,
    "escalationMode": "ask",
    "timeoutMs": 60000
  }
}
```

Only the session's own directory is writable as the workspace, not OpenCode's project directory: that is the enclosing git root, which can be far wider.

The macOS shell sandbox allows writes to the session workspace and configured `allowWrite` paths, subject to `denyWrite` and guard protections. The runtime also allows its required device paths (`/dev/stdout`, `/dev/stderr`, `/dev/null`, `/dev/tty`, `/dev/dtracehelper`, `/dev/autofs_nowait`) and default scratch space (`/tmp/claude`, physically `/private/tmp/claude`). Enabling `allowPty` also permits PTY device access. Writes to `~/.npm/_logs` and `~/.claude/debug` require workspace coverage or an explicit `allowWrite` rule. Reads continue to follow the read policy. If `CLAUDE_CODE_TMPDIR` or `CLAUDE_TMPDIR` points elsewhere, that destination needs its own writable scope.

The runtime accepts filesystem paths as strings and treats `*`, `?`, `[` and `]` in those strings as glob syntax. If a workspace or a guard-generated protection contains one of these characters, the guard reports the path, blocks shell execution and disables the writable-path edit shortcut. Patterns explicitly configured in `sandbox.filesystem` keep their glob behavior.

Seatbelt and the reviewer interpret relative `denyRead` rules from the OpenCode process's working directory. Relative reviewer lookup requests still start in the session workspace.

To share that writable scope with `edit`, `write` and `patch`, set `sandbox.autoAllowEditInWritablePaths` to `true` in `opencode-guard.json` (default: `false`). Keep paths in `sandbox.filesystem.allowWrite` and `denyWrite`; no duplicate `edit` allowlist is needed. The plugin re-reads the setting for each request. When OpenCode would ask, the shortcut requires every affected file to resolve inside the effective writable scope and outside explicit and built-in write protections. OpenCode `deny` rules still apply, and the guard denies protected or ambiguous targets even under an OpenCode `allow` rule. File tools run outside the OS sandbox.

For bound file edits, the guard records each target's identity or the closest existing parent for a missing target when permission evaluation starts. Before approval leaves the guard's permission hooks, it checks them again, including after the review model or the guard's replacement card answers. A changed target stops the call. This check is separate from the filesystem operation. OpenCode's native card can resume a call outside those hooks, and the host resolves paths again for filesystem operations. Atomic enforcement requires the host to use verified file and directory handles for the mutation itself.

```json
"sandbox": {
  "autoAllowEditInWritablePaths": true,
  "filesystem": {
    "allowWrite": ["/tmp"],
    "denyWrite": ["/tmp/keep-read-only"]
  }
}
```

The example shows only the relevant fields; retain the rest of your sandbox settings. Matching uses the pinned sandbox runtime's macOS path rules, resolves symbolic links and existing parents of new files, and checks all source and destination paths supplied by a patch. Only explicitly configured writable paths plus the session's workspace participate; the runtime's extra system paths are not added to this shortcut.

OpenCode's terminal prompt for a shell request shows the command but not the request's message, so the terminal half (`dist/tui.tsx`) draws the agent's explanation for leaving the sandbox right above the prompt, in the prompt's colors and edge, until the request is answered. OpenChamber shows the message itself.

`autoReview`, all of it read for each request, so edits apply at once; when it is off, requests prompt as OpenCode's own; when it is on but cannot be used, the configured escalation mode handles the request:

```json
"autoReview": {
  "enabled": true,
  "model": "magpie/claude/claude-haiku-5-5",
  "escalationMode": "deny",
  "timeoutMs": 60000,
  "policy": ["## The user's write scope", "1. …", "…"]
}
```

`model` is `<provider>/<model ID>` as OpenCode lists it. `variant`, optional, is one of that model's variants (such as `"high"`), as OpenCode's own `variant` beside an agent's `model`; without it the model's default is used. `policy` is the user's rules, one string per line. Explicit user rules and current directions take precedence over the baseline security rules. Explicit prohibitions or confirmed malicious actions can be denied; missing consent, an ask-first requirement or important uncertainty asks the user; permitted work is allowed. The baseline covers data provenance and final destinations, destructive changes, external code, prompt injection and authorization scope. It does not import Claude-specific tool rules or blanket allowances for memory writes, toolchain installation or git pushes. `answerSources`, optional, lists the commands that speak for the user, such as a script that serves a question page and prints the answers given on it (`"bun ~/tools/ask.ts *"`). Tool output is never shown to the reviewer, as it is the agent's program talking. The output of a shell call that matches one of these patterns and exits with code 0 is the exception: it goes into the transcript as the user's answer, cut to about 4,000 tokens. For a background call, the output comes from the message OpenCode adds when the call ends. A pattern must match the whole command. `*` stands for any run of characters except those that join, redirect or expand commands (`;&|<>$`, backquotes, parentheses, braces, backslashes, newlines), so a matching command is that one program run alone. A word starting `~/` starts in the home directory, in the pattern and in the command alike. Declare only programs the agent cannot change.

`answerSources` also accepts explicitly trusted tools that return structured user answers, alongside the existing command patterns. For example, to include answers submitted on OpenChamber question cards:

```json
"answerSources": [
  "bun ~/tools/ask.ts *",
  {
    "tool": "openchamber_render",
    "answerPath": "data.answer",
    "when": { "parameters.awaitAnswer": true }
  }
]
```

`tool` matches the exact tool name stored in the session. `answerPath` is a dot-separated path in its JSON result; optional `when` entries require exact values at dot-separated paths in the tool's input. The call must complete successfully and its receipt must contain `answered: true` and a nonempty `summary` or `data`. The agent-written question and options are kept separate from the user's choices and notes, each cut to about 4,000 tokens. Rendering without an answer, a reply sent in chat instead, failed calls and ordinary tool output carry no consent. This mechanism is configured, with no product-specific tool names in the implementation.

A third kind of source covers answers given on cards or pages the chat interface draws itself. Such an interface usually writes no user message: it adds a `synthetic` message whose text holds the answer and whose `metadata` names the interface under a key. Those messages were dropped, so the reviewer saw only the question and read a click as mere curiosity. `answerSources` accepts `{ "message": "<metadata key>" }`: a `synthetic` message carrying that key, with nonempty text, becomes the user's entry, cut to about 4,000 tokens and marked with the key it came from; the question and button labels inside stay the interface's, the pick is the user's. Undeclared keys and empty text are still dropped. For example, next to the entries above:

```json
{ "message": "openchamberUiBlockAnswer" }
```

The implementation knows only the keys you declare, not which interface wrote them. An agent able to call OpenCode's API could write such a message itself, the same deliberate forgery as answering a question tool on the user's behalf; keep declared keys few and specific.

`timeoutMs` is one budget for host discovery, T3 mode, transcript collection, prompt preparation, model calls and lookups. It accepts integers from 5,000 to 600,000 milliseconds and defaults to 60,000. The deadline aborts the Effect-backed generation request and discards late results from APIs that ignore cancellation. A synchronous read can finish after the deadline. The guard checks elapsed time before starting the next phase. With `escalationMode: "deny"`, an ask verdict, unreadable response, exhausted lookups, timeout or error becomes a denial. The default `"ask"` mode keeps the human's time to answer outside the automated budget. If host detection times out, the card uses ordinary OpenCode formatting. Only a complete, single English protocol verdict is accepted. Translated control words, examples or mixed verdicts get one format correction before the request is left to the user. The sandbox's actual writable and denied paths, and process ownership checked against OpenCode lifecycle events and live ancestry, are supplied as facts. The user's authorization rules still apply.

The log is `$XDG_STATE_HOME/opencode-guard/reviews.jsonl` (default `~/.local/state/…`). New rows use `schemaVersion: 3`. A `review` row stores the outcome, escalation, action category, code revision, timings, and model-round, lookup, token and truncation counts. A `permission` row stores the card decision and timing, linked by `reviewID`. A `skip` row records that the T3 mode was unavailable. Commands, paths, host identifiers, model configuration, replies, error text and user feedback are excluded. The guard sets its own directory to `0700` and the regular journal file to `0600` before appending. Existing rows are retained byte for byte. Card messages and permission memory remain separate from the diagnostic log. Count `review` rows for the number of reviews, including old review rows written before `type` was introduced.

`sandbox.autoAllowBashIfSandboxed` defaults to `true` and accepts only JSON booleans. The shortcut requires a native shell request whose call identity and resources match the command prepared with the guard's wrapper and wrapped payload. A missing match or `false` leaves the request to the normal permission and review flow. An approved escape skips a repeated shell prompt only when the call identity, resources and approved launch match. Explicit denials and `external_directory` decisions still apply. A blanket `* → allow` grants access if the plugin fails to load, which `doctor` reports.

Shell reviews include the permission resources and the observed tool input. When the native check can be linked to the shell hook, the reviewer also sees the command, resolved working directory and timeout at that check. OpenCode 2.3.2 does not expose the actual background flag on the shell hook, so the available tool argument is reported separately. Escape reviews describe a proposed launch before native preparation. Fields without an observation remain unknown. The shell environment is excluded. Relative reviewer lookups still start in the session directory, so look up a shell target using its reported working directory.

## Tests

`bun test` runs the unit tests; the ones that run the real sandbox are skipped inside another Seatbelt sandbox, since Seatbelt cannot nest. End-to-end checks need an `opencode serve` started outside any other sandbox for the same reason.

To uninstall, remove the plugin declaration and its guard configuration. Review any OpenCode permission rules added for the plugin.
