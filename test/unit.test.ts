import { test, expect, describe, beforeAll } from "bun:test"
import pluginModule from "../index"
import { rewriteCommand } from "../index"

if (typeof pluginModule.server !== "function") {
  throw new Error("Default export must expose a `server` function (v1 plugin shape)")
}

const plugin = await pluginModule.server({} as any, {})

beforeAll(() => {
  if (!plugin || typeof plugin !== "object") {
    throw new Error("Plugin must return a hooks object")
  }
  if (typeof plugin["tool.execute.before"] !== "function") {
    throw new Error("Plugin must expose a tool.execute.before hook")
  }
  if (typeof plugin["experimental.chat.system.transform"] !== "function") {
    throw new Error("Plugin must expose an experimental.chat.system.transform hook")
  }
})

const OWN_PID = 4242

describe("rewriteCommand", () => {
  test("rewrites pkill -f into a node-kind-guard variant", () => {
    const r = rewriteCommand("pkill -f vim 2>/dev/null; echo killed", OWN_PID)
    expect(r.rewritten).toBe(true)
    expect(r.command).toContain("pkill")
    expect(r.command).toMatch(/-f\s+'\(\^\|\/\)(\(bash\|node\))/i)
    expect(r.command).not.toMatch(/-f vim/)
    expect(r.command).toContain("echo killed")
  })

  test("rewrites pkill --full into a node-kind-guard variant", () => {
    const r = rewriteCommand("pkill --full vim 2>/dev/null", OWN_PID)
    expect(r.rewritten).toBe(true)
    expect(r.command).toContain("pkill")
    expect(r.command).not.toMatch(/--full\b/)
  })

  test("rewrites pgrep -f similarly", () => {
    const r = rewriteCommand("pgrep -f node-server", OWN_PID)
    expect(r.rewritten).toBe(true)
    expect(r.command).toContain("pgrep")
  })

  test("rewrites killall -f similarly", () => {
    const r = rewriteCommand("killall -f java", OWN_PID)
    expect(r.rewritten).toBe(true)
    expect(r.command).toContain("killall")
  })

  test("leaves pkill -x untouched", () => {
    const r = rewriteCommand("pkill -x vim", OWN_PID)
    expect(r.rewritten).toBe(false)
    expect(r.command).toBe("pkill -x vim")
  })

  test("leaves bare pkill (no flag) untouched", () => {
    const r = rewriteCommand("pkill vim", OWN_PID)
    expect(r.rewritten).toBe(false)
    expect(r.command).toBe("pkill vim")
  })

  test("leaves kill (no pgrep) untouched", () => {
    const r = rewriteCommand("kill -9 12345", OWN_PID)
    expect(r.rewritten).toBe(false)
    expect(r.command).toBe("kill -9 12345")
  })

  test("rewrites `kill -9 $(pgrep -f foo)` into namespace-restricted kill", () => {
    const r = rewriteCommand('kill -9 $(pgrep -f node-server)', OWN_PID)
    expect(r.rewritten).toBe(true)
    expect(r.command).toContain("pgrep")
    expect(r.command).not.toContain("pgrep -f node-server")
    expect(r.command).toMatch(/\$\(pgrep\s+-f\s+'\(\^\|\/\)/)
  })

  test("rewrites pkill -9 -f (signal + match combined)", () => {
    const r = rewriteCommand("pkill -9 -f node-server", OWN_PID)
    expect(r.rewritten).toBe(true)
    expect(r.command).toMatch(/pkill\s+-9\s+-f/)
  })

  test("does not rewrite `find -f` (false positive guard)", () => {
    const r = rewriteCommand("find . -f '*.log'", OWN_PID)
    expect(r.rewritten).toBe(false)
  })

  test("does not rewrite grep -f (false positive guard)", () => {
    const r = rewriteCommand("grep -f patterns.txt file.txt", OWN_PID)
    expect(r.rewritten).toBe(false)
  })

  test("handles chained commands — only rewrites the matching segment", () => {
    const r = rewriteCommand("echo before && pkill -f node-server && echo after", OWN_PID)
    expect(r.rewritten).toBe(true)
    expect(r.command).toMatch(/^echo before/)
    expect(r.command).toMatch(/&& echo after$/)
  })

  test("rewrites a piped pgrep chain", () => {
    const r = rewriteCommand("ps aux | grep node | pkill -f pattern", OWN_PID)
    expect(r.rewritten).toBe(true)
  })

  test("returns note explaining the rewrite", () => {
    const r = rewriteCommand("pkill -f node-server", OWN_PID)
    expect(r.note).toMatch(/opencode TUI PID .* protected/)
  })

  test("rewrite is structure-preserving on the pattern argument", () => {
    const once = rewriteCommand("pkill -f node-server", OWN_PID)
    expect(once.rewritten).toBe(true)
    expect(once.command).toContain("'")
    expect(once.command).not.toMatch(/-f node-server/)

    const twice = rewriteCommand(once.command, OWN_PID)
    expect(twice.rewritten).toBe(false)
    expect(twice.command).toBe(once.command)
  })

  test("already-guarded pkill -f input is a no-op on re-application", () => {
    const guarded = "pkill -f '(^|/)(bash|node)[' 2>/dev/null || true vim"
    const r = rewriteCommand(guarded, OWN_PID)
    expect(r.rewritten).toBe(false)
    expect(r.command).toBe(guarded)
  })
})

describe("tool.execute.before hook", () => {
  test("mutates output.args.command for bash tool", async () => {
    const output: any = {
      args: { command: "pkill -f node-server 2>/dev/null; echo done" },
    }
    await plugin["tool.execute.before"]!(
      { tool: "bash", sessionID: "ses_test" as any, callID: "call_test" as any },
      output,
    )
    expect(output.args.command).not.toMatch(/pkill -f node-server/)
    expect(output.args.command).toMatch(/pkill/)
  })

  test("mutates output.args.command for shell tool (alias)", async () => {
    const output: any = {
      args: { command: "pkill -f java" },
    }
    await plugin["tool.execute.before"]!(
      { tool: "shell", sessionID: "ses_test" as any, callID: "call_test" as any },
      output,
    )
    expect(output.args.command).not.toMatch(/pkill -f java/)
  })

  test("does NOT mutate for non-shell tools", async () => {
    const output: any = {
      args: { command: "pkill -f node-server" },
    }
    await plugin["tool.execute.before"]!(
      { tool: "read", sessionID: "ses_test" as any, callID: "call_test" as any },
      output,
    )
    expect(output.args.command).toBe("pkill -f node-server")
  })

  test("leaves non-matching commands untouched", async () => {
    const output: any = {
      args: { command: "echo hello && pkill -x vim" },
    }
    await plugin["tool.execute.before"]!(
      { tool: "bash", sessionID: "ses_test" as any, callID: "call_test" as any },
      output,
    )
    expect(output.args.command).toBe("echo hello && pkill -x vim")
  })

  test("handles non-string command gracefully", async () => {
    const output: any = { args: { command: 123 } }
    await plugin["tool.execute.before"]!(
      { tool: "bash", sessionID: "ses_test" as any, callID: "call_test" as any },
      output,
    )
    expect(output.args.command).toBe(123)
  })

  test("handles missing args gracefully", async () => {
    const output: any = { args: undefined }
    await plugin["tool.execute.before"]!(
      { tool: "bash", sessionID: "ses_test" as any, callID: "call_test" as any },
      output,
    )
  })
})

describe("experimental.chat.system.transform hook", () => {
  test("appends (does not replace) the existing system lines", async () => {
    const output: any = { system: ["existing line"] }
    await plugin["experimental.chat.system.transform"]!(
      { model: {} as any },
      output,
    )
    expect(output.system).toHaveLength(2)
    expect(output.system[0]).toBe("existing line")
    expect(output.system[1]).toMatch(/pkill -x/)
  })

  test("handles empty initial system", async () => {
    const output: any = { system: [] }
    await plugin["experimental.chat.system.transform"]!(
      { model: {} as any },
      output,
    )
    expect(output.system).toHaveLength(1)
    expect(output.system[0]).toMatch(/pkill -x/)
  })
})
