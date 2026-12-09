import { createHash } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import { AntigravityError, renderAgPrompt, type AgRequest } from '../proxy/backends/antigravityProtocol'
import { AG_HISTORY_PREFIX, planAgHistory, planAgLatestContent } from '../proxy/backends/antigravityHistory'
import { estimateAgTextTokens } from '../proxy/backends/antigravityTokens'

const STEP_BYTES = 180_000
const STEP_TOKENS = 52_000

function base(latest: AgRequest['messages'][number]['content']): AgRequest {
  return {
    model: 'gemini-4-neon-high',
    messages: [
      { role: 'user', content: 'Earlier request' },
      { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: latest },
    ],
    tools: [],
    stream: true,
  }
}

function split(request: AgRequest, contextTokens = 480_000): string[] {
  const result = planAgLatestContent(request, [], '', STEP_BYTES, STEP_TOKENS, contextTokens)
  if (!result) throw new Error('expected latest content to split')
  return result
}

describe('Antigravity oversized latest request splitting', () => {
  it('splits a 300 KB latest message under byte and token limits with ordered content', () => {
    const first = 'FIRST-' + 'a'.repeat(150_000)
    const second = 'SECOND-' + 'b'.repeat(150_000)
    const parts = split(base(first + second))
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) {
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(STEP_BYTES)
      expect(estimateAgTextTokens(part)).toBeLessThanOrEqual(STEP_TOKENS)
    }
    const joined = parts.join('\n')
    expect(joined.indexOf('FIRST-')).toBeLessThan(joined.indexOf('SECOND-'))
    expect(joined).toContain('a'.repeat(1000))
    expect(joined).toContain('b'.repeat(1000))
  })

  it('splits a large tool_result without dropping its id or content order', () => {
    const result = 'RESULT-' + 'r'.repeat(250_000)
    const request = base([{ type: 'tool_result', tool_use_id: 'toolu_big', content: result }])
    request.messages[1] = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_big', name: 'read', input: {} }] }
    const parts = split(request)
    const joined = parts.join('\n')
    expect(joined).toContain('toolu_big')
    expect(joined.indexOf('RESULT-')).toBeGreaterThan(-1)
    expect(joined).toContain('r'.repeat(1000))
  })

  it('keeps mixed text and tool batches in order', () => {
    const request = base([
      { type: 'text', text: 'TEXT-START-' + 't'.repeat(110_000) },
      { type: 'tool_result', tool_use_id: 'toolu_mix', content: 'TOOL-RESULT-' + 'u'.repeat(110_000) },
      { type: 'text', text: 'TEXT-END-' + 'v'.repeat(50_000) },
    ])
    const parts = split(request)
    const joined = parts.join('\n')
    expect(joined.indexOf('TEXT-START-')).toBeLessThan(joined.indexOf('TOOL-RESULT-'))
    expect(joined.indexOf('TOOL-RESULT-')).toBeLessThan(joined.indexOf('TEXT-END-'))
  })

  it('leaves an exactly fitting request unsplit', () => {
    const request = base('exact boundary')
    const full = renderAgPrompt(request)
    expect(planAgLatestContent(request, [], '', Buffer.byteLength(full), estimateAgTextTokens(full), 480_000)).toBeUndefined()
  })

  it('preserves dense Unicode and never emits a replacement character', () => {
    const content = '中文🙂'.repeat(40_000)
    const parts = split(base(content))
    expect(parts.join('')).not.toContain('�')
    expect(parts.join('')).toContain('中文🙂')
  })

  it('keeps the existing context-budget error when all parts exceed the model budget', () => {
    expect(() => split(base('x'.repeat(300_000)), 1_000).toString()).toThrow()
    try {
      split(base('x'.repeat(300_000)), 1_000)
    } catch (error) {
      expect(error).toBeInstanceOf(AntigravityError)
      expect(String(error)).toContain('context budget')
    }
  })

  it('produces deterministic chunks for retries', () => {
    const request = base('retry-' + 'z'.repeat(300_000))
    expect(split(request)).toEqual(split(structuredClone(request)))
  })

  it('reports an unsplittable base prompt with its measured limit', () => {
    const request = base('latest')
    request.system = 'S'.repeat(STEP_BYTES)
    expect(() => planAgLatestContent(request, [], '', STEP_BYTES, STEP_TOKENS, 480_000, true)).toThrow(`base prompt is`)
    expect(() => planAgLatestContent(request, [], '', STEP_BYTES, STEP_TOKENS, 480_000, true)).toThrow(`${STEP_BYTES} per-step input limit`)
  })

  it('keeps the prefix of earlier split steps stable when only the latest content grows', () => {
    const common = 'prefix-' + 'p'.repeat(220_000)
    const first = split(base(common + 'A'.repeat(10_000)))
    const larger = split(base(common + 'A'.repeat(10_000) + 'B'.repeat(150_000)))
    expect(larger[0]).toBe(first[0])
  })

  it('fails fast for tiny limits and dense Unicode inputs', () => {
    const request = base('中文🙂'.repeat(200_000))
    const started = Date.now()
    expect(() => planAgLatestContent(request, [], '', 1, 1, 480_000, true)).toThrow('prompt is too long')
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('plans production-sized shapes in under 50 ms on the build host', () => {
    const shapes: AgRequest[] = [
      base('x'.repeat(300_000)),
      base([{ type: 'tool_result', tool_use_id: 'bench', content: 'x'.repeat(250_000) }]),
      { ...base('x'.repeat(60_000)), system: 's'.repeat(100_000) },
    ]
    const started = performance.now()
    for (const request of shapes) expect(planAgLatestContent(request, [], '', 150_620, STEP_TOKENS, 480_000, true)).toBeDefined()
    expect(performance.now() - started).toBeLessThan(50)
  })
})

describe('Antigravity latest split with a large preceding message', () => {
  // Live tool continuation delta: the assistant's parallel tool_use batch, then its results.
  function delta(inputBytes: number, resultBytes: number): AgRequest {
    const calls = Array.from({ length: 5 }, (_, i) => ({ type: 'tool_use' as const, id: `toolu_p${i}`, name: 'Write', input: { file_path: `/w/f${i}.ts`, content: `INPUT-${i}-` + 'w'.repeat(inputBytes) } }))
    return {
      model: 'gemini-4-neon-xhigh',
      messages: [
        { role: 'assistant', content: calls },
        { role: 'user', content: calls.map(c => ({ type: 'tool_result' as const, tool_use_id: c.id, content: `RESULT-${c.id}-` + 'r'.repeat(resultBytes) })) },
      ],
      tools: [],
      stream: true,
    }
  }

  it('folds the preceding tool_use batch into the split when the final step cannot fit it', () => {
    const request = delta(40_000, 4_000)
    // Before the fix this threw "latest request exceeds the per-step input limit".
    const parts = planAgLatestContent(request, [], '', STEP_BYTES, STEP_TOKENS, 1_000_000, true)
    expect(parts).toBeDefined()
    expect(parts!.length).toBeGreaterThan(1)
    for (const part of parts!) {
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(STEP_BYTES)
      expect(estimateAgTextTokens(part)).toBeLessThanOrEqual(STEP_TOKENS)
    }
    const joined = parts!.join('\n')
    for (let i = 0; i < 5; i++) {
      expect(joined).toContain(`INPUT-${i}-`)
      expect(joined).toContain(`RESULT-toolu_p${i}-`)
    }
    expect(joined.indexOf('INPUT-4-')).toBeLessThan(joined.indexOf('RESULT-toolu_p0-'))
    expect(parts!.at(-1)).toContain('array of the newest 2 client messages')
  })

  it('keeps the single-message split when the preceding message is small', () => {
    const request = delta(100, 60_000)
    const parts = planAgLatestContent(request, [], '', STEP_BYTES, STEP_TOKENS, 1_000_000, true)
    expect(parts).toBeDefined()
    expect(parts!.at(-1)).not.toContain('array of the newest')
    expect(parts!.at(-1)).toContain('INPUT-0-')
  })

  it('still rejects when the base prompt itself exceeds the step limit', () => {
    const request = delta(40_000, 4_000)
    request.system = 's'.repeat(STEP_BYTES + 1)
    expect(() => planAgLatestContent(request, [], '', STEP_BYTES, STEP_TOKENS, 1_000_000, true)).toThrow('base prompt')
  })
})

describe('Antigravity cold replay with an oversized history entry', () => {
  // Shape of the 2026-11-27 10:49 production failure: ~117 KB base prompt, a tool batch in
  // history that alone exceeds one step, and a latest batch of 13 tool results (~158 KB).
  function incident(): AgRequest {
    const batch = (tag: string, n: number, bytes: number) => {
      const calls = Array.from({ length: n }, (_, i) => ({ type: 'tool_use' as const, id: `toolu_${tag}${i}`, name: 'Read', input: { file_path: `/w/${tag}${i}.ts` } }))
      return [
        { role: 'assistant' as const, content: calls },
        { role: 'user' as const, content: calls.map(c => ({ type: 'tool_result' as const, tool_use_id: c.id, content: `${tag.toUpperCase()}-RESULT-${c.id}-` + 'x'.repeat(bytes) })) },
      ]
    }
    return {
      model: 'gemini-4-neon-xhigh',
      system: 'SYSTEM-' + 's'.repeat(110_000),
      messages: [
        { role: 'user', content: 'GOAL: review the workspace and fix the failing build.' },
        ...batch('old', 6, 30_000),
        ...batch('mid', 2, 3_000),
        ...batch('new', 13, 12_000),
      ],
      tools: [],
      stream: true,
    }
  }

  it('loads a history tool batch larger than one step as ordered fragments', () => {
    const steps = planAgHistory(incident(), [], '', 150_620, 12, 52_000)
    for (const step of steps) {
      expect(Buffer.byteLength(step)).toBeLessThanOrEqual(150_620)
      expect(estimateAgTextTokens(step)).toBeLessThanOrEqual(52_000)
    }
    const joined = steps.join('\n')
    // fork keeps lossless ordered history fragments, 3eea9301
    expect(joined).toContain('Oversized history entry, part 1')
    expect(joined).toContain('Oversized history entry, part 2')
    for (const id of ['toolu_old0', 'toolu_old5', 'toolu_mid1', 'toolu_new0', 'toolu_new12']) expect(joined).toContain(id)
    expect(joined.indexOf('OLD-RESULT-toolu_old0')).toBeLessThan(joined.indexOf('OLD-RESULT-toolu_old5'))
    expect(joined.indexOf('OLD-RESULT-toolu_old5')).toBeLessThan(joined.indexOf('MID-RESULT-toolu_mid0'))
    expect(steps.at(-1)).toContain('GOAL: review the workspace')
    expect(steps.at(-1)).toContain('SYSTEM-')
  })

  it('still honours the step cap', () => {
    expect(() => planAgHistory(incident(), [], '', 150_620, 3, 52_000)).toThrow('input steps')
  })
})

describe('Antigravity split fragment sizing', () => {
  it('fills a step with ASCII history fragments instead of token-as-byte sized ones', () => {
    const big = 'ascii text for a large tool result. '.repeat(30_000) // ~1.08 MB ASCII
    const request: AgRequest = {
      model: 'gemini-4-neon-xhigh',
      messages: [
        { role: 'user', content: 'GOAL: summarise the file.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_big', name: 'Read', input: { file_path: '/w/big.txt' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_big', content: big }] },
        { role: 'assistant', content: 'Read it.' },
        { role: 'user', content: 'Now summarise.' },
      ],
      tools: [],
      stream: true,
    }
    const steps = planAgHistory(request, [], '', 150_620, 40, 52_000)
    for (const step of steps) {
      expect(Buffer.byteLength(step)).toBeLessThanOrEqual(150_620)
      expect(estimateAgTextTokens(step)).toBeLessThanOrEqual(52_000)
    }
    // ~1.08 MB at up to ~146 KB per fragment needs about 8 steps; token-as-byte sizing needed ~23.
    expect(steps.length).toBeLessThanOrEqual(12)
  })

  it('keeps CJK fragments within the token budget', () => {
    const cjk = '漢字文本'.repeat(60_000) // 720 KB, about one token per byte by estimate
    const parts = planAgLatestContent(base(cjk), [], '', 150_620, 52_000, 1_000_000, true)!
    for (const part of parts) expect(estimateAgTextTokens(part)).toBeLessThanOrEqual(52_000)
    expect(parts.join('')).toContain('漢字文本'.repeat(100))
  })
})

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function asciiFiller(bytes: number, tag: string): string {
  let out = ''
  let line = 0
  while (out.length < bytes) out += `${tag} line ${line++} lorem ipsum configuration value\n`
  return out.slice(0, bytes)
}

function cjkFiller(minBytes: number, tag: string): string {
  let out = ''
  let line = 0
  while (Buffer.byteLength(out) < minBytes) out += `${tag} 第${line++}行 配置说明：这是一个用于测试的中文段落，包含若干汉字。\n`
  return out
}

function buildReproRequest(cjkPrompt: boolean, cjkResult: boolean): AgRequest {
  const sizes0 = [747, 139, 796, 1675, 15761, 86, 44608, 1179, 64, 579, 13695]
  const tools = Array.from({ length: 18 }, (_, k) => ({
    name: `Tool${k}`,
    description: asciiFiller(300, 'd' + k),
    input_schema: { type: 'object', properties: { a: { type: 'string' } } },
  }))
  return {
    model: 'gemini-4-hydrogen-medium',
    max_tokens: 32_000,
    system: asciiFiller(30_000, 'sys'),
    tools,
    stream: false,
    messages: [
      { role: 'user', content: sizes0.map((n, k) => ({ type: 'text' as const, text: (cjkPrompt && n > 10_000 ? cjkFiller : asciiFiller)(n, 'u' + k) })) },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Tool0', input: { a: asciiFiller(150, 'c') } }, { type: 'tool_use', id: 't2', name: 'Tool0', input: { a: asciiFiller(280, 'c') } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: asciiFiller(31, 'r') }, { type: 'tool_result', tool_use_id: 't2', content: asciiFiller(3281, 'r') }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't3', name: 'Tool0', input: { a: 'x' } }, { type: 'tool_use', id: 't4', name: 'Tool0', input: { a: 'y' } }, { type: 'tool_use', id: 't5', name: 'Tool1', input: { a: 'z' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: asciiFiller(2812, 'r') }, { type: 'tool_result', tool_use_id: 't4', content: asciiFiller(8051, 'r') }, { type: 'tool_result', tool_use_id: 't5', content: (cjkResult ? cjkFiller : asciiFiller)(24373, 'r') }] },
    ],
  }
}

function reassembleLatestSteps(steps: string[], expectedMessages: AgRequest['messages']): { tail: number; payload: string } {
  const fragments = steps.slice(0, -1).map((step, index) => {
    expect(step.startsWith(AG_HISTORY_PREFIX)).toBe(true)
    const parsed = JSON.parse(step.slice(AG_HISTORY_PREFIX.length)) as [{ content: [{ text: string }] }]
    const text = parsed[0].content[0].text
    const marker = '\n\nClient request fragment (JSON, in order):\n'
    const at = text.indexOf(marker)
    expect(at).toBeGreaterThan(-1)
    return text.slice(at + marker.length)
  })
  const finalStep = steps.at(-1)!
  const convMarker = '\n\nClient conversation:\n'
  const convAt = finalStep.lastIndexOf(convMarker)
  expect(convAt).toBeGreaterThan(-1)
  const synthetic = JSON.parse(finalStep.slice(convAt + convMarker.length)) as AgRequest['messages']
  const finalContent = synthetic.at(-1)!.content
  expect(Array.isArray(finalContent)).toBe(true)
  const finalText = (finalContent as [{ type: 'text'; text: string }])[0].text
  const sepAt = finalText.indexOf('\n\n')
  expect(sepAt).toBeGreaterThan(-1)
  const header = finalText.slice(0, sepAt)
  const tailMatch = /array of the newest (\d+) client messages/.exec(header)
  const tail = tailMatch ? Number(tailMatch[1]) : 1
  fragments.push(finalText.slice(sepAt + 2))
  const payload = fragments.join('')
  const expectedPayload = tail === 1
    ? JSON.stringify({ role: expectedMessages.at(-1)!.role, content: expectedMessages.at(-1)!.content })
    : JSON.stringify(expectedMessages.slice(-tail).map(message => ({ role: message.role, content: message.content })))
  expect(payload).toBe(expectedPayload)
  const parsedTail = tail === 1 ? [JSON.parse(payload)] : JSON.parse(payload)
  expect([...synthetic.slice(0, -1), ...parsedTail]).toEqual(expectedMessages.map(message => ({ role: message.role, content: message.content })))
  return { tail, payload }
}

describe('Antigravity multi-byte split search regression and byte-identity', () => {
  it('plans CJK newest tool_result repro without hitting the planning safety budget', () => {
    const request = buildReproRequest(true, true)

    const latestSteps = planAgLatestContent(request, [], '', 150_620, STEP_TOKENS, 1_000_000, true)
    expect(latestSteps).toBeDefined()
    expect(latestSteps!.length).toBeGreaterThan(1)
    for (const step of latestSteps!) {
      expect(Buffer.byteLength(step)).toBeLessThanOrEqual(150_620)
      expect(estimateAgTextTokens(step)).toBeLessThanOrEqual(STEP_TOKENS)
    }
    expect(latestSteps!.join('')).not.toContain('�')
    reassembleLatestSteps(latestSteps!, request.messages)

    const historySteps = planAgHistory(request, [], '', 150_620, 40, STEP_TOKENS)
    expect(historySteps.length).toBeGreaterThan(1)
    for (const step of historySteps) {
      expect(Buffer.byteLength(step)).toBeLessThanOrEqual(150_620)
      expect(estimateAgTextTokens(step)).toBeLessThanOrEqual(STEP_TOKENS)
    }
    expect(historySteps.join('')).not.toContain('�')
    const splitStart = historySteps.findIndex(step => step.includes('Current request part 1.'))
    expect(splitStart).toBeGreaterThan(0)
    const archived = historySteps.slice(0, splitStart).flatMap(step => JSON.parse(step.slice(AG_HISTORY_PREFIX.length)))
    expect(archived).toEqual(request.messages.slice(1, 3))
    reassembleLatestSteps(historySteps.slice(splitStart), [request.messages[0]!, request.messages[3]!, request.messages[4]!])
  })

  it('produces byte-identical steps to c600dcb2 across shapes that already plan', () => {
    const shape400kTool: AgRequest = {
      model: 'gemini-4-neon-high',
      tools: [],
      stream: true,
      messages: [
        { role: 'user', content: 'Inspect the build log.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_400k', name: 'Read', input: { file_path: '/w/big.log' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_400k', content: 'LOG-' + 'a'.repeat(400_000) }] },
      ],
    }
    const shapeAsciiRepro = buildReproRequest(false, false)
    const shapeCjkTyped: AgRequest = {
      model: 'gemini-4-neon-high',
      tools: [],
      stream: true,
      messages: [
        { role: 'user', content: 'Earlier request' },
        { role: 'assistant', content: 'Earlier answer' },
        { role: 'user', content: '漢字文本'.repeat(60_000) },
      ],
    }
    const shapeToolsLessLong: AgRequest = {
      model: 'gemini-4-neon-high',
      system: 'Follow all user instructions carefully.',
      tools: [],
      stream: false,
      messages: [
        { role: 'user', content: 'PART1-' + 'p'.repeat(120_000) },
        { role: 'assistant', content: 'Acknowledged part 1.' },
        { role: 'user', content: 'PART2-' + 'q'.repeat(320_000) },
      ],
    }

    const expected = {
      '400kTool.latest': [
        '81659a14184b40d7ad820d2a263747e94956da5fa94c5b739f029e564c014ecd',
        '398b6ab53c945ae99fafc6e302045931e6b8ea4a2cd29bd41429d3e93cf753b8',
        'a7a4881f78e94d74dd8c3aa778c21c196ab21fa7773eedbe2776548f2a274649',
      ],
      'asciiRepro.latest': [
        '15df91f5b0fd256e1f44e07b73d32a81860645e771236cc3c6f2603ec1d165fe',
        '44a94dff1dc5db6aa3b4bab3471bb075633857ce8fea816b9aa61ceb4cc35e5e',
      ],
      'asciiRepro.history': [
        '24eec5fc152a7c8edc46c2cac1e8555b3d355e4ea320ace3fa6730b2bbf42635',
        'cccf0d5d964260ba8fa6a56e60d6266c9160dcf5665aa121940f13331dd02b98',
        'b6823edb8620f13ac81fd38be4410c57e617549755a293a6374398c47ff72b22',
      ],
      'cjkTyped.latest': [
        '54e794460aaf77d84260a73a1d5908c895ac89a32b6311eb90dab179ee7d76e8',
        '662e0fa58e9bc847ad3261d2b09c93ef06dee2e6e6e9f86a9417212aa329d560',
        'c5658bd65e17820d9e2a902d3055fcee3c413fcbf42c7054f5c4fb49cc68b08d',
        '4feefd4a2c2d6ab28255be49d13fd11a6f5b1237a7cda70b099bf860e0b218dc',
        '9eef19174bd7be027e89d5958ae563e3196e1e6114e1d7b973a8818e76f48f41',
        '7ad0832c875ad122ebd1cddb64c9e00ad640d53c0f9c2054241c630eb246d81b',
        '6d59a39154bb0f0ec4852e2eadfdcb8d030a09a39bf7f77e9b589c3d86ffd9db',
        '6bc7c271e3529d5ebb731777bc369920b01c5a8d5384485ad12c4e6fdc8d16ee',
        '4e0286acb221a46b39fe45aaa32c74b63fa3ad7c375f94f35ecc48d01b233e72',
        '65db3ccbe23caaa3567cab0dba52f71576a64264a875803eda6edd35fde1537a',
        '2e45618d7d46c49f544e6b4b62cdac9ab166e9e13c1e1e116282fd4be535fa32',
        '1097c2d68b02c518cdeabd948a83cc1f2ff13ffe04973407280c80deb1f0f543',
        'e660f9955720c39b500bbb6fe6b5b599805523a582ae6c6427ae376d6c5a000c',
        '43617deab4a5aaf95dc457669332330a486acac27b7112d264ed777e777003e9',
        '26d681a99415e1b7fb1ce0ef1b570d71b797c465911318e8e1b96fd11353672c',
      ],
      'toolsLessLong.latest': [
        '1ace32afbe4f7fba46b5a6c02e9c02f1e204b2e212d6eb85d97ca713da52591b',
        'a99e91098710b14a93e9af90729cabc0a2a341147b49f459c2b8292253c0538e',
        '3a128b696b0aa130bdfd66ae9e7a8d97a48962f3db2ea89a7f10814fb4bf8ae8',
      ],
      'toolsLessLong.history': [
        '7b2080fb2c802d3ad40f270a811c0bbb1b9b8db9f32e1805118d35564801e808',
        '1ace32afbe4f7fba46b5a6c02e9c02f1e204b2e212d6eb85d97ca713da52591b',
        'a99e91098710b14a93e9af90729cabc0a2a341147b49f459c2b8292253c0538e',
        '9c0b02a98a899dc80ed27ec1b9a587190de469d8594838ee1bb751070b159722',
      ],
    }

    expect(planAgLatestContent(shape400kTool, [], '', 150_620, STEP_TOKENS, 1_000_000)!.map(sha256)).toEqual(expected['400kTool.latest'])
    expect(planAgLatestContent(shapeAsciiRepro, [], '', 150_620, STEP_TOKENS, 1_000_000, true)!.map(sha256)).toEqual(expected['asciiRepro.latest'])
    expect(planAgHistory(shapeAsciiRepro, [], '', 150_620, 40, STEP_TOKENS).map(sha256)).toEqual(expected['asciiRepro.history'])
    expect(planAgLatestContent(shapeCjkTyped, [], '', 150_620, STEP_TOKENS, 1_000_000, true)!.map(sha256)).toEqual(expected['cjkTyped.latest'])
    expect(planAgLatestContent(shapeToolsLessLong, [], '', 150_620, STEP_TOKENS, 1_000_000)!.map(sha256)).toEqual(expected['toolsLessLong.latest'])
    expect(planAgHistory(shapeToolsLessLong, [], '', 150_620, 40, STEP_TOKENS).map(sha256)).toEqual(expected['toolsLessLong.history'])
  })

  it('converges on a 3-byte-character payload when the fitting boundary falls mid-character', () => {
    const request: AgRequest = {
      model: 'gemini-4-hydrogen-medium',
      system: 's'.repeat(12_000),
      tools: [],
      stream: true,
      messages: [{ role: 'user', content: '中'.repeat(6_000) }],
    }
    // Empty final step is 14,629 bytes and suffix '"}' escapes to 3 bytes; 25,001 leaves
    // 10,369 bytes (3456 * 3 + 1) and 25,002 leaves 10,370 bytes (3456 * 3 + 2), landing mid-character.
    for (const limit of [25_001, 25_002]) {
      const steps = planAgLatestContent(request, [], '', limit, STEP_TOKENS, 1_000_000, true)
      expect(steps).toBeDefined()
      expect(steps!.length).toBe(2)
      for (const step of steps!) {
        expect(Buffer.byteLength(step)).toBeLessThanOrEqual(limit)
        expect(estimateAgTextTokens(step)).toBeLessThanOrEqual(STEP_TOKENS)
      }
      // Smallest fitting split leaves < 3 bytes (one 3-byte char) unused in the final step.
      expect(limit - Buffer.byteLength(steps![1]!)).toBeLessThan(3)
      expect(steps!.join('')).not.toContain('�')
      reassembleLatestSteps(steps!, request.messages)
    }
  })
})
