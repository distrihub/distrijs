import { describe, expect, it } from 'vitest'
import type { DistriFnTool } from '@distri/core'
import { wrapTools } from '../utils/toolWrapper'

describe('wrapTools', () => {
  it('keeps what the engine reads: waits_on_person and is_final', () => {
    const tool = { name: 'confirm_plan', type: 'function', description: 'd', parameters: {}, handler: async () => 'ok', waits_on_person: 'approval', is_final: false } as DistriFnTool
    const [w] = wrapTools([tool]) as Array<Record<string, unknown>>
    expect(w.waits_on_person).toBe('approval')
    expect(w.is_final).toBe(false)
    const [plain] = wrapTools([{ ...tool, waits_on_person: undefined, is_final: undefined }]) as Array<Record<string, unknown>>
    expect('waits_on_person' in plain).toBe(false)
    expect('is_final' in plain).toBe(false)
  })
})
