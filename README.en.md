# opencode-guard

[Документация на русском](README.md) · [Parameters and examples](#configure-opencode-guardjson)

opencode-guard runs OpenCode’s direct `shell` tool under macOS Seatbelt, checks file targets for `edit`, `write` and `patch`, and optionally submits permission requests to a review model. The tested host is OpenCode 2.3.2 with `experimental.full_codemode` disabled. The minimum host version is 2.3.2. The build pins `@anthropic-ai/sandbox-runtime` to 0.0.78.

## Install through OpenCode

Install the prebuilt package from stable GitHub tags using OpenCode’s native Git package support. An npm registry publication is optional.

```sh
opencode plugin add 'github:vvadik/opencode-guard#semver:*'
opencode plugin list
```

`add` installs the package dependencies and registers its source in `plugins`. The following host settings belong in `opencode.json` or `opencode.jsonc`. Keep any other plugin declarations and permission rules.

```json
{
  "plugins": ["github:vvadik/opencode-guard#semver:*"],
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "edit", "resource": "*", "effect": "ask" }
  ],
  "experimental": { "full_codemode": false }
}
```

For a first run, create `opencode-guard.json` in the OpenCode configuration directory:

```json
{
  "sandbox": { "network": { "allowedDomains": [] } },
  "autoReview": { "enabled": false }
}
```

```sh
opencode plugin check 'github:vvadik/opencode-guard#semver:*'
opencode plugin update 'github:vvadik/opencode-guard#semver:*'
```

`#semver:*` selects the highest stable Git tag by semantic version. OpenCode compares Git revisions and installs the update on request. Untagged changes to `main` do not advance this source. This route installs from the Git tree and uses OpenCode’s own updater.

## Install a release archive

Download the built package and its checksum from the same stable release. Run the following in an empty directory with Node.js, npm and the GitHub CLI installed. [GitHub Releases](https://github.com/vvadik/opencode-guard/releases)

```sh
tag=$(gh release view --repo vvadik/opencode-guard --json tagName --jq .tagName)
archive="opencode-guard-${tag#v}.tgz"
gh release download "$tag" --repo vvadik/opencode-guard --pattern "$archive" --pattern SHA256SUMS
shasum -a 256 -c SHA256SUMS &&
  npm install --prefix "$HOME/.local/share/opencode-guard-releases/$tag" \
    --ignore-scripts --no-audit --no-fund "./$archive"
realpath "$HOME/.local/share/opencode-guard-releases/$tag/node_modules/opencode-guard"
```

Use the printed absolute path as the guard entry in the host’s `plugins` array. Keep other plugin declarations.

```sh
guard="$HOME/.local/share/opencode-guard-releases/$tag/node_modules/opencode-guard/dist/cli.js"
node "$guard" init
node "$guard" doctor --json
opencode plugin list
```

`init` creates `opencode-guard.json` with a closed network policy and auto review disabled. Replacing an existing file requires `--force`. The guard reads settings from `OPENCODE_CONFIG_DIR`, then `$XDG_CONFIG_HOME/opencode`, defaulting to `~/.config/opencode`.

## Plugin updates

OpenCode 2.3.2 checks package plugins for updates on activation and periodically while running. Use `opencode plugin check <target>` to check an npm or Git package and `opencode plugin update <target>` to install its update. A local package directory is loaded as a local plugin. To update a release installation, install the new verified archive in a separate directory and replace its path in `plugins`. Keep the previous directory for rollback.

## Configure `opencode-guard.json`

The plugin reads settings when handling requests. Shell calls require a `sandbox` section. An empty object `{}` uses the defaults. The `autoReview` section is optional. Configure the host’s `plugins`, `permissions` and `experimental` separately in `opencode.json(c)`.

### `sandbox`

For lists, `[]` means no user entries. The guard also applies built-in allowances and mandatory protections as described under Shell and filesystem policy.

| Field | Type | Default | Effect |
|---|---|---|---|
| `autoAllowBashIfSandboxed` | `boolean` | `true` | With `true`, a verified Seatbelt launch can clear a native `shell → ask` without a card or model call. `false` leaves the decision to OpenCode’s rules. |
| `autoAllowEditInWritablePaths` | `boolean` | `false` | With `true`, a file `ask` can be approved when every verified target is writable. A protected target blocks the entire call. |
| `filesystem.allowWrite` | `string[]` | `[]` | Extra shell write paths. The session directory is added automatically. The optional file-edit shortcut uses this list too. |
| `filesystem.denyWrite` | `string[]` | `[]` | Blocks shell writes inside allowed regions. Takes precedence over `allowWrite` and excludes targets from the writable-path edit shortcut. |
| `filesystem.denyRead` | `string[]` | `[]` | Restricts reads by the shell and reviewer. Accepts paths and globs. Relative rules start at the OpenCode process working directory. |
| `filesystem.allowRead` | `string[]` | `[]` | Reopens paths for the shell within a `denyRead` region. The reviewer still applies `denyRead` to its own file reads and edit previews. |
| `network.allowedDomains` | `string[]` | `[]` | Managed proxy destinations, e.g. `registry.npmjs.org:443`. An empty list closes external access. Patterns such as `*.example.org` are supported. |
| `network.deniedDomains` | `string[]` | `[]` | Blocks matching destinations even if allowlisted, e.g. `admin.example.org` within `*.example.org`. |
| `network.unrestricted` | `boolean` | `false` | `true` allows direct external network access. Omit both domain lists in this mode, including empty lists. |
| `network.allowUnixSockets` | `string[]` | `[]` | Unix socket paths the process may access on macOS. Use this to permit a specific local service. |
| `network.allowAllUnixSockets` | `boolean` | `false` | Allows access to all Unix sockets. Use `allowUnixSockets` to select individual sockets. |
| `network.allowLocalBinding` | `boolean` | `false` | Allows the process to bind a local listening port, e.g. for a development server. |
| `allowPty` | `boolean` | `false` | Allows sandboxed commands to use pseudo-terminals on macOS. |
| `credentials.files` | `object[]` | `[]` | Credential files. Each entry specifies `path` and `mode` (`deny` or `mask`). The reviewer withholds original contents in both modes. |

### `autoReview`

| Field | Type | Default | Effect |
|---|---|---|---|
| `enabled` | `boolean` | `false` | `true` enables the model for outstanding `ask` requests. `false` or omission leaves prompts to OpenCode. The string `"true"` is invalid. |
| `model` | `string` | — | Required when enabled. An available OpenCode model specified as `provider/model`. |
| `variant` | `string` | — | Variant name for the selected model. Omit it to use the model’s default. |
| `policy` | `string[]` | — | Required when enabled. Supply at least one line of decision policy. The reviewer receives the lines in order. |
| `escalationMode` | `string` | `"ask"` | `ask` opens a card for an undecided result, error or timeout. `deny` refuses it without a card. An explicit model `allow` permits the action in either mode. |
| `timeoutMs` | `integer` | `60000` | Total automated decision budget in milliseconds, from `5000` to `600000`. Time spent waiting for a human card response is separate. |
| `answerSources` | `array` | `[]` | Additional user-answer sources: a shell command pattern, a `tool` and `answerPath` object with optional `when`, or a `message` object naming a UI metadata key. |

### Build with npm registry and cache access

Commands may contact npm over HTTPS and write to the build cache. The `reference` subdirectory is read-only for the shell. Edits in the writable part of the cache can proceed without a card. In `~/work/example` the read rules cover `.env` and `.env.*` in the project and its subdirectories. Replace this path with your project directory.

```json
{
  "sandbox": {
    "network": {
      "allowedDomains": ["registry.npmjs.org:443"]
    },
    "filesystem": {
      "allowWrite": ["~/Library/Caches/project-build"],
      "denyWrite": ["~/Library/Caches/project-build/reference"],
      "denyRead": [
        "~/work/example/**/.env",
        "~/work/example/**/.env.*"
      ]
    },
    "autoAllowEditInWritablePaths": true
  }
}
```

### Review in an unattended session

Replace `provider/model` with a model from `opencode models`. With a native `shell → ask` rule, ordinary sandboxed commands also go to review. External networking is closed for the shell. A request for confirmation or a timeout after 30 seconds denies the action.

```json
{
  "sandbox": {
    "autoAllowBashIfSandboxed": false,
    "network": {
      "allowedDomains": []
    }
  },
  "autoReview": {
    "enabled": true,
    "model": "provider/model",
    "policy": [
      "Allow read-only inspection of the project.",
      "Ask for confirmation before modifying files outside the workspace."
    ],
    "escalationMode": "deny",
    "timeoutMs": 30000
  }
}
```

### User answers from a tool card

Add this field to a configured `autoReview` section if you use the named tool. The guard checks the tool name, the `when` condition and the answered receipt at `answerPath`. Merely rendering the card supplies no consent.

```json
{
  "answerSources": [
    {
      "tool": "openchamber_render",
      "answerPath": "data.answer",
      "when": {
        "parameters.awaitAnswer": true
      }
    }
  ]
}
```

## Shell and filesystem policy

- **Direct shell.** The guard selects `bin/sandboxed-shell` and passes a wrapped command in the environment. `autoAllowBashIfSandboxed` defaults to `true`. An automatic allow requires a matching native permission request, linked tool call, resources, wrapper and command payload. A native `deny` still denies. Invalid sandbox settings or a failure to prepare the sandbox block the original command.
- **Escape.** `unsandboxed: true` requires a nonempty `explanation` and a separate permission decision before the command runs outside Seatbelt. Approval is one-time and bound to the command, physical working directory and launch parameters. The caller is instructed to request escape after a relevant sandbox failure. The code does not require evidence of a previous failure.
- **Write scope.** The session directory and `filesystem.allowWrite` define the writable workspace and extra paths. `denyWrite` and mandatory protections apply. Runtime exceptions include system devices and scratch space under `/tmp/claude`. Writes to `~/.npm/_logs` or `~/.claude/debug` require explicit coverage. Read rules are independent.
- **Network.** Omitted `network.allowedDomains` is equivalent to `[]`. Direct external connections are blocked in restricted mode. The managed proxy permits allowlisted domains, with `deniedDomains` taking precedence. Explicit `network.unrestricted: true` requires omitting both lists. Unix sockets and local binding have separate controls.
- **File tools.** Protected or ambiguous destinations deny the whole operation, including when OpenCode initially allowed it. Paths include standard project and global OpenCode configuration sources, both global plugin directory names, and existing physical targets of supported config symlinks. Bound patches check all affected paths and both ends of a move. `autoAllowEditInWritablePaths` defaults to `false`. When enabled, it can allow a native `ask` if every verified target is writable.
- **Timing.** File tools run in the host process outside Seatbelt. The guard rechecks identities after model review or a guard-managed card. The host subsequently opens paths to perform its mutations. A replacement after that last check or during a native OpenCode card is outside this guarantee.
- **Denials.** For foreground shell results, the guard associates Seatbelt log records with the command and can append a `<sandbox_violations>` block. The absence of a log entry does not prove that the OS allowed every operation.

## Automatic permission review

`enabled` accepts a JSON boolean. An omitted value or `false` leaves native prompts in place. For an enabled reviewer, `allow` permits the action and `deny` blocks it. A model `ask`, error, timeout, exhausted lookup budget or persistently malformed response follows `escalationMode`. Its default `ask` displays a card; `deny` refuses locally. The first malformed response allows one format repair. The optional `variant` selects a model variant.

The reviewer receives the configured policy, bounded session context, available runtime facts and action details. Verified personal instructions are distinguished from project files. Delegated prompts are task context; a model’s explanation is not human consent. OpenCode does not expose the effective background flag in a native shell hook. The observed argument and native invocation are labelled separately. For directory access and delegation, the reviewer receives the originating tool and relevant input when the call can be linked.

File lookups and automatic `AGENTS.md` collection apply the configured read restrictions, including credential files in `deny` or `mask` mode. A bound edit preview is shared only when all targets are verified and readable. For a withheld preview, the configured local escalation applies. An `Always allow` receipt records session-scoped approval. Later review of an edit receipt receives the action and target references; the stored diff and card text are withheld. If an independent source cannot establish the same task and effects, fresh approval is required.

The default automated decision budget is 60 seconds (`timeoutMs` range 5,000–600,000). The human response to a card is outside this budget. T3 Code delegates to auto review only in Auto mode. The `answerSources` setting can identify a trusted shell command, a structured tool answer or a synthetic UI response. The configuration determines which sources can supply a user answer.

The journal uses `$XDG_STATE_HOME/opencode-guard/reviews.jsonl` or `~/.local/state/opencode-guard/reviews.jsonl`. Schema v3 records decisions, timings and diagnostic counts, omitting commands, paths, model replies and card text. The directory mode is `0700` and the file mode is `0600`.

## Development and diagnostics

- Run `npm install` and `npm run build:dist` for a source installation and point `plugins` at the checkout. The build embeds a patched sandbox-runtime manager and includes its upstream license.
- Run `npm run typecheck` and `npm test`. Tests with real Seatbelt require running outside an enclosing Seatbelt sandbox.
- `doctor [--json]` checks the host version, guard settings, wrapper, Seatbelt startup and static global/project permissions in load order. It reports the limits of offline coverage. `--check-model` invokes model discovery and `--audit` adds a dependency audit.
- `audit --self --prod --level high --json` operates on a lockfile. Exit codes are `0` for below-threshold results, `1` for findings at or above the threshold and `2` when the audit could not be performed.
- To remove the guard, remove its declaration from `plugins` and review the remaining host permission rules.

## Cutting a release tag

Set the package version, run `npm run check` and inspect `npm pack --dry-run`. Commit the matching `dist/`, executable `bin/sandboxed-shell`, runtime license and both READMEs. Build explicitly with `npm run build:dist`. Keep the root manifest free of npm install and preparation hooks, including `scripts.build`, for native Git installation.

Tag the verified commit `vMAJOR.MINOR.PATCH` matching the package version. The native client sees stable tags as soon as they are pushed and does not query the GitHub Release status. Attach `opencode-guard-<version>.tgz` and `SHA256SUMS` to the GitHub Release for archive installations.
