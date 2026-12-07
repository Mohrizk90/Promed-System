import { describe, it, expect, vi } from 'vitest'
import { amountOf, decideAutoSave } from './policy.js'
import { prepareUiMessages } from './run.js'
import { createTools, PAGES } from './tools.js'
import { speakableText } from '../../agent/speak.js'

describe('smart confirm policy', () => {
  it('auto-saves a clear new entry under the limit', () => {
    const r = decideAutoSave({ kind: 'record_entries', payload: {}, amount: 450, confident: true, limit: 5000 })
    expect(r.save).toBe(true)
  })
  it('waits at or above the limit', () => {
    expect(decideAutoSave({ kind: 'record_entries', payload: {}, amount: 5000, limit: 5000 }).save).toBe(false)
    expect(decideAutoSave({ kind: 'client_payment', payload: {}, amount: 12000, limit: 5000 }).save).toBe(false)
  })
  it('always waits for edits, deletes and unlinks, whatever the amount', () => {
    for (const kind of ['update_record', 'delete_record', 'unlink_records']) {
      expect(decideAutoSave({ kind, payload: {}, amount: 1 }).save).toBe(false)
    }
  })
  it('waits for a batch that hides an edit', () => {
    const payload = { operations: [{ kind: 'record_entries', payload: {} }, { kind: 'update_record', payload: {} }] }
    expect(decideAutoSave({ kind: 'batch', payload, amount: 10 }).save).toBe(false)
  })
  it('waits when the agent guessed', () => {
    expect(decideAutoSave({ kind: 'record_entries', payload: {}, amount: 10, confident: false }).save).toBe(false)
  })
  it('limit 0 means always ask; missing limit uses the 5,000 default', () => {
    expect(decideAutoSave({ kind: 'record_entries', payload: {}, amount: 1, limit: 0 }).save).toBe(false)
    expect(decideAutoSave({ kind: 'record_entries', payload: {}, amount: 4999, limit: null }).save).toBe(true)
    expect(decideAutoSave({ kind: 'record_entries', payload: {}, amount: 5001, limit: undefined }).save).toBe(false)
  })
  it('measures amounts per kind', () => {
    expect(amountOf('record_entries', { entries: [{ amount: 200 }, { amount: '300' }] })).toBe(500)
    expect(amountOf('record_sale', { lines: [{ quantity: 2, unit_price: 100 }] })).toBe(200)
    expect(amountOf('record_sale', { lines: [] }, { total: 3955 })).toBe(3955)
    expect(amountOf('batch', { operations: [{ kind: 'client_payment', payload: { amount: 100 } }, { kind: 'record_entries', payload: { entries: [{ amount: 50 }] } }] })).toBe(150)
  })
})

describe('prepareUiMessages', () => {
  it('keeps file bytes only for the newest user message', () => {
    const msgs = [
      { id: '1', role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url: 'https://old', filename: 'old.png' }, { type: 'text', text: 'a' }] },
      { id: '2', role: 'assistant', parts: [{ type: 'text', text: 'ok' }] },
      { id: '3', role: 'user', parts: [{ type: 'file', mediaType: 'application/pdf', url: 'https://new', filename: 'new.pdf' }] },
    ]
    const out = prepareUiMessages(msgs)
    expect(out[0].parts[0]).toEqual({ type: 'text', text: '[Attached file: old.png]' })
    expect(out[2].parts[0].type).toBe('file')
  })
  it('replaces unreadable file types with a note', () => {
    const out = prepareUiMessages([{ id: '1', role: 'user', parts: [{ type: 'file', mediaType: 'application/zip', filename: 'x.zip' }] }])
    expect(out[0].parts[0].type).toBe('text')
  })
  it('keeps at most the last 40 messages, starting at a user message', () => {
    const msgs = Array.from({ length: 55 }, (_, i) => ({ id: String(i), role: i % 2 ? 'assistant' : 'user', parts: [{ type: 'text', text: 'x' }] }))
    const out = prepareUiMessages(msgs)
    expect(out).toHaveLength(39)
    expect(out[0].id).toBe('16')
    expect(out[0].role).toBe('user')
  })
  it('never starts with a cut-off tool call and drops failed (error-only) replies', () => {
    const call = { type: 'tool-find', toolCallId: 'c1', state: 'output-available', input: {}, output: [] }
    const failed = (id) => ({ id, role: 'assistant', parts: [{ type: 'data-agent-error', data: { code: 'generic' } }] })
    const msgs = [
      ...Array.from({ length: 39 }, (_, i) => ({ id: `h${i}`, role: i % 2 ? 'user' : 'assistant', parts: [call, { type: 'text', text: 'ok' }] })),
      failed('e1'), { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }, failed('e2'), { id: 'empty', role: 'assistant', parts: [] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'again' }] },
    ]
    const out = prepareUiMessages(msgs)
    expect(out[0].role).toBe('user')
    expect(out.some((m) => ['e1', 'e2', 'empty'].includes(m.id))).toBe(false)
    expect(out.at(-1).id).toBe('u2')
  })
})

function fakeDb({ dryOk = true, commitFails = false } = {}) {
  const calls = []
  return {
    calls,
    rpc: vi.fn(async (fn, args) => {
      calls.push(fn)
      if (fn === 'agent_dry_run') return dryOk ? { ok: true, result: { ids: [1] } } : { ok: false, error: 'Share over 100%' }
      if (fn === 'agent_stage') return 'action-1'
      if (fn === 'agent_commit') { if (commitFails) throw new Error('boom'); return { ok: true } }
      if (fn === 'agent_ask_data') return []
      return null
    }),
  }
}
const opts = { toolCallId: 't1', messages: [] }
const entry = (amount) => ({ entries: [{ kind: 'expense', amount, category_id: 1 }], summary: 'Fuel', confident: true })

describe('agent write path', () => {
  it('dry-runs, stages and commits a small clear entry', async () => {
    const db = fakeDb()
    const tools = createTools({ db, settings: { auto_save_limit: 5000 }, lists: { categories: [{ id: 1, name_en: 'Fuel', name_ar: 'بنزين' }] } })
    const out = await tools.record_money.execute(entry(300), opts)
    expect(out.status).toBe('saved')
    expect(db.calls).toEqual(expect.arrayContaining(['agent_dry_run', 'agent_stage', 'agent_commit']))
    expect(db.calls.indexOf('agent_dry_run')).toBeLessThan(db.calls.indexOf('agent_stage'))
  })
  it('stages but does not commit a large entry', async () => {
    const db = fakeDb()
    const tools = createTools({ db, settings: { auto_save_limit: 5000 }, lists: {} })
    const out = await tools.record_money.execute(entry(9000), opts)
    expect(out.status).toBe('pending')
    expect(out.action_id).toBe('action-1')
    expect(db.calls).not.toContain('agent_commit')
  })
  it('stages nothing when the dry run fails', async () => {
    const db = fakeDb({ dryOk: false })
    const tools = createTools({ db, settings: {}, lists: {} })
    const out = await tools.record_money.execute(entry(10), opts)
    expect(out.status).toBe('error')
    expect(out.error).toMatch(/Share/)
    expect(db.calls).not.toContain('agent_stage')
  })
  it('marks the action failed when commit throws', async () => {
    const db = fakeDb({ commitFails: true })
    const tools = createTools({ db, settings: {}, lists: {} })
    const out = await tools.record_money.execute(entry(10), opts)
    expect(out.status).toBe('error')
    expect(db.calls).toContain('agent_mark_failed')
  })
  it('open_page resolves ids and refuses a missing one', async () => {
    const tools = createTools({ db: fakeDb(), settings: {}, lists: {} })
    expect(await tools.open_page.execute({ page: 'project', id: 7 }, opts)).toEqual({ navigate: '/projects/7' })
    expect((await tools.open_page.execute({ page: 'project' }, opts)).error).toBeTruthy()
    expect(PAGES.money).toBe('/money')
  })
})

describe('speakableText', () => {
  it('drops markdown and code and keeps link labels', () => {
    expect(speakableText('**Saved** [fuel](/money)\n```sql\nselect 1\n```')).toBe('Saved fuel')
  })
  it('caps the length', () => {
    expect(speakableText('a'.repeat(2000))).toHaveLength(700)
  })
})

describe('aiErrorCode', () => {
  it('names Gemini key, quota and model failures', async () => {
    const { aiErrorCode, streamErrorText } = await import('./errors.js')
    expect(aiErrorCode({ statusCode: 400, message: 'API key not valid. Please pass a valid API key.' })).toBe('key_invalid')
    expect(aiErrorCode({ message: 'API key expired. Please renew the API key.' })).toBe('key_invalid')
    expect(aiErrorCode(new Error('GEMINI_API_KEY is not set on the server'))).toBe('key_missing')
    expect(aiErrorCode({ statusCode: 403, message: 'Requests from this API are blocked' })).toBe('key_blocked')
    expect(aiErrorCode({ statusCode: 429, message: 'Resource has been exhausted (e.g. check quota).' })).toBe('quota')
    expect(aiErrorCode({ message: 'Failed after 2 attempts', lastError: { statusCode: 503, message: 'The model is overloaded' } })).toBe('busy')
    expect(aiErrorCode({ statusCode: 404, message: 'models/x is not found for API version v1beta' })).toBe('model')
    expect(aiErrorCode(new TypeError('fetch failed'))).toBe('network')
    expect(aiErrorCode(new Error('column "x" does not exist'))).toBe(null)
    expect(streamErrorText(new Error('weird'))).toBe('AGENT_ERROR:generic')
  })

  it('keeps the error code on a failed reply so it is saved, and the model never sees it', async () => {
    const { withErrorPart } = await import('./errors.js')
    const { convertToModelMessages } = await import('ai')
    const msgs = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'record 500 for fuel' }] },
      { id: 'a1', role: 'assistant', parts: [] },
    ]
    const out = withErrorPart(msgs, 'busy')
    expect(out[1].parts).toEqual([{ type: 'data-agent-error', data: { code: 'busy', at: expect.any(String) } }])
    expect(msgs[1].parts).toEqual([])
    expect(withErrorPart(msgs, null)).toBe(msgs)
    expect(withErrorPart([msgs[0]], 'busy')).toEqual([msgs[0]])
    const model = await convertToModelMessages(out)
    expect(JSON.stringify(model)).not.toContain('agent-error')
  })
})

describe('AI usage log', () => {
  it('maps SDK and raw Gemini usage into rows', async () => {
    const { createUsageLog, fromGeminiMetadata } = await import('./usage.js')
    const saved = []
    const log = createUsageLog({ save: async (rows) => { saved.push(...rows) }, conversationId: 'c1' })
    log.report({ feature: 'chat', model: 'models/gemini-3.8-flash', usage: { inputTokens: 10000, inputTokenDetails: { cacheReadTokens: 8000 }, outputTokens: 120, outputTokenDetails: { reasoningTokens: 20 } } })
    log.report({ feature: 'document_scan', model: 'gemini-2.5-flash', usage: fromGeminiMetadata({ promptTokenCount: 900, candidatesTokenCount: 50, thoughtsTokenCount: 30 }) })
    log.report({ feature: 'nonsense', model: 'x', usage: { inputTokens: -5 } })
    await log.flush()
    expect(saved[0]).toMatchObject({ feature: 'chat', model: 'gemini-3.8-flash', conversation_id: 'c1', input_tokens: 10000, cached_tokens: 8000, output_tokens: 120, reasoning_tokens: 20 })
    expect(saved[1]).toMatchObject({ feature: 'document_scan', input_tokens: 900, output_tokens: 80, reasoning_tokens: 30 })
    expect(saved[2]).toMatchObject({ feature: 'other', input_tokens: 0 })
    await log.flush()
    expect(saved).toHaveLength(3)
  })
  it('never breaks the request when saving fails', async () => {
    const { createUsageLog } = await import('./usage.js')
    const log = createUsageLog({ save: async () => { throw new Error('db down') } })
    log.report({ feature: 'chat', model: 'm', usage: {} })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(log.flush()).resolves.toBeUndefined()
    spy.mockRestore()
  })
  it('estimates read-aloud tokens from audio length', async () => {
    const { speechUsage } = await import('../../agent/speak.js')
    const u = speechUsage({ audio: { uint8Array: new Uint8Array(44 + 2 * 24000 * 4) }, providerMetadata: { google: { sampleRate: 24000 } } }, 'x'.repeat(30))
    expect(u).toEqual({ inputTokens: 10, outputTokens: 100 })
  })
})

describe('prompt rules for editing sales', () => {
  it('tells the agent which sale fields update_record accepts (matches the DB registry)', async () => {
    const fs = await import('node:fs')
    const { buildInstructions } = await import('./prompt.js')
    const sql = fs.readFileSync(`${process.cwd()}/db/migrations/0004_agent_core.sql`, 'utf8')
    const row = sql.match(/\('client_transactions', 'transaction_id', 'Sale', 'عملية بيع', null, array\[([^\]]+)\]/)
    const cols = row[1].replace(/'/g, '').split(',').map((s) => s.trim())
    // amounts and taxes are not editable, so the prompt must route those through delete + re-record
    for (const c of ['vat_rate', 'wht_rate', 'total_amount', 'paid_amount']) expect(cols).not.toContain(c)
    const text = buildInstructions({ context: {} })
    expect(text).toMatch(/update_record can only change status, invoice numbers, dates and payment terms/)
    expect(text).toMatch(/delete_record the old one and record it again/)
    expect(text).toMatch(/receive_client_payment for the remaining amount/)
    expect(text).toMatch(/do not create it again/)
  })
})
