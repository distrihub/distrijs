import { describe, expect, it } from 'vitest'
import type { DistriChatMessage, DistriEvent } from '@distri/core'
import { buildTranscript, type TranscriptStepsBlock } from '../chat/transcript'
import { createChatStore, mergeToolCallsEvent } from '../chat/chatStore'

/**
 * T8377: with two tabs on one run, the same `tool_calls` event arrived again on
 * every poll and the chat's step list drew one row per copy, all with the key
 * `steps-<call id>`: about 13.8k React duplicate-key warnings.
 */
function calls(ids: string[], input: Record<string, unknown> = {}): DistriEvent {
  return {
    type: 'tool_calls',
    data: { tool_calls: ids.map((id) => ({ tool_call_id: id, tool_name: 'lookup', input })) },
  } as DistriEvent
}

const steps = (messages: DistriChatMessage[]) =>
  buildTranscript(messages).filter((b): b is TranscriptStepsBlock => b.kind === 'steps')

describe('steps deduped by call id', () => {
  it('buildTranscript draws a repeated call once, where it first showed, with its newest copy: keys are unique', () => {
    const blocks = steps([calls(['a'], { v: 1 }), calls(['b']), calls(['a'], { v: 2 }), calls(['a', 'c'])])
    expect(blocks.map((b) => b.key)).toEqual(['steps-a', 'steps-b', 'steps-c'])
    expect(blocks[0].toolCalls).toEqual([{ tool_call_id: 'a', tool_name: 'lookup', input: {} }])
    // 'a' arrived three times: its row shows the newest copy.
    const first = steps([calls(['a'], { v: 1 }), calls(['a'], { v: 2 })])
    expect(first).toHaveLength(1)
    expect(first[0].toolCalls[0].input).toEqual({ v: 2 })
    const keys = blocks.map((b) => b.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('mergeToolCallsEvent: a repeated event replaces its copy in place; an overlapping one takes its calls out', () => {
    const other = { id: 'm1', role: 'user', parts: [{ part_type: 'text', data: 'hi' }] } as DistriChatMessage
    let messages: DistriChatMessage[] = [calls(['a'], { v: 1 }), other]
    messages = mergeToolCallsEvent(messages, calls(['a'], { v: 2 }) as DistriEvent)
    expect(messages).toHaveLength(2)
    expect((messages[0] as Extract<DistriEvent, { type: 'tool_calls' }>).data.tool_calls[0].input).toEqual({ v: 2 })
    messages = mergeToolCallsEvent(messages, calls(['a', 'b']) as DistriEvent)
    expect(messages).toHaveLength(2) // the old [a] went, [a, b] appended
    expect(messages[1]).toMatchObject({ data: { tool_calls: [{ tool_call_id: 'a' }, { tool_call_id: 'b' }] } })
  })

  it('the chat store keeps one copy of a tool_calls event that arrives on every poll', () => {
    const store = createChatStore()
    for (let i = 0; i < 50; i++) store.getState().addMessage(calls(['call_sq0X']))
    const toolEvents = store.getState().messages.filter((m) => (m as DistriEvent).type === 'tool_calls')
    expect(toolEvents).toHaveLength(1)
    expect(steps(store.getState().messages).map((b) => b.key)).toEqual(['steps-call_sq0X'])
  })

  it('a reloaded thread (calls in stored messages) also draws the newest copy of a repeated call', () => {
    const stored = (v: number) =>
      ({
        id: `m${v}`,
        role: 'assistant',
        parts: [{ part_type: 'tool_call', data: { tool_call_id: 'a', tool_name: 'lookup', input: { v } } }],
      }) as DistriChatMessage
    const blocks = steps([stored(1), stored(2)])
    expect(blocks.map((b) => b.key)).toEqual(['steps-a'])
    expect(blocks[0].toolCalls[0].input).toEqual({ v: 2 })
  })
})

