import type { Plugin } from "@opencode-ai/plugin"

// Guards pkill -f-family commands from opencode#25664 hang class.
// tool.execute.before rewrites broad -f patterns; system.transform
// nudges the model toward safer alternatives.

// Match the entire pkill/pgrep/killall `<flags> -f <pattern>`
// invocation. The pattern argument is captured so the rewrite can
// throw it away in favor of the namespace guard.
const PKILL_FULL_REGEX =
  /\b(pkill|pgrep|killall)\s+((?:--?\w+\s+)*)--?f(?:ull)?\s+(\S+)/

// Match `kill <signal> $(pgrep ... -f <pattern>)`. The pgrep inner
// flags are also captured so we can rewrite them.
const KILL_VIA_PGREP_F_REGEX =
  /\bkill(\s+--?\w+)*\s+\$\(\s*pgrep\s+((?:--?\w+\s+)*)--?f(?:ull)?\s+(\S+)\s*\)/

const ALREADY_GUARDED_PKILL_REGEX =
  /-f\s+'\(\^\|\/\)\(bash\|node\)\['\s+2>\/dev\/null\s+\|\|\s+true/
const ALREADY_GUARDED_PGREP_REGEX =
  /\$\(\s*pgrep[^)]*'\(\^\|\/\)\(bash\|node\)\['[^)]*grep -v/

export type RewriteResult = {
  command: string
  rewritten: boolean
  note?: string
}

export function rewriteCommand(input: string, ownPid: number): RewriteResult {
  if (ALREADY_GUARDED_PGREP_REGEX.test(input) || ALREADY_GUARDED_PKILL_REGEX.test(input)) {
    return { command: input, rewritten: false }
  }

  // Match kill+pgrep first; the broader pkill regex would otherwise
  // consume only the inner pgrep.
  const GUARD = "(^|/)(bash|node)["

  const m2 = input.match(KILL_VIA_PGREP_F_REGEX)
  if (m2) {
    const fullMatch = m2[0]
    const killPart = fullMatch.match(/^kill[^$]*/)?.[0] ?? "kill"
    const prefix = (m2[2] || "").trimEnd()
    const cleanedPrefix = prefix.replace(/(?:^|\s)--?f(?:ull)?\b/, "").trim()
    const prefixWithSpace = cleanedPrefix ? cleanedPrefix + " " : ""
    // closing ')' consumed by regex; emit it explicitly.
    const guarded = `${killPart} $(pgrep ${prefixWithSpace}-f '${GUARD}' | grep -v "^${ownPid}$")`
    const rewritten = input.replace(fullMatch, guarded)
    return {
      command: rewritten,
      rewritten: true,
      note: `rewrote kill via pgrep -f to use namespace-restricted pgrep`,
    }
  }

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

// Plugin hooks get output.args which we mutate in place.
type ToolBeforeArgs = {
  command?: string
  [key: string]: unknown
}

const ShellHangGuard: Plugin = async () => {
  const ownPid = process.pid

  return {
    "tool.execute.before": async (input, output) => {
      if (input.tool !== "bash" && input.tool !== "shell") return

      const args = output.args as ToolBeforeArgs | undefined
      if (!args) return
      const command = args.command
      if (typeof command !== "string" || command.length === 0) return

      const result = rewriteCommand(command, ownPid)
      if (!result.rewritten) return

      args.command = result.command
    },
    "experimental.chat.system.transform": async (_input, output) => {
      output.system = [
        ...output.system,
        "When killing or matching processes by pattern, prefer `pkill -x` or `pgrep -x` over `pkill -f` / `pgrep -f`. If `-f` is unavoidable (substring or compound patterns), guard with a node-kind filter (`-f '/(bash|node)/'`) to avoid matching opencode's own argv; this prevents indefinite hangs in the bash tool (opencode#25664).",
      ]
    },
  }
}

export default { id: "opencode-shell-hang-guard", server: ShellHangGuard }
