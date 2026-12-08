import { describe, expect, it } from 'bun:test'
import { planAgLatestContent } from '../proxy/backends/antigravityHistory'
import type { AgRequest } from '../proxy/backends/antigravityProtocol'

const limit = 150_620
const tokens = 52_000

function latest(results: string[]): AgRequest {
  const calls = results.map((_, index) => ({ type: 'tool_use' as const, id: `tool-${index}`, name: 'read', input: { path: `/tmp/${index}` } }))
  return {
    model: 'gemini-4-neon-high',
    tools: [],
    stream: true,
    messages: [
      { role: 'user', content: 'Inspect these files.' },
      { role: 'assistant', content: calls },
      { role: 'user', content: results.map((content, index) => ({ type: 'tool_result' as const, tool_use_id: `tool-${index}`, content })) },
    ],
  }
}

describe('lossless newest-turn merge regressions', () => {
  it.each([250_000, 400_000])('keeps a middle mark in one %d-byte newest tool result', size => {
    const mark = `MID-${size}`
    const content = 'x'.repeat(Math.floor(size / 2)) + mark + 'x'.repeat(Math.ceil(size / 2))
    const steps = planAgLatestContent(latest([content]), [], '', limit, tokens, 1_000_000, true)!
    const joined = steps.join('\n')
    expect(joined).toContain(mark)
    expect(joined).not.toContain('omitted by Meridian')
  })

  it('keeps marks in all three 60 KB newest tool results', () => {
    const results = [0, 1, 2].map(index => 'r'.repeat(30_000) + `MID-60-${index}` + 'r'.repeat(30_000))
    const steps = planAgLatestContent(latest(results), [], '', limit, tokens, 1_000_000, true)!
    const joined = steps.join('\n')
    for (const index of [0, 1, 2]) expect(joined).toContain(`MID-60-${index}`)
    expect(joined).not.toContain('omitted by Meridian')
  })
})

it('keeps a middle mark in a live delta payload used by run.resume', () => {
  const content = 'd'.repeat(260_000) + 'LIVE-DELTA-MIDDLE' + 'd'.repeat(260_000)
  const request = latest([content])
  const steps = planAgLatestContent(request, [], '', limit, tokens, 1_000_000, true)!
  const joined = steps.join('\n')
  expect(joined).toContain('LIVE-DELTA-MIDDLE')
  expect(joined).not.toContain('omitted by Meridian')
})
