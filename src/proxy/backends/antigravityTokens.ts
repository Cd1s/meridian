import { blocks, renderAgPrompt, type AgBlock, type AgMessage, type AgRequest } from './antigravityProtocol'

/**
 * Estimated tokens per character class. ASCII is byte/4; 2-byte UTF-8 (U+0080-U+07FF: Latin Extended, Greek,
 * Cyrillic, Hebrew, Arabic...) is 0.75 per char; 3-byte (CJK, kana, Hangul, Thai, symbols) is 1.8 per char;
 * 4-byte (emoji) is 1 per UTF-8 byte. Measured on agy 1.5.17, 2026-12-30, tokens per 3-byte char: Chinese prose
 * 0.74-0.78 on Gemini 4 and 1.22 on Claude Sonnet 5.5; Japanese, Korean and Thai 0.30-1.35; uniformly random Han, the worst case,
 * 2.1. At 1.8 even random Han in a 52,000-token step stays below the ~64,000-token single-step cutoff.
 */
export function agTextTokenWeight(text: string): number {
  let ascii = 0, twoByte = 0, threeByte = 0, surrogates = 0
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (code <= 0x7f) ascii++
    else if (code <= 0x7ff) twoByte++
    else if (code >= 0xd800 && code <= 0xdfff) surrogates++
    else threeByte++
  }
  // Integer numerator: weights of concatenated text must add up exactly.
  return (ascii * 5 + twoByte * 15 + threeByte * 36 + surrogates * 40) / 20
}
export function estimateAgTextTokens(text: string): number { return Math.ceil(agTextTokenWeight(text)) }

export const AG_IMAGE_TOKENS = 1568
/** Client image blocks, including those inside tool results: each adds AG_IMAGE_TOKENS to an estimate. */
export function countAgImages(messages: AgMessage[]): number {
  let images = 0
  for (const message of messages) for (const block of blocks(message)) {
    if (block.type === 'image') images++
    if (block.type === 'tool_result' && Array.isArray(block.content)) images += block.content.filter(part => part.type === 'image').length
  }
  return images
}

/** Planning estimate only: agy exposes neither its tokenizer nor hidden harness context. */
export function estimateAgTokens(request: AgRequest, continuation = false, nativeTools: string[] = [], suffix = "") {
  let unprocessedMedia = 0
  function attachment(block: Exclude<AgBlock, { type: 'tool_use' | 'tool_result' }>): { type: 'text'; text: string } {
    if (block.type === 'text') return block
    if (block.type === 'image') return { type: 'text', text: '[image attachment]' }
    if (block.type === 'document' && block.source.media_type === 'text/plain') return { type: 'text', text: block.source.type === 'text' ? block.source.data : Buffer.from(block.source.data, 'base64').toString('utf8') }
    // No fetching, rendering or transcription in the count endpoint. Their
    // content is explicitly excluded, instead of counting binary base64 as text.
    unprocessedMedia++
    return { type: 'text', text: `[${block.type} attachment: preprocessing unavailable to token estimate]` }
  }
  const messages: AgMessage[] = request.messages.map(message => ({ ...message, content: blocks(message).map(block => {
    if (block.type === 'tool_use') return block
    if (block.type === 'tool_result') return Array.isArray(block.content) ? { ...block, content: block.content.map(attachment) } : block
    return attachment(block)
  }) }))
  return {
    input_tokens: estimateAgTextTokens(renderAgPrompt({ ...request, messages }, nativeTools, { continuation }) + suffix) + countAgImages(request.messages) * AG_IMAGE_TOKENS,
    estimated: true,
    estimation: { method: 'ascii/4-plus-2byte*0.75-plus-3byte*1.8-plus-4byte-utf8-bytes', image_tokens_per_attachment: AG_IMAGE_TOKENS, includes_cli_context: false, exact_tokenizer_available: false, excluded_unprocessed_media: unprocessedMedia },
  }
}
