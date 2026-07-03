# opencode-shell-hang-guard

Guards the V1 `bash` / `shell` tool against the hang class from [opencode#25664](https://github.com/anomalyco/opencode/issues/25664). Rewrites `pkill -f`-family commands into namespace-restricted variants before they reach the spawner, and appends a system prompt nudging the model toward `pkill -x`.

## Install

```jsonc
// opencode.json
{
  "plugin": ["opencode-shell-hang-guard"]
}
```

Installs into `~/.cache/opencode/node_modules/`.

## Verify

After install and restart, run a session using `pkill -f`. The tool-call transcript should show the rewritten form (`pkill -f '(^|/)(bash|node)['`) instead of the original `pkill -f <pattern>`.

## Tests

```sh
bun test test/unit.test.ts
```

## Limitations

- **macOS**: the regex-level guard works on both platforms, but kernel-level `pkill --ns $$` is Linux-only.
- **Complex subshell nesting**: `$(pgrep -f ...)` is handled; nested command substitutions and process substitution are not exhaustively tested. Open an issue if you hit a regression.
- **Upstream fix**: when opencode merges a general fix in core, this plugin can be retired.

## License

MIT.
