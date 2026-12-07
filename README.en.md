# opencode-guard

[Документация на русском](README.md)

opencode-guard runs OpenCode’s direct `shell` tool under macOS Seatbelt, checks file targets for `edit`, `write` and `patch`, and optionally submits permission requests to a review model. The tested host is OpenCode 2.3.2 with `experimental.full_codemode` disabled. The minimum host version is 2.3.2. The build pins `@anthropic-ai/sandbox-runtime` to 0.0.78.

## Install through OpenCode

Starting with **v0.1.1**, install the prebuilt package from stable GitHub tags using OpenCode’s native Git package support. An npm registry publication is optional.

```sh
opencode plugin add 'github:vvadik/opencode-guard#semver:*'
opencode plugin list
```

The host installs the dependencies and registers the source in the global `plugins` list. Keep one guard declaration when switching from an earlier installation. Configure native `shell` and `edit` permissions and `experimental.full_codemode` as in the example below. For a first run, create `opencode-guard.json` in the OpenCode config directory:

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

**v0.1.0 compatibility.** Until the first fixed tag is published, use `github:vvadik/opencode-guard#dist` in the same commands or install the release archive below. The `v0.1.0` source tag contains an npm build script that triggers Git dependency preparation and fails with OpenCode 2.3.2. The `#dist` source tracks the branch tip independently of release tags.

## Install a release archive

Download the built package and its checksum from the same stable release. Run the following in an empty directory with Node.js, npm and the GitHub CLI installed. [GitHub Releases](https://github.com/vvadik/opencode-guard/releases)

```sh
tag=v0.1.0
archive="opencode-guard-${tag#v}.tgz"
gh release download "$tag" --repo vvadik/opencode-guard --pattern "$archive" --pattern SHA256SUMS
shasum -a 256 -c SHA256SUMS &&
  npm install --prefix "$HOME/.local/share/opencode-guard-releases/$tag" \
    --ignore-scripts --no-audit --no-fund "./$archive"
```

Add the absolute package directory to the existing `plugins` array in `opencode.json` or `opencode.jsonc`. The directory contains the server entrypoint, TUI and shell launcher. Preserve other plugin declarations and permission rules. Explicit `ask` rules leave the host in a position to prompt if the guard fails to load.

```json
{
  "plugins": ["/Users/USERNAME/.local/share/opencode-guard-releases/v0.1.0/node_modules/opencode-guard"],
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "edit", "resource": "*", "effect": "ask" }
  ],
  "experimental": { "full_codemode": false }
}
```

```sh
guard="$HOME/.local/share/opencode-guard-releases/v0.1.0/node_modules/opencode-guard/dist/cli.js"
node "$guard" init
node "$guard" doctor --json
opencode plugin list
```

`init` creates `opencode-guard.json` with a closed network policy and auto review disabled. Replacing an existing file requires `--force`. The guard reads settings from `OPENCODE_CONFIG_DIR`, then `$XDG_CONFIG_HOME/opencode`, defaulting to `~/.config/opencode`.

## Plugin updates

OpenCode 2.3.2 checks package plugins for updates on activation and periodically while running. Use `opencode plugin check <target>` to check an npm or Git package and `opencode plugin update <target>` to install its update. A local package directory is loaded as a local plugin. To update a release installation, install the new verified archive in a separate directory and replace its path in `plugins`. Keep the previous directory for rollback.

On machines with the separately installed `opencode-guard-update` helper, `opencode-guard-update --check` checks GitHub’s latest stable Release and `opencode-guard-update` verifies the archive, installs it and switches the configured path. The helper is separate from the plugin distribution.

## Shell and filesystem policy

- **Direct shell.** The guard selects `bin/sandboxed-shell` and passes a wrapped command in the environment. `autoAllowBashIfSandboxed` defaults to `true`. An automatic allow requires a matching native permission request, linked tool call, resources, wrapper and command payload. A native `deny` still denies. Invalid sandbox settings or a failure to prepare the sandbox block the original command.
- **Escape.** `unsandboxed: true` requires a nonempty `explanation` and a separate permission decision before the command runs outside Seatbelt. Approval is one-time and bound to the command, physical working directory and launch parameters. The caller is instructed to request escape after a relevant sandbox failure. The code does not require evidence of a previous failure.
- **Write scope.** The session directory and `filesystem.allowWrite` define the writable workspace and extra paths. `denyWrite` and mandatory protections apply. Runtime exceptions include system devices and scratch space under `/tmp/claude`. Writes to `~/.npm/_logs` or `~/.claude/debug` require explicit coverage. Read rules are independent.
- **Network.** Omitted `network.allowedDomains` is equivalent to `[]`. Direct external connections are blocked in restricted mode. The managed proxy permits allowlisted domains, with `deniedDomains` taking precedence. Explicit `network.unrestricted: true` requires omitting both lists. Unix sockets and local binding have separate controls.
- **File tools.** Protected or ambiguous destinations deny the whole operation, including when OpenCode initially allowed it. Paths include standard project and global OpenCode configuration sources, both global plugin directory names, and existing physical targets of supported config symlinks. Bound patches check all affected paths and both ends of a move. `autoAllowEditInWritablePaths` defaults to `false`. When enabled, it can allow a native `ask` if every verified target is writable.
- **Timing.** File tools run in the host process outside Seatbelt. The guard rechecks identities after model review or a guard-managed card. The host subsequently opens paths to perform its mutations. A replacement after that last check or during a native OpenCode card is outside this guarantee.
- **Denials.** For foreground shell results, the guard associates Seatbelt log records with the command and can append a `<sandbox_violations>` block. The absence of a log entry does not prove that the OS allowed every operation.

## Automatic permission review

Enable review in `opencode-guard.json` with a configured model and a nonempty policy.

```json
{
  "sandbox": { "network": { "allowedDomains": [] } },
  "autoReview": {
    "enabled": true,
    "model": "provider/model",
    "policy": ["Require separate user approval before publishing changes."],
    "escalationMode": "ask",
    "timeoutMs": 60000
  }
}
```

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

Set the package version, run `npm run check` and inspect `npm pack --dry-run`. Commit the matching `dist/`, executable `bin/sandboxed-shell`, runtime license and both READMEs. Build explicitly with `npm run build:dist`. Adding a root `scripts.build`, install or preparation hook makes OpenCode 2.3.2 attempt Git dependency preparation again.

Tag the verified commit `vMAJOR.MINOR.PATCH` matching the package version. The native client sees stable tags as soon as they are pushed and does not query the GitHub Release status. Attach `opencode-guard-<version>.tgz` and `SHA256SUMS` to the GitHub Release for archive installations.
