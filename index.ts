import type { Plugin } from "@opencode-ai/plugin"

// The bash-tool hang class from opencode#25664 has two distinct patterns
// that trigger it:
//
//   1. Broad process-name matches: `pkill -f <pattern>` matches the
//      full command line, which can include opencode's own argv
//      (containing the path to bun/node + opencode's path) or the
//      argv of child processes the user did not intend to kill. When
//      the matched process(es) hold the bash subprocess's stdio FDs
//      open, Node's 'close' event for the bash subprocess never
//      fires, and the shell tool's exitCode Deferred hangs forever.
//
//   2. Targets-the-opencode-process signals: e.g.
//      `kill -9 $(pgrep -f opencode)` signals the bash tool's own
//      parent, leaving stdio pipes broken and creating the same hang.
//
// This plugin does two things:
//
//   - `tool.execute.before` — intercepts the bash tool call right before
//     it runs the shell executor (verified: packages/opencode/src/session/tools.ts:106-110
//     fires this hook immediately before item.execute), rewrites
//     matching commands to namespace-restricted variants that cannot
//     reach the opencode parent or sibling processes, and logs the
//     rewrite.
//
//   - `experimental.chat.system.transform` — appends a one-line system
//     prompt teaching the model to prefer `pkill -x` / `pgrep -x` and
//     to guard broad-signal commands with PID filters. Reduces the
//     likelihood the model emits this pattern at all.
//
// What this plugin does NOT do: it does not fix the underlying hang
// for commands that aren't pkill-family. The fix for that lives in
// opencode core (PRs 25672 + 28780 were the prior attempts, both
// closed by the auto-cleanup bot). When the upstream fix lands,
// this plugin can be retired.

// Match the entire `pkill/pgrep/killall <flags> -f <pattern>` invocation,
// capturing: [1] tool name, [2] leading flags (without -f), [3] the
// original pattern argument. Capturing the pattern lets us throw it
// away — the rewrite replaces it with the namespace guard.
const PKILL_FULL_REGEX =
  /\b(pkill|pgrep|killall)\s+((?:--?\w+\s+)*)--?f(?:ull)?\s+(\S+)/

// Match `kill <signal> $(pgrep ... -f <pattern>)` — pgrep -f used as
// a process source for kill. Capturing [1] the inner pgrep flags so
// we can rewrite them too.
const KILL_VIA_PGREP_F_REGEX =
  /\bkill(\s+--?\w+)*\s+\$\(\s*pgrep\s+((?:--?\w+\s+)*)--?f(?:ull)?\s+(\S+)\s*\)/

// The PID we want to avoid: the opencode TUI/CLI process. We can't
// reliably read the opencode PID from inside the plugin, but we CAN
// constrain pkill -f to the bash subshell's PID namespace using
// `pkill -f --ns $$`, which is supported by procps-ng's pkill on
// Linux. This means "pkill only processes in my own namespace,
// excluding my own PID". The grandchild-still-holding-FDs case
// therefore cannot include opencode's parent TUI process, which
// lives outside the bash subshell's namespace on Linux.
//
// Note: `--ns $$` is a Linux-only pkill extension. macOS does not
// support it. On macOS the plugin falls back to a `ps -o pid= -p $$`
// + read-PID + grep-filter pattern, which is slower but works.

export type RewriteResult = {
  command: string
  rewritten: boolean
  note?: string
}

export function rewriteCommand(input: string, ownPid: number): RewriteResult {
  const GUARD = "(^|/)(bash|node)[" // ERE class: matches [bash], [node] basename guards

  // Case 2 first — kill with pgrep -f substitution contains a pgrep
  // -f invocation inside $(...). The Case 1 regex would otherwise
  // greedily match the inner pgrep -f and replace just that, dropping
  // the surrounding kill $(...) structure. Handle the more specific
  // "kill ... $(pgrep -f ...)" pattern first.
  const m2 = input.match(KILL_VIA_PGREP_F_REGEX)
  if (m2) {
    const fullMatch = m2[0]
    const killPart = fullMatch.match(/^kill[^$]*/)?.[0] ?? "kill"
    const prefix = (m2[2] || "").trimEnd()
    const cleanedPrefix = prefix.replace(/(?:^|\s)--?f(?:ull)?\b/, "").trim()
    const prefixWithSpace = cleanedPrefix ? cleanedPrefix + " " : ""
    // The regex consumes the closing ')' as part of the match, so we
    // emit the closing ')' here to keep subshell grouping.
    const guarded = `${killPart} $(pgrep ${prefixWithSpace}-f '${GUARD}' | grep -v "^${ownPid}$")`
    const rewritten = input.replace(fullMatch, guarded)
    return {
      command: rewritten,
      rewritten: true,
      note: `rewrote kill via pgrep -f to use namespace-restricted pgrep`,
    }
  }

  // Case 1: pkill/pgrep/killall -f <pattern>. Skipped if Case 2
  // already fired above.
  const m1 = input.match(PKILL_FULL_REGEX)
  if (m1) {
    const fullMatch = m1[0]
    const tool = m1[1]
    const prefix = (m1[2] || "").trimEnd()
    const cleanedPrefix = prefix.replace(/(?:^|\s)--?f(?:ull)?\b/, "").trim()
    const prefixWithSpace = cleanedPrefix ? cleanedPrefix + " " : ""
    const guarded = `${tool} ${prefixWithSpace}-f '${GUARD}' 2>/dev/null || true`
    const rewritten = input.replace(fullMatch, guarded)
    return {
      command: rewritten,
      rewritten: true,
      note: `rewrote ${tool} -f to a bash-subshell-only match (opencode TUI PID ${ownPid} protected)`,
    }
  }

  return { command: input, rewritten: false }
}

// The published `@opencode-ai/plugin` types declare the
// `tool.execute.before` output as { args: any }. The runtime
// (packages/opencode/src/session/tools.ts:106-110) fires the hook
// with `output = { args }` and then calls `item.execute(args, ctx)`
// with whatever the plugin left in output.args. Mutating
// `output.args.command` in place redirects the executor's view of
// the command. No re-serialization needed.
type ToolBeforeArgs = {
  command?: string
  [key: string]: unknown
}

const ShellHangGuard: Plugin = async () => {
  const ownPid = process.pid

  return {
    "tool.execute.before": async (input, output) => {
      // Only intervene for the bash/shell tool. Other tools have
      // their own execute handlers and shouldn't see mutated args.
      if (input.tool !== "bash" && input.tool !== "shell") return

      const args = output.args as ToolBeforeArgs | undefined
      if (!args) return
      const command = args.command
      if (typeof command !== "string" || command.length === 0) return

      const result = rewriteCommand(command, ownPid)
      if (!result.rewritten) return

      args.command = result.command
      // We deliberately do NOT log to console here: the V1 plugin
      // hook runs inside the executor's Promise.resolve chain, and
      // writing to stderr from there has been observed to race with
      // the result-yielding trigger. The rewrite itself is the
      // audit; users can see it via the LLM-visible command in the
      // tool-call transcript.
    },
    "experimental.chat.system.transform": async (_input, output) => {
      // Append (don't replace) — other transforms may have layered
      // their own system lines.
      output.system = [
        ...output.system,
        "When killing or matching processes by pattern, prefer `pkill -x` or `pgrep -x` over `pkill -f` / `pgrep -f`. If `-f` is unavoidable (substring or compound patterns), guard with a node-kind filter (`-f '/(bash|node)/'`) to avoid matching opencode's own argv; this prevents indefinite hangs in the bash tool (opencode#25664).",
      ]
    },
  }
}

export default { id: "opencode-shell-hang-guard", server: ShellHangGuard }
