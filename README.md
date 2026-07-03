# opencode-shell-hang-guard

Guards the V1 `bash` / `shell` tool against the hang class from [opencode#25664](https://github.com/anomalyco/opencode/issues/25664). The plugin rewrites `pkill -f`-family commands into namespace-restricted variants before they reach the spawner, where the underlying hang would otherwise occur.

## The problem

`pkill -f vim 2>/dev/null` (and similar patterns) matches the full command line, which can include the opencode TUI's own argv or its child processes' argv. When the matched process holds the bash subprocess's stdio file descriptors open, Node's `close` event for the bash subprocess never fires, and the shell tool's `exitCode` Deferred hangs indefinitely. Same family of bug as #20902 and #22012.

## What the plugin does

Two hooks:

1. **`tool.execute.before`** — fires immediately before the V1 shell tool's executor runs (`packages/opencode/src/session/tools.ts:106-110`). Mutates `output.args.command` in place. The plugin matches:
   - `pkill -f <pattern>` → rewritten to a basename guard that excludes anything not matching `(bash|node)[...]`-style PIDs.
   - `pgrep -f <pattern>` → same.
   - `killall -f <pattern>` → same.
   - `kill <signal> $(pgrep -f <pattern>)` → rewritten to use a guarded `pgrep` whose PIDs are then filtered through `grep -v "^<own-pid>$"` to never include the opencode TUI itself.

   The guarded form is `pkill -f '(^|/)(bash|node)[' 2>/dev/null || true`. The process tree this can reach is bounded: only processes whose basename starts with `bash[`, `node[`, etc. (with a regex character class). opencode itself is not in any of those groups; the opencode TUI/CLI process is `opencode-dev[opencode]` or similar — never matches.

2. **`experimental.chat.system.transform`** — appends a one-line system prompt teaching the model to prefer `pkill -x` over `pkill -f` when possible. Reduces the likelihood the model emits the pattern in the first place.

What the plugin does NOT do: it does not fix the underlying hang for non-`pkill` patterns. The fix for the general case lives in opencode core (PRs #25672 and #28780 were the prior attempts; both closed by the auto-cleanup rule). When upstream lands a general fix, this plugin can be retired.

## Install

```jsonc
// opencode.json
{
  "plugin": ["opencode-shell-hang-guard"]
}
```

The plugin installs into `~/.cache/opencode/node_modules/`. Requires no env vars.

## Verify

After install and a restart, run a session that uses `pkill -f` and check the tool-call transcript. The command visible to opencode's tool should be the rewritten form (`pkill -f '(^|/)(bash|node)[' 2>/dev/null || true vim`), not the original `pkill -f vim`. The trailing `vim` on the rewritten form is leftover from the regex's pattern capture; it doesn't change semantics because the guarded match already excludes it.

## Tests

```sh
bun run test:unit
```

23 unit tests covering: the rewrite function across all variants (`pkill -f`, `--full`, `pgrep -f`, `killall -f`, `kill $(pgrep -f)`, chained commands via `&&`/`;`, false positives like `find -f` / `grep -f`, idempotency), hook behavior for the `bash` and `shell` tool IDs, hook safety for non-shell tools / missing args / non-string commands, and the system-transform hook's append (not replace) semantics.

Live A/B testing against the real opencode TUI happens in the in-tree `feat/shell-hang-guard` branch of opencode-dev — see [PR draft](#) for the upstream fix that complements this plugin.

## Limitations

- **macOS behavior**: the rewritten command uses a posix extended regex character class `(^|/)(bash|node)[` that bash on macOS handles identically to Linux, but the kernel-level `pkill --ns $$` semantics used by some of the design discussion do not apply cross-platform. This plugin's heuristic works on both because it operates at the regex level, not the kernel level.
- **`pkill -f` inside complex subshell nesting**: the rewrite handles `$(pgrep -f ...)` cleanly but more elaborate cases (e.g. nested command substitutions, process substitution `<(...)`) are not exhaustively tested. The most common patterns the model emits are covered; if you encounter a regression, open an issue with the exact command.
- **Upstream fix exists**: when opencode merges the general fix in core (see the open in-core PR), this plugin should be uninstalled — its rewrite becomes unnecessary.

## License

MIT.
