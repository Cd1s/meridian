import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { AntigravityRuntime } from "../proxy/backends/antigravityRuntime"
import { createAntigravityServer } from "../proxy/backends/antigravity"
import { agPromptContextKey, blocks, parseAgRequest, renderAgDeltaPrompt, renderAgPrompt, type AgMessage } from "../proxy/backends/antigravityProtocol"
import { agTextTokenWeight, estimateAgTextTokens, estimateAgTokens } from "../proxy/backends/antigravityTokens"
import { DEFAULT_PROXY_CONFIG } from "../proxy/types"
import { agNativeTools } from "../proxy/backends/antigravityNative"

const executable = fileURLToPath(new URL("./fixtures/agy-cli.cjs", import.meta.url))
const cleanup: (() => Promise<void>)[] = []
const saved = { ...process.env }
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
  for (const key of Object.keys(process.env)) if (key.startsWith("MERIDIAN_AGY_")) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})
const budgetImage = { type: "image", source: { type: "base64", media_type: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1sAAAAASUVORK5CYII=" } } as const
const tools = [{ name: "lookup", input_schema: { type: "object", properties: { key: { type: "string" } } } }]
const text = (content: string): AgMessage => ({ role: "user", content })
const assistant = (content: string): AgMessage => ({ role: "assistant", content })
const historicalPairs = (count: number, payload: string): AgMessage[] =>
  Array.from({ length: count }, (_, i): AgMessage[] => [
    { role: "assistant", content: [{ type: "tool_use", id: `tool_${i}`, name: "lookup", input: { key: String(i) } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `tool_${i}`, content: payload }] },
  ]).flat()
const unpack = (prompt: string): AgMessage[] => JSON.parse(prompt.split("Client conversation:\n").at(-1)!)
function expectPairs(messages: AgMessage[]) {
  const pending = new Set<string>()
  for (const message of messages) for (const block of blocks(message)) {
    if (block.type === "tool_use") pending.add(block.id)
    if (block.type === "tool_result") expect(pending.delete(block.tool_use_id)).toBe(true)
  }
  expect(pending.size).toBe(0)
}

async function fixture(priming?: string, persist = false, options: { allowNativeSubagents?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "agy-context-budget-"))
  const path = join(directory, "steps.jsonl")
  const runtime = new AntigravityRuntime({ executable, allowToolBridge: true, turnTimeoutMs: 5000, statePath: persist ? join(directory, "state.sqlite") : undefined, ...options })
  runtime.childEnv.AGY_FIXTURE_CONTEXT_LOG = path
  if (priming) runtime.childEnv.AGY_FIXTURE_CONTEXT_PRIMING = priming
  const backend = createAntigravityServer({ ...DEFAULT_PROXY_CONFIG, backend: "antigravity" }, runtime)
  cleanup.push(backend.closeBackend, () => rm(directory, { recursive: true, force: true }))
  const send = (messages: unknown[], overrides: Record<string, unknown> = {}) => backend.app.fetch(new Request("http://local/v1/messages", {
    method: "POST", body: JSON.stringify({ model: "fixture-model", tools, max_tokens: 128, messages, ...overrides }),
  }))
  const steps = async (): Promise<{ pid: number; prompt: string }[]> => {
    try {
      const text = (await readFile(path, "utf8")).trim()
      return text ? text.split("\n").map(line => JSON.parse(line)) : []
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
      throw error
    }
  }
  return { send, steps, runtime }
}

describe("Antigravity context budgeting", () => {
  it("defaults to one bounded cold input with the newest request and intact tool pairs", async () => {
    const { send, steps } = await fixture()
    const result = await send([text("EARLIEST"), ...historicalPairs(48, "\u6f22".repeat(1700)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(200)
    const prompts = await steps()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.prompt).toContain("CURRENT_TAIL")
    expect(prompts[0]!.prompt).toContain("omitted")
    expect(Buffer.byteLength(prompts[0]!.prompt)).toBeLessThanOrEqual(190000)
    expect(estimateAgTextTokens(prompts[0]!.prompt)).toBeLessThanOrEqual(52000)
    expectPairs(unpack(prompts[0]!.prompt))
  })

  it("keeps the user's goal when a long run of short tool pairs has no newer typed request", async () => {
    process.env.MERIDIAN_AGY_MAX_PROMPT_BYTES = "5000"
    const { send, steps } = await fixture()
    const result = await send([text("ORIGINAL_GOAL"), ...historicalPairs(64, "short result")])
    expect(result.status).toBe(200)
    const frames = await steps()
    const messages = unpack(frames[0]!.prompt)
    expect(frames).toHaveLength(1)
    expect(Buffer.byteLength(frames[0]!.prompt)).toBeLessThanOrEqual(5000)
    expect(frames[0]!.prompt).toContain("ORIGINAL_GOAL")
    expect(frames[0]!.prompt).toContain("tool_63")
    expect(frames[0]!.prompt).not.toContain("tool_0")
    expectPairs(messages)
  })

  it("restarts at the estimated warm context cap, then resumes with only new input", async () => {
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "16000"
    const { send, steps } = await fixture()
    const messages: AgMessage[] = []
    for (let i = 0; i < 7; i++) {
      messages.push(text(i === 6 ? "SKIP_TOOLS tiny continuation" : `SKIP_TOOLS turn-${i} ` + "a".repeat(10000)))
      const response = await send(messages)
      expect(response.status).toBe(200)
      const answer = await response.json() as { content: { text: string }[] }
      messages.push(assistant(answer.content[0]!.text))
    }
    const frames = await steps()
    expect(frames).toHaveLength(7)
    expect(frames[0]!.pid).toBe(frames[1]!.pid)
    expect(frames[0]!.prompt).toContain("The JSON below is the client's conversation history.")
    expect(unpack(frames[1]!.prompt)).toHaveLength(1)
    expect(frames[1]!.prompt).toContain("Continue serving the same client through Meridian.")
    expect(frames[5]!.pid).not.toBe(frames[0]!.pid)
    expect(frames[6]!.pid).toBe(frames[5]!.pid)
    expect(unpack(frames[6]!.prompt)).toEqual([{ role: "user", content: [{ type: "text", text: "SKIP_TOOLS tiny continuation" }] }])
  })

  it("only loads cold history in multiple steps when explicitly enabled", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps, runtime } = await fixture()
    const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(200)
    const reply = await result.json() as { content: { type: string; text: string }[]; usage: { input_tokens: number } }
    expect(reply.content).toEqual([{ type: "text", text: "READY" }])
    expect(reply.usage.input_tokens).toBe(120)
    const frames = await steps()
    expect(frames.length).toBeGreaterThan(1)
    expect(new Set(frames.map(frame => frame.pid)).size).toBe(1)
    for (const frame of frames.slice(0, -1)) {
      expect(frame.prompt).toStartWith("History loading step.")
      expect(Buffer.byteLength(frame.prompt)).toBeLessThanOrEqual(180000)
      expectPairs(unpack(frame.prompt))
    }
    expect(frames.at(-1)!.prompt).toContain("CURRENT_TAIL")
    expect(runtime.requests[0]!.inputTokens).toBe(120 + 100 * (frames.length - 1))
  })

  it("carries the current goal and the latest tool batch into the final input", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture("silent")
    const result = await send([text("CURRENT_GOAL"), ...historicalPairs(12, "x".repeat(24000))])
    expect(result.status).toBe(200)
    const frames = await steps()
    expect(frames.length).toBeGreaterThan(1)
    expect(frames.slice(0, -1).every(frame => !frame.prompt.includes("CURRENT_GOAL"))).toBe(true)
    const final = unpack(frames.at(-1)!.prompt)
    expect(final[0]).toEqual({ role: "user", content: [{ type: "text", text: "CURRENT_GOAL" }] })
    expect(frames.at(-1)!.prompt).toContain("tool_11")
    expectPairs(final)
  })

  it("keeps the chunked-history error instead of trimming when neither chunking nor the split fits", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    process.env.MERIDIAN_AGY_HISTORY_MAX_STEPS = "2"
    const { send, steps } = await fixture()
    const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(400)
    expect(await result.text()).toContain("cold history replay exceeds 2 input steps")
    expect(await steps()).toHaveLength(0)
  })

  it("counts client images against the context budget before loading chunked history", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "40000"
    process.env.MERIDIAN_AGY_MAX_STEP_TOKENS = "10000"
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1sAAAAASUVORK5CYII=" } }
    const conversation = (images: number) => [text("EARLIEST"), ...historicalPairs(4, "x".repeat(30000)), assistant("Done"),
      { role: "user", content: [{ type: "text", text: "see these" }, ...Array.from({ length: images }, () => image)] }, assistant("Seen"), text("SKIP_TOOLS CURRENT_TAIL")]
    // Text alone fits the 40,000-token budget as chunked history; eight images (8 x 1,568 tokens) do not.
    const control = await fixture()
    expect((await control.send(conversation(0))).status).toBe(200)
    expect((await control.steps()).length).toBeGreaterThan(1)
    const { send, steps } = await fixture()
    const imageResult = await send(conversation(8))
    expect(imageResult.status).toBe(200)
    expect((await steps()).length).toBe(1)
  })

  it("keeps synthetic steering from a historical unit out of every chunked history step", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture()
    const result = await send([text("EARLIEST"), { role: "system", content: "STEERING_MID keep answers short" }, ...historicalPairs(12, "x".repeat(24000)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(200)
    const frames = await steps()
    const loading = frames.slice(0, -1)
    expect(loading.length).toBeGreaterThan(0)
    for (const frame of loading) expect(frame.prompt).toStartWith("History loading step.")
    expect(frames.some(frame => frame.prompt.includes("STEERING_MID"))).toBe(true)
    expect(frames.at(-1)!.prompt).toContain("CURRENT_TAIL")
  })

  it("splits the current request when the chunked final step alone is too large", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture()
    const message = "SKIP_TOOLS CHUNKED_HEAD " + "x".repeat(400000) + " CHUNKED_TAIL"
    const result = await send([text("EARLIEST"), ...historicalPairs(2, "x".repeat(24000)), assistant("Done"), text(message)])
    expect(result.status).toBe(200)
    const prompts = (await steps()).map(frame => frame.prompt)
    expect(prompts.some(prompt => prompt.includes("Current request part"))).toBe(true)
    expect(prompts.at(-1)!).toContain("Current request part")
    expect(prompts.join("\n")).toContain("CHUNKED_HEAD")
    expect(prompts.join("\n")).toContain("CHUNKED_TAIL")
    expect(prompts.join("\n")).not.toContain("omitted by Meridian")
  })

  it("reserves image tokens in the cold-trim budget", async () => {
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "16000"
    process.env.MERIDIAN_AGY_MAX_STEP_TOKENS = "10000"
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1sAAAAASUVORK5CYII=" } }
    const { send, steps } = await fixture()
    // The text alone fits one 10,000-token step; with six images (6 x 1,568 tokens) it no longer fits the 16,000-token context.
    const result = await send([text("EARLIEST"), ...historicalPairs(4, "x".repeat(6000)), assistant("Done"),
      { role: "user", content: [{ type: "text", text: "see these" }, ...Array.from({ length: 6 }, () => image)] }, assistant("Seen"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(200)
    expect(await steps()).toHaveLength(1)
  })

  it("checks warmed image attachments as rendered and replays fresh when they exceed the estimate", async () => {
    const { send, steps, runtime } = await fixture()
    const first = text("SKIP_TOOLS FIRST")
    const response = await send([first])
    expect(response.status).toBe(200)
    const answer = await response.json() as { content: { text: string }[] }
    const next: AgMessage = { role: "user", content: [{ type: "text", text: "SKIP_TOOLS NEXT" }, budgetImage, budgetImage] }
    const raw = parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] })
    const firstPrompt = (await steps())[0]!.prompt
    const priorInput = Math.max(120, estimateAgTextTokens(firstPrompt) + 32)
    const roughDelta = estimateAgTokens(raw, true).input_tokens
    runtime.historyLimits.contextBudget = () => priorInput + 10 + roughDelta + 128 + 32

    // The placeholder estimate fits; the rendered attachment paths do not.
    expect((await send([first, assistant(answer.content[0]!.text), next])).status).toBe(200)
    const frames = await steps()
    expect(frames).toHaveLength(2)
    expect(frames[1]!.pid).not.toBe(frames[0]!.pid)
    expect(runtime.reused).toBe(0)
    expect(runtime.failed).toBe(0)
  })

  it("retains previously written image costs when checking warm context", async () => {
    const { send, steps, runtime } = await fixture()
    const first: AgMessage = { role: "user", content: [{ type: "text", text: "SKIP_TOOLS FIRST" }, budgetImage, budgetImage] }
    const response = await send([first])
    expect(response.status).toBe(200)
    const answer = await response.json() as { content: { text: string }[] }
    const firstPrompt = (await steps())[0]!.prompt
    const priorText = Math.max(120, estimateAgTextTokens(firstPrompt) + 32)
    runtime.historyLimits.contextBudget = () => priorText + 2000

    const overBudget = await send([first, assistant(answer.content[0]!.text), text("SKIP_TOOLS NEXT")])
    expect(overBudget.status).toBe(400)
    expect(runtime.reused).toBe(0)
    expect(await steps()).toHaveLength(1)
  })

  it("charges images in a live tool result before sending the batch", async () => {
    const { send, steps, runtime } = await fixture()
    const first = text("Look up the value")
    const response = await send([first])
    expect(response.status).toBe(200)
    const answer = await response.json() as { content: ReturnType<typeof blocks> }
    const call = answer.content.find(block => block.type === "tool_use")
    expect(call?.type).toBe("tool_use")
    if (call?.type !== "tool_use") throw new Error("Fixture did not return its lookup call")
    const firstPrompt = (await steps())[0]!.prompt
    const priorText = Math.max(120, estimateAgTextTokens(firstPrompt) + 32)
    runtime.historyLimits.contextBudget = () => priorText + 1500

    const overBudget = await send([first, { role: "assistant", content: answer.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: [budgetImage] }] }])
    expect(overBudget.status).toBe(400)
    expect(await overBudget.text()).toContain("new input exceeds the estimated Antigravity context budget")
  })

  for (const mode of ["rpc", "tool-frame", "no-marker"] as const) {
    it(`enforces the priming boundary for ${mode}`, async () => {
      process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
      const { send, steps } = await fixture(mode)
      const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
      if (mode === "no-marker") {
        expect(result.status).toBe(502)
        expect(await steps()).toHaveLength(1)
      } else {
        expect(result.status).toBe(200)
        const reply = await result.json() as { content: { type: string; text: string }[] }
        expect(reply.content).toEqual([{ type: "text", text: "READY" }])
      }
    })
  }

  it("splits a dense warm input that fits the byte guard but exceeds the step estimate", async () => {
    const { send, steps } = await fixture()
    expect((await send([text("SKIP_TOOLS first")])).status).toBe(200)
    const result = await send([text("SKIP_TOOLS first"), assistant("READY"), text("\u6f22".repeat(32000))])
    expect(result.status).toBe(200)
    expect((await steps()).length).toBeGreaterThan(2)
  })

  it("delivers a client tool result over the input-step token estimate through its MCP reply", async () => {
    const { send, steps } = await fixture()
    const messages = [text("Run lookup")]
    const first = await send(messages)
    expect(first.status).toBe(200)
    const reply = await first.json() as { content: { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }[] }
    const call = reply.content.find(block => block.type === "tool_use")!
    const content = "DENSE_HEAD " + "\u6f22".repeat(60000) + " DENSE_TAIL"
    expect(estimateAgTextTokens(content)).toBeGreaterThan(52000)
    const result = await send([...messages, { role: "assistant", content: reply.content }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content }],
    }])
    expect(result.status).toBe(200)
    expect(await steps()).toHaveLength(1)
  })

  it("refuses an over-context-budget large live tool-result batch before delivering or consuming any call", async () => {
    const { send, steps, runtime } = await fixture()
    const mcpPath = join(tmpdir(), `agy-context-mcp-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`)
    cleanup.push(() => rm(mcpPath, { force: true }))
    runtime.childEnv.AGY_FIXTURE_MCP_LOG = mcpPath
    runtime.childEnv.AGY_FIXTURE_MCP_INLINE_LIMIT = "8000"
    const messages = [text("PARALLEL10")]
    const first = await send(messages)
    expect(first.status).toBe(200)
    const reply = await first.json() as { content: { type: "tool_use"; id: string }[] }
    const calls = reply.content.filter(block => block.type === "tool_use")
    expect(calls).toHaveLength(10)
    const run = [...runtime.runs.values()][0]!
    const payload = (id: string) => `HEAD_${id}\n` + "result line\n".repeat(1750) + `TAIL_${id}`
    const results = calls.map(call => ({ type: "tool_result", tool_use_id: call.id, content: payload(call.id) }))
    expect(Buffer.byteLength(JSON.stringify(results))).toBeGreaterThan(190000)
    runtime.historyLimits.contextBudget = () => 30_000
    const refused = await send([...messages, { role: "assistant", content: reply.content }, { role: "user", content: results }])
    expect(refused.status).toBe(400)
    expect(await refused.text()).toContain("context budget")
    await run.settled
    let resolvedMcp = 0
    try {
      resolvedMcp = (await readFile(mcpPath, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { result?: boolean }).filter(entry => entry.result).length
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
    }
    expect(resolvedMcp).toBe(0)
    for (const call of calls) expect(runtime.hasConsumedTool(call.id)).toBe(false)
    expect(await steps()).toHaveLength(1)
  })

  it("splits an oversized restored latest request before starting the CLI process", async () => {
    const { send, steps, runtime } = await fixture(undefined, true)
    const history = [text("SKIP_TOOLS completed"), assistant("READY")]
    const native = runtime.nativeSessions!
    const workspace = await mkdtemp(join(native.directory, "conversation-"))
    native.save(parseAgRequest({ model: "fixture-model", tools, max_tokens: 128, messages: [...history, text("Next")] }), history, {
      conversationId: "11111111-1111-4111-8111-111111111111", workspace, count: history.length,
    })
    const response = await send([...history, text("\u6f22".repeat(32000))])
    expect(response.status).toBe(200)
    expect(runtime.restored).toBe(1)
    expect((await response.json() as { content: unknown[] }).content).toHaveLength(1)
    expect((await steps()).length).toBeGreaterThan(1)
  })

  it("loads bounded cold history before splitting an oversized latest request", async () => {
    const { send, steps } = await fixture()
    const history = [text("ORIGINAL_TASK")]
    history.push(...historicalPairs(10, "r".repeat(20000)))
    const response = await send([...history, text("z".repeat(300000))])
    expect(response.status).toBe(200)
    expect((await steps()).length).toBeGreaterThan(2)
  })

  it("preserves the production 150620-byte shape by splitting the latest tool result", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "0"
    process.env.MERIDIAN_AGY_HISTORY_STEP_BYTES = "180000"
    process.env.MERIDIAN_AGY_HISTORY_MAX_STEPS = "20"
    process.env.MERIDIAN_AGY_MAX_PROMPT_BYTES = "150620"
    const largeTool = { name: "read_report", description: "T".repeat(40000), input_schema: { type: "object", properties: { path: { type: "string" } } } }
    const baseMessages: AgMessage[] = [
      text("U".repeat(30000)),
      { role: "assistant", content: [{ type: "tool_use", id: "old", name: "read_report", input: { path: "/old" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "old", content: "O".repeat(10000) }] },
      { role: "assistant", content: [{ type: "tool_use", id: "latest", name: "read_report", input: { path: "/latest" } }] },
    ]
    for (const size of [60000, 250000]) {
      const { send, steps } = await fixture()
      const latest = { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: "latest", content: "N".repeat(Math.floor(size / 2)) + `MID-${size}` + "N".repeat(Math.ceil(size / 2)) }] }
      const request = { model: "fixture-model", system: "S".repeat(30000), tools: [largeTool], messages: [...baseMessages, latest], stream: false }
      expect(Buffer.byteLength(renderAgPrompt(request)) > 150620).toBe(true)
      const before = (await steps()).length
      const response = await send(request.messages, { system: request.system, tools: request.tools, stream: false })
      expect(response.status).toBe(200)
      const frames = (await steps()).slice(before)
      expect(frames.length).toBeGreaterThan(1)
      expect(frames.every(frame => Buffer.byteLength(frame.prompt) <= 180000)).toBe(true)
      const joined = frames.map(frame => frame.prompt).join("\n")
      expect(joined).toContain("U".repeat(30000))
      // fork keeps lossless ordered history fragments, 3eea9301
      expect(joined).toContain(`MID-${size}`)
      expect(joined).not.toContain("omitted by Meridian")
    }
  })

  it("keeps newest tool content lossless when cold planning has an oversized contract or history", async () => {
    process.env.MERIDIAN_AGY_MAX_PROMPT_BYTES = "150620"
    process.env.MERIDIAN_AGY_HISTORY_MAX_STEPS = "20"
    const marker = (prefix: string, size: number) => prefix + "A".repeat(Math.max(0, size - prefix.length * 2)) + prefix + "TAIL"
    const cases: Array<{ name: string; system?: string; messages: AgMessage[] }> = [
      { name: "system-tool-result", system: "S".repeat(100000), messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "new-1", name: "lookup", input: { query: marker("MIDDLE_TOOL_USE_1", 40000) } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "new-1", content: marker("MIDDLE_TOOL_RESULT_1", 24000) }] },
      ] },
      { name: "tool-use-followed-by-text", messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "new-2", name: "lookup", input: { query: marker("MIDDLE_TOOL_USE_2", 200000) } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "new-2", content: "ok" }] },
      ] },
      { name: "old-turns-system-results", system: "S".repeat(105000), messages: [
        ...historicalPairs(20, "old"),
        { role: "assistant", content: [
          { type: "tool_use", id: "new-3", name: "lookup", input: { query: "latest" } },
          { type: "tool_use", id: "new-3b", name: "lookup", input: { query: "latest-b" } },
          { type: "tool_use", id: "new-3c", name: "lookup", input: { query: "latest-c" } },
        ] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "new-3", content: marker("MIDDLE_TOOL_RESULT_3", 10000) }, { type: "tool_result", tool_use_id: "new-3b", content: marker("MIDDLE_TOOL_RESULT_3B", 10000) }, { type: "tool_result", tool_use_id: "new-3c", content: marker("MIDDLE_TOOL_RESULT_3C", 10000) }] },
      ] },
      { name: "system-goal-result", system: "S".repeat(105000), messages: [
        text(marker("MIDDLE_GOAL_4", 28000)),
        { role: "assistant", content: [{ type: "tool_use", id: "new-4", name: "lookup", input: { query: "latest" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "new-4", content: marker("MIDDLE_TOOL_RESULT_4", 28000) }] },
      ] },
    ]
    for (const shape of cases) {
      const { send, steps } = await fixture()
      const response = await send(shape.messages, { system: shape.system, tools: [], stream: false })
      expect(response.status, shape.name).toBe(200)
      const prompt = (await steps()).map(frame => frame.prompt).join("\n")
      for (const token of ["MIDDLE_TOOL_USE_1", "MIDDLE_TOOL_RESULT_1", "MIDDLE_TOOL_USE_2", "MIDDLE_TOOL_RESULT_3", "MIDDLE_TOOL_RESULT_3B", "MIDDLE_TOOL_RESULT_3C", "MIDDLE_GOAL_4", "MIDDLE_TOOL_RESULT_4"]) {
        if (shape.messages.some(message => JSON.stringify(message).includes(token))) expect(prompt, `${shape.name}:${token}`).toContain(token)
      }
    }
  })

  it("uses the agy 1.5.13 step limit when the configured limit is still 190000", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "0"
    process.env.MERIDIAN_AGY_MAX_PROMPT_BYTES = "190000"
    const { send, steps, runtime } = await fixture()
    runtime.childEnv.AGY_FIXTURE_MAX_PROMPT_BYTES = "150620"
    const request = {
      model: "fixture-model",
      system: "S".repeat(100000),
      messages: [text("U".repeat(60000))],
      tools: [],
      stream: false,
    }
    expect(Buffer.byteLength(renderAgPrompt(request))).toBeGreaterThan(150620)
    const response = await send(request.messages, { system: request.system, tools: request.tools, stream: false })
    expect(response.status).toBe(200)
    expect((await steps()).length).toBeGreaterThan(1)
    expect((await steps()).every(frame => Buffer.byteLength(frame.prompt) <= 150620)).toBe(true)
  })
})

describe("Antigravity latest response usage", () => {
  it("reports the latest parent call to the client while telemetry sums all calls", async () => {
    const first = await fixture()
    const response = await first.send([text("TWO_MODEL_CALLS SUBAGENT_SMALL_USAGE")], { tools: [] })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      usage: { input_tokens: 120, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 },
    })
    expect(first.runtime.requests[0]).toMatchObject({ inputTokens: 4175, outputTokens: 27, cacheReadTokens: 542 })

    const second = await fixture()
    const streamed = await second.send([text("TWO_MODEL_CALLS SUBAGENT_SMALL_USAGE")], { tools: [], stream: true })
    expect(streamed.status).toBe(200)
    const events = (await streamed.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)))
    expect(events.find(event => event.type === "message_delta")?.usage).toEqual({ input_tokens: 120, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 })
    expect(second.runtime.requests[0]).toMatchObject({ inputTokens: 4175, outputTokens: 27, cacheReadTokens: 542 })
  })
})

describe("Antigravity oversized client context", () => {
  for (const [name, usages, extraCache] of [
    ["exact fit", ["USAGE_100_30000_500", "USAGE_100_40000_500"], 0],
    ["one token over", ["USAGE_100_30000_500", "USAGE_100_40001_500"], 1],
    // An indexed report from the previous turn does not keep this turn's unindexed report from applying.
    ["unindexed after an indexed turn", ["USAGE_100_1000_500", "NO_STEP_INDEX USAGE_100_40001_500"], 1],
  ] as const) it(`bases warm admission on the latest reported call (${name})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: AgMessage[] = []
    // Noncumulative, cache-heavy calls: the latest call already contains every earlier output.
    for (const usage of usages) {
      messages.push(text(`SKIP_TOOLS ${usage}`))
      const response = await send(messages)
      expect(response.status).toBe(200)
      messages.push(assistant((await response.json() as { content: { text: string }[] }).content[0]!.text))
    }
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), true).input_tokens
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128
    expect((await send([...messages, next])).status).toBe(200)
    const frames = await steps()
    expect(frames).toHaveLength(3)
    if (extraCache) {
      expect(runtime.reused).toBe(1)
      expect(frames[2]!.pid).not.toBe(frames[0]!.pid) // Bounded fresh replay.
    } else {
      expect(runtime.reused).toBe(2)
      expect(frames[2]!.pid).toBe(frames[0]!.pid)
    }
  })

  it("keeps a tool result charged when the requesting call's usage arrives after it", async () => {
    const { send, steps, runtime } = await fixture()
    const messages: unknown[] = [text("DELAYED_DONE")]
    const reply = async (response: Response) => {
      expect(response.status).toBe(200)
      return await response.json() as { content: { type: string; id: string }[] }
    }
    const first = await reply(await send(messages))
    const call = first.content.find(block => block.type === "tool_use")!
    // About 10,000 tokens: above the inline MCP limit, so agy receives a file pointer, but the full text is charged.
    messages.push({ role: "assistant", content: first.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "x".repeat(40000) }] })
    const second = await reply(await send(messages))
    const batch = second.content.filter(block => block.type === "tool_use")
    expect(batch).toHaveLength(2)
    // The delayed call reported 30,105 tokens. Crediting the result to that call would leave ample room;
    // keeping its ~10,000-token charge does not fit.
    runtime.historyLimits.contextBudget = () => 30105 + 5000
    messages.push({ role: "assistant", content: second.content }, { role: "user", content: batch.map(block => ({ type: "tool_result", tool_use_id: block.id, content: "small" })) })
    const refused = await send(messages)
    expect(refused.status).toBe(400)
    expect(await refused.text()).toContain("new input exceeds the estimated Antigravity context budget")
    const delivered = (await steps()).filter(line => "result" in line)
    expect(delivered).toHaveLength(1) // Only the first result; neither member of the refused batch.
  })

  /** Answers each client tool call of a fixture tool loop with a ~10,000-token result; returns every status. */
  async function toolLoop(send: (messages: unknown[]) => Response | Promise<Response>, prompt: string, rounds: number) {
    const messages: unknown[] = [text(prompt)]
    const statuses: number[] = []
    for (let round = 0; round <= rounds; round++) {
      const response = await send(messages)
      statuses.push(response.status)
      if (response.status !== 200) return { statuses, error: await response.text() }
      const reply = await response.json() as { content: { type: string; id: string }[] }
      const call = reply.content.find(block => block.type === "tool_use")
      if (!call) break
      messages.push({ role: "assistant", content: reply.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "x".repeat(40000) }] })
    }
    return { statuses, error: "" }
  }

  for (const [name, prompt] of [
    ["timely reports", "INTURN_LOOP_6"],
    ["late reports", "INTURN_LOOP_6 LATE_REPORTS"],
    ["no step indexes", "INTURN_LOOP_6 NO_STEP_INDEX"],
    // Each result is also read natively by the next call.
    ["native reads, timely reports", "INTURN_LOOP_6 NATIVE_READS"],
    ["native reads, late requester reports", "INTURN_LOOP_6 NATIVE_READS LATE_REPORTS"],
  ] as const) it(`admits a long spilled tool loop whose reported context plus the next batch fits (${name})`, async () => {
    const { send, steps, runtime } = await fixture()
    // Calls report 20,150 tokens plus 10,000 per round. Charging every batch on top of those reports
    // refuses by the fifth result; holding only the newest round leaves room for all six.
    runtime.historyLimits.contextBudget = () => 100_000
    const { statuses, error } = await toolLoop(send, prompt, 6)
    expect(error).toBe("")
    expect(statuses).toEqual(Array(7).fill(200))
    expect(new Set((await steps()).map(frame => frame.pid)).size).toBe(1)
  })

  // In each fixture mode the latest applied parent report before the next batch is 30,105 tokens. Crediting the
  // first ~10,000-token result to it would fit the budget; keeping that result charged does not.
  for (const [name, prompt, splitRounds] of [
    // The call after the MCP step reads only the spill pointer, reads the file, and reports after that read.
    ["only the call that read its pointer has reported", "LATE_SPILL", 0],
    // agy reads the spilled file over two calls; the second reports no new writes.
    ["the spill is read over two calls", "CHUNKED_SPILL", 0],
    // A smaller report without step_index follows the applied indexed report.
    ["an unindexed report follows an indexed one", "MIXED_UNINDEXED", 0],
    // One call's two tool calls reach the client in separate round trips, the large result first.
    ["a later batch of the same round follows it", "SPLIT_ROUND", 1],
  ] as const) it(`keeps an in-turn result charged when ${name}`, async () => {
    const { send, runtime } = await fixture()
    const messages: unknown[] = [text(prompt)]
    let response = await send(messages)
    for (const content of ["x".repeat(40000), ...Array<string>(splitRounds).fill("small")]) {
      expect(response.status).toBe(200)
      const reply = await response.json() as { content: { type: string; id: string }[] }
      const call = reply.content.find(block => block.type === "tool_use")!
      messages.push({ role: "assistant", content: reply.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content }] })
      response = await send(messages)
    }
    expect(response.status).toBe(200)
    const next = (await response.json() as { content: { type: string; id: string }[] }).content
    runtime.historyLimits.contextBudget = () => 30105 + 5000
    messages.push({ role: "assistant", content: next }, { role: "user", content: [{ type: "tool_result", tool_use_id: next.find(block => block.type === "tool_use")!.id, content: "small" }] })
    const refused = await send(messages)
    expect(refused.status).toBe(400)
    expect(await refused.text()).toContain("new input exceeds the estimated Antigravity context budget")
  })

  for (const extraTokens of [0, 1]) it(`ignores a late usage report from an older call (${extraTokens ? "one token over" : "exact fit"})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: AgMessage[] = [text("SKIP_TOOLS USAGE_100_40000_500 STALE_AFTER_FINAL")]
    const first = await send(messages)
    expect(first.status).toBe(200)
    messages.push(assistant((await first.json() as { content: { text: string }[] }).content[0]!.text))
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), true).input_tokens
    // The newest call reported 40,600 tokens; the older call's 1,105-token report arrives after it.
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128 - extraTokens
    expect((await send([...messages, next])).status).toBe(200)
    expect(runtime.reused).toBe(extraTokens ? 0 : 1)
    expect(new Set((await steps()).map(frame => frame.pid)).size).toBe(extraTokens ? 2 : 1)
  })

  it("refuses the next history part when a priming call reports a full context", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps, runtime } = await fixture()
    runtime.childEnv.AGY_FIXTURE_PRIMING_CACHE = "500000"
    const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(400)
    expect(await result.text()).toContain("prompt is too long: new input exceeds the estimated Antigravity context budget")
    expect(await steps()).toHaveLength(1)
  })

  for (const [name, prompt, credited, emptyTurn] of [
    ["reported", "Call lookup USAGE_100_40000_500", true],
    ["unreported", "Call lookup USAGE_100_40000_500 NO_FINAL_USAGE", false],
    // Without step indexes only the arrival order of the final call's activity keeps the result charged.
    ["only the requesting call reports, late; the final call streams no text", "LATE_DONE_THINKING NO_STEP_INDEX", false],
    // The late report arrives last, so only the step indexes keep the result charged.
    ["only the requesting call reports, after the final call's text", "LATE_DONE_AFTER_FINAL", false],
    ["reported, then an older call reports late", "Call lookup USAGE_100_40000_500 STALE_AFTER_FINAL", true],
    // A warm input that reports nothing must not release the round the previous input left held.
    ["only the requesting call reports, after the final call's text; an unreported empty turn follows", "LATE_DONE_AFTER_FINAL", false, "EMPTY_SUCCESS"],
  ] as const) it(`keeps tool results charged by a finished turn until a later call reports them (${name})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: unknown[] = [text(prompt)]
    const first = await send(messages)
    const reply = await first.json() as { stop_reason: string; content: { type: string; id: string }[] }
    expect(reply.stop_reason).toBe("tool_use")
    const call = reply.content.find(block => block.type === "tool_use")!
    messages.push({ role: "assistant", content: reply.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "x".repeat(40000) }] })
    const second = await send(messages)
    expect(second.status).toBe(200)
    messages.push({ role: "assistant", content: (await second.json() as { content: unknown }).content })
    let slack = 0
    if (emptyTurn) {
      const empty = text(emptyTurn)
      const response = await send([...messages, empty])
      expect(response.status).toBe(200)
      messages.push(empty, { role: "assistant", content: (await response.json() as { content: unknown }).content })
      // Room for the empty turn's own input, far below the ~10,000-token result.
      slack = 2000
    }
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), true).input_tokens
    // Calls report 40,600 tokens. Only a call after the ~10,000-token result has read it; otherwise it stays charged.
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128 + slack
    expect((await send([...messages, next])).status).toBe(200)
    expect(runtime.reused).toBe(credited ? 1 : emptyTurn ? 1 : 0)
    expect(new Set((await steps()).map(frame => frame.pid)).size).toBe(credited ? 1 : 2)
  })

  it("estimates warm reuse with the native tools the continuation renders", async () => {
    const { send, steps, runtime } = await fixture(undefined, false, { allowNativeSubagents: true })
    const messages: AgMessage[] = [text("SKIP_TOOLS USAGE_100_40000_500")]
    const first = await send(messages)
    expect(first.status).toBe(200)
    messages.push(assistant((await first.json() as { content: { text: string }[] }).content[0]!.text))
    const next = text("SKIP_TOOLS NEXT")
    const request = parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] })
    const rendered = estimateAgTokens(request, true, agNativeTools(runtime.options)).input_tokens
    expect(rendered).toBeGreaterThan(estimateAgTokens(request, true).input_tokens)
    // One token short for the continuation as rendered with native tools.
    runtime.historyLimits.contextBudget = () => 40600 + rendered + 32 + 128 - 1
    expect((await send([...messages, next])).status).toBe(200)
    const frames = await steps()
    expect(runtime.reused).toBe(0)
    expect(frames).toHaveLength(2)
    expect(frames[1]!.pid).not.toBe(frames[0]!.pid) // Bounded fresh replay.
  })

  for (const cidFlag of ["INIT_CID ", ""]) it(`does not let a smaller tool, subagent, or child-conversation usage overwrite the parent context admission baseline (${cidFlag ? "established parent id" : "unknown parent id"})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: AgMessage[] = [text(`SKIP_TOOLS ${cidFlag}USAGE_100_40000_500 SUBAGENT_SMALL_USAGE`)]
    const first = await send(messages)
    expect(first.status).toBe(200)
    messages.push(assistant((await first.json() as { content: { text: string }[] }).content[0]!.text))
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), true).input_tokens
    // Parent baseline is 40,600 tokens; smaller tool/subagent/child usage must not relax admission below it.
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128 - 1
    expect((await send([...messages, next])).status).toBe(200)
    const frames = await steps()
    expect(runtime.reused).toBe(0)
    expect(frames).toHaveLength(2)
    expect(frames[1]!.pid).not.toBe(frames[0]!.pid)
  })

  for (const cidFlag of ["INIT_CID ", ""]) it(`keeps terminal write credit and local output baseline untouched by foreign-conversation frames (${cidFlag ? "established parent id" : "unknown parent id"})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: unknown[] = [text(`Call lookup ${cidFlag}USAGE_100_40000_500`)]
    const first = await send(messages)
    const reply = await first.json() as { stop_reason: string; content: { type: string; id: string }[] }
    expect(reply.stop_reason).toBe("tool_use")
    const call = reply.content.find(block => block.type === "tool_use")!
    messages.push(
      { role: "assistant", content: reply.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "x".repeat(40000) + " FOREIGN_CHILD_AFTER_PARENT" }] },
    )
    const second = await send(messages)
    expect(second.status).toBe(200)
    messages.push({ role: "assistant", content: (await second.json() as { content: unknown }).content })
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), true).input_tokens
    // Foreign child reports 50,000 output tokens after parent report: must neither block terminal credit nor inflate local outputTokens.
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128
    expect((await send([...messages, next])).status).toBe(200)
    expect(runtime.reused).toBe(1)
    expect(new Set((await steps()).map(frame => frame.pid)).size).toBe(1)
  })

  it("accepts a restored session's matching conversation_id without init while rejecting foreign or empty IDs", async () => {
    const { send, steps, runtime } = await fixture(undefined, true)
    const history = [text("SKIP_TOOLS completed"), assistant("READY")]
    const native = runtime.nativeSessions!
    const workspace = await mkdtemp(join(native.directory, "conversation-"))
    native.save(parseAgRequest({ model: "fixture-model", tools, max_tokens: 128, messages: [...history, text("Next")] }), history, {
      conversationId: "11111111-1111-4111-8111-111111111111", workspace, count: history.length,
    })
    const restoredTurn = text("SKIP_TOOLS MATCH_ARG_CID USAGE_100_40000_500 SUBAGENT_SMALL_USAGE")
    const first = await send([...history, restoredTurn])
    expect(first.status).toBe(200)
    expect(runtime.restored).toBe(1)
    const body = await first.json() as { content: { text: string }[]; usage: Record<string, number> }
    expect(body.usage).toEqual({ input_tokens: 100, output_tokens: 500, cache_read_input_tokens: 40000, cache_creation_input_tokens: 0 })
    const messages = [...history, restoredTurn, assistant(body.content[0]!.text)]
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), true).input_tokens
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128 - 1
    expect((await send([...messages, next])).status).toBe(200)
    const frames = await steps()
    expect(runtime.reused).toBe(0)
    expect(frames).toHaveLength(2)
    expect(frames[1]!.pid).not.toBe(frames[0]!.pid)
  })

  it("weights text by UTF-8 class and adds up over concatenation", () => {
    for (const [char, weight] of [["\u007f", 0.25], ["\u0080", 0.75], ["\u07ff", 0.75], ["\u0800", 1.8], ["\u6f22", 1.8], ["\u{1F600}", 4]] as const) expect(agTextTokenWeight(char)).toBe(weight)
    expect(agTextTokenWeight("abcd")).toBe(1)
    for (const sample of ["Кириллица", "Ελληνικά", "العربية", "עברית"]) expect(agTextTokenWeight(sample)).toBe(sample.length * 0.75)
    const mixed = "abЯ\u6f22\u{1F600}"
    expect(agTextTokenWeight(mixed.repeat(1000))).toBe(agTextTokenWeight("ab".repeat(1000)) + agTextTokenWeight("Я".repeat(1000)) + agTextTokenWeight("\u6f22".repeat(1000)) + agTextTokenWeight("\u{1F600}".repeat(1000)))
    const count = estimateAgTokens(parseAgRequest({ model: "fixture-model", messages: [{ role: "user", content: "Привет" }] }))
    expect(count.estimation.method).toBe("ascii/4-plus-2byte*0.75-plus-3byte*1.8-plus-4byte-utf8-bytes")
  })

  // Production 2026-12: a 104 KB first tool round with Chinese client instructions was refused at about 1/40 of the window.
  const denseRound = (han: number, ascii: number, goal = 4000) => ({
    system: "\u89c4".repeat(han),
    tools: [{ name: "lookup", description: "D".repeat(ascii), input_schema: { type: "object", properties: { key: { type: "string" } } } }],
    messages: [
      text("GOAL_HEAD " + "g".repeat(goal)),
      { role: "assistant" as const, content: [{ type: "tool_use" as const, id: "round-1", name: "lookup", input: { key: "k" } }] },
      { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: "round-1", content: "r".repeat(14500) + "RESULT_MID" + "r".repeat(14500) }] },
    ] as AgMessage[],
  })
  it("sends a first tool round with dense client instructions in one input", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "0"
    process.env.MERIDIAN_AGY_MAX_PROMPT_BYTES = "190000"
    const { send, steps } = await fixture()
    const { messages, ...rest } = denseRound(14000, 34000)
    expect(Buffer.byteLength(JSON.stringify({ messages, ...rest }))).toBeGreaterThan(100_000)
    expect((await send(messages, rest)).status).toBe(200)
    expect(await steps()).toHaveLength(1)
  })
  // The refused production shape: the client puts its dense instructions in the first user message, which is never shrunk.
  for (const [name, han, inputs] of [["fits one input at the measured weight", 13800, 1], ["still exceeds one input", 23000, 2]] as const) it(`accepts a first tool round whose dense user text ${name}`, async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "0"
    process.env.MERIDIAN_AGY_MAX_PROMPT_BYTES = "190000"
    const { send, steps } = await fixture()
    const { messages, tools } = denseRound(0, 50000)
    const response = await send([text("GOAL_HEAD" + "\u89c4".repeat(han) + "GOAL_TAIL"), messages[1], { role: "user", content: [{ type: "tool_result", tool_use_id: "round-1", content: "RESULT_MID" + "r".repeat(3000) }] }], { tools })
    expect(await response.text()).not.toContain("prompt is too long")
    expect(response.status).toBe(200)
    const prompts = (await steps()).map(frame => frame.prompt), joined = prompts.join("\n")
    expect(prompts.length).toBe(inputs)
    for (const kept of ["GOAL_HEAD", "GOAL_TAIL", "RESULT_MID"]) expect(joined).toContain(kept)
    expect(joined.match(/\u89c4/g)).toHaveLength(han)
  })
  for (const [name, han, goal] of [
    // Fits one input only by cutting the newest result: used to lose its middle silently.
    ["nearly fits", 20000, 8000],
    // Does not fit even then: used to fail with 400.
    ["does not fit", 20800, 30000],
  ] as const) it(`loads a newest tool round losslessly when it ${name}`, async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "0"
    process.env.MERIDIAN_AGY_MAX_PROMPT_BYTES = "190000"
    const { send, steps } = await fixture()
    const { messages, ...rest } = denseRound(han, 38000, goal)
    const response = await send(messages, rest)
    expect(await response.text()).not.toContain("prompt is too long")
    expect(response.status).toBe(200)
    const prompts = (await steps()).map(frame => frame.prompt)
    expect(prompts.length).toBeGreaterThan(1)
    const joined = prompts.join("\n")
    for (const kept of ["GOAL_HEAD", "RESULT_MID", "round-1"]) expect(joined).toContain(kept)
    expect(joined).not.toContain("omitted")
    for (const prompt of prompts) expect(estimateAgTextTokens(prompt)).toBeLessThanOrEqual(52_000)
  })

  it("loads a system prompt and tool descriptions larger than one step as context steps", async () => {
    const { send, steps } = await fixture()
    const system = "SYSTEM-RULE-ALPHA keep answers short. " + "Background policy text for the client. ".repeat(3200)
    const bigTools = [{ name: "lookup", description: "TOOLDESC-BETA " + "Detailed usage notes for lookup. ".repeat(1300), input_schema: { type: "object", properties: { key: { type: "string" } } } }]
    const first = await send([text("SKIP_TOOLS hello")], { system, tools: bigTools })
    expect(first.status).toBe(200)
    const written = (await steps()).map(step => step.prompt)
    const contextSteps = written.filter(prompt => prompt.startsWith("Context loading step."))
    expect(contextSteps.length).toBeGreaterThan(0)
    const joined = contextSteps.join("\n")
    expect(joined).toContain("SYSTEM-RULE-ALPHA")
    expect(joined).toContain("TOOLDESC-BETA")
    expect(joined.indexOf("SYSTEM-RULE-ALPHA")).toBeLessThan(joined.indexOf("TOOLDESC-BETA"))
    const final = written.at(-1)!
    expect(final).toContain("loaded in the earlier context steps")
    expect(final).not.toContain("Background policy text for the client. Background policy text")
    expect(final).toContain("SKIP_TOOLS hello")
    for (const prompt of written) expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(150_620)

    const second = await send([text("SKIP_TOOLS hello"), assistant("READY"), text("SKIP_TOOLS again")], { system, tools: bigTools })
    expect(second.status).toBe(200)
    for (const prompt of (await steps()).map(step => step.prompt)) expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(150_620)
  })

  it("leaves ordinary requests unchanged", async () => {
    const { send, steps } = await fixture()
    expect((await send([text("SKIP_TOOLS hello")], { system: "short system" })).status).toBe(200)
    const written = (await steps()).map(step => step.prompt)
    expect(written.some(prompt => prompt.startsWith("Context loading step."))).toBe(false)
    expect(written.at(-1)).toContain("short system")
  })
})

describe("Antigravity live session delta prompts", () => {
  const SYSTEM = "SYSTEM-RULE-DELTA keep answers short. " + "Background policy text for the client. ".repeat(300)

  it("sends only the new messages on a live turn when system and tools are unchanged", async () => {
    const { send, steps } = await fixture()
    const messages: AgMessage[] = [text("SKIP_TOOLS first turn")]
    const first = await send(messages, { system: SYSTEM })
    expect(first.status).toBe(200)
    messages.push(assistant(((await first.json()) as { content: { text: string }[] }).content[0]!.text))
    messages.push(text("SKIP_TOOLS second turn"))
    expect((await send(messages, { system: SYSTEM })).status).toBe(200)
    const frames = await steps()
    expect(frames).toHaveLength(2)
    expect(frames[1]!.pid).toBe(frames[0]!.pid)
    expect(frames[0]!.prompt).toContain("SYSTEM-RULE-DELTA")
    expect(frames[1]!.prompt).not.toContain("SYSTEM-RULE-DELTA")
    expect(frames[1]!.prompt).not.toContain('"input_schema"')
    expect(frames[1]!.prompt).toContain("still applies unchanged")
    expect(unpack(frames[1]!.prompt).at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "SKIP_TOOLS second turn" }] })
    expect(Buffer.byteLength(frames[1]!.prompt)).toBeLessThan(Buffer.byteLength(frames[0]!.prompt) / 4)
  })

  it("keys the delta on system, tools and schema, and leaves them out of the delta prompt", () => {
    const base = { model: "fixture-model", max_tokens: 128, stream: true, tools, system: SYSTEM, messages: [text("SKIP_TOOLS hi")] } as any
    expect(agPromptContextKey(base)).toBe(agPromptContextKey({ ...base, messages: [text("other")] }))
    expect(agPromptContextKey(base)).not.toBe(agPromptContextKey({ ...base, system: SYSTEM + " CHANGED" }))
    expect(agPromptContextKey(base)).not.toBe(agPromptContextKey({ ...base, tools: [...tools, { name: "extra", input_schema: { type: "object" } }] }))
    const prompt = renderAgDeltaPrompt(base)
    expect(prompt).not.toContain("SYSTEM-RULE-DELTA")
    expect(prompt).not.toContain('"input_schema"')
    expect(unpack(prompt)).toEqual([{ role: "user", content: "SKIP_TOOLS hi" }])
  })
})
