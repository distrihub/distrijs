import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DistriClient } from '../distri-client'
import { endUserListQueryString, endUserPath, parseEndUserKey } from '../end-users'

/**
 * End-user records (`/v1/end-users`) and the new token fields, against the
 * Customers contract (T7068, Routes). fetch is mocked.
 */

const BASE_URL = 'http://localhost:9999/v1'
let fetchMock: ReturnType<typeof vi.fn>
const originalFetch = globalThis.fetch

function makeClient(): DistriClient {
  return new DistriClient({ baseUrl: BASE_URL, headers: { Authorization: 'Bearer sk' }, retryAttempts: 0 })
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
function lastCall(): { url: string; init: RequestInit } {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]
  return { url: String(url), init: (init ?? {}) as RequestInit }
}

const RECORD = {
  id: 'r1', end_user_key: 'user:api:u_8812', provider: 'api', external_id: 'u_8812', name: 'Ms Rao',
  account: 'school:42', groups: ['teacher'], notes: null, metadata: { plan: 'pro' }, created_via: 'pass',
  first_seen_at: '2026-09-02T00:00:00Z', last_seen_at: '2026-12-16T00:00:00Z',
  created_at: '2026-09-02T00:00:00Z', updated_at: '2026-12-16T00:00:00Z',
}
const COUNTS = { tasks: 14, threads: 9, files: null as number | null, memory: 23, spend_30d_usd: 3.8 }

beforeEach(() => {
  fetchMock = vi.fn()
  globalThis.fetch = fetchMock as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('helpers', () => {
  it('builds the list query with only the filters set', () => {
    expect(endUserListQueryString({})).toBe('')
    expect(endUserListQueryString({ search: 'rao', account: 'school:42', group: 'teacher', includeDeleted: true, cursor: 'c1', limit: 50 })).toBe(
      'search=rao&account=school%3A42&group=teacher&include_deleted=true&cursor=c1&limit=50',
    )
  })
  it('adds ?provider= only for a provider other than api', () => {
    expect(endUserPath({ externalId: 'u/1' })).toBe('/end-users/u%2F1')
    expect(endUserPath({ externalId: 'u1', provider: 'api' })).toBe('/end-users/u1')
    expect(endUserPath({ externalId: 'u1', provider: 'acme' }, '/export')).toBe('/end-users/u1/export?provider=acme')
    expect(endUserPath({ externalId: '...' })).toBe('/end-users/...')
    expect(() => endUserPath({ externalId: '..' })).toThrow(TypeError)
  })
  it('parses a user key, keeping colons in the external id', () => {
    expect(parseEndUserKey('user:api:u_8812')).toEqual({ provider: 'api', externalId: 'u_8812' })
    expect(parseEndUserKey('user:acme:school:42:t1')).toEqual({ provider: 'acme', externalId: 'school:42:t1' })
    expect(parseEndUserKey('embed:abc')).toBeNull()
  })
})

describe('end-user calls', () => {
  it('lists with filters and keeps the cursor', async () => {
    fetchMock.mockResolvedValueOnce(json({ items: [{ ...RECORD, counts: COUNTS }], next_cursor: 'next', total: 612 }))
    const page = await makeClient().listEndUsers({ account: 'school:42', limit: 50 })
    expect(lastCall().url).toBe(`${BASE_URL}/end-users?account=school%3A42&limit=50`)
    expect(page.items[0].counts.tasks).toBe(14)
    expect(page.next_cursor).toBe('next')
    expect(page.total).toBe(612)
  })

  it('gets the facets', async () => {
    fetchMock.mockResolvedValueOnce(json({ accounts: ['school:42'], groups: ['teacher'] }))
    const f = await makeClient().getEndUserFacets()
    expect(lastCall().url).toBe(`${BASE_URL}/end-users/facets`)
    expect(f).toEqual({ accounts: ['school:42'], groups: ['teacher'] })
  })

  it('refuses . and .. as ids before any request', async () => {
    await expect(makeClient().getEndUser({ externalId: '..' })).rejects.toThrow(TypeError)
    await expect(makeClient().updateEndUser({ externalId: '.' }, { name: 'x' })).rejects.toThrow(TypeError)
    await expect(makeClient().deleteEndUser({ externalId: '..' })).rejects.toThrow(TypeError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('gets one record, with provider for embed users', async () => {
    const signIn = { connection_id: 'c1', connection_name: 'Google Drive', kind: 'oauth', expires_at: null }
    fetchMock.mockResolvedValueOnce(json({ ...RECORD, counts: COUNTS, cap: null, files_window_tasks: 200, sign_ins: [signIn] }))
    const one = await makeClient().getEndUser({ externalId: 'u_8812', provider: 'acme' })
    expect(lastCall().url).toBe(`${BASE_URL}/end-users/u_8812?provider=acme`)
    expect(one.name).toBe('Ms Rao')
    expect(one.sign_ins?.[0].connection_name).toBe('Google Drive')
  })

  it('throws ApiError with the status on 404', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'not found' }, 404))
    await expect(makeClient().getEndUser({ externalId: 'gone' })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('creates once, and surfaces 409', async () => {
    fetchMock.mockResolvedValueOnce(json(RECORD, 201))
    await makeClient().createEndUser({ external_id: 'u_8812', name: 'Ms Rao', groups: ['teacher'] })
    const { url, init } = lastCall()
    expect(url).toBe(`${BASE_URL}/end-users`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ external_id: 'u_8812', name: 'Ms Rao', groups: ['teacher'] })

    fetchMock.mockResolvedValueOnce(json({ error: 'exists' }, 409))
    await expect(makeClient().createEndUser({ external_id: 'u_8812' })).rejects.toMatchObject({ statusCode: 409 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('patches with explicit nulls', async () => {
    fetchMock.mockResolvedValueOnce(json({ ...RECORD, notes: null }))
    await makeClient().updateEndUser({ externalId: 'u_8812' }, { notes: null, account: 'school:7' })
    const { url, init } = lastCall()
    expect(url).toBe(`${BASE_URL}/end-users/u_8812`)
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(String(init.body))).toEqual({ notes: null, account: 'school:7' })
  })

  it('deletes and exports', async () => {
    fetchMock.mockResolvedValueOnce(json({ deleted: { threads: 9, tasks: 14, messages: 80, memory: 23, files: 11, sign_ins: 1 } }))
    const del = await makeClient().deleteEndUser({ externalId: 'u_8812' })
    expect(lastCall().init.method).toBe('DELETE')
    expect(del.deleted.tasks).toBe(14)

    fetchMock.mockResolvedValueOnce(json({ job_id: 'j1' }, 202))
    const job = await makeClient().exportEndUser({ externalId: 'u_8812' })
    expect(lastCall().url).toBe(`${BASE_URL}/end-users/u_8812/export`)
    fetchMock.mockResolvedValueOnce(json({ status: 'done', url: 'https://r2/x', expires_at: '2026-12-16T00:15:00Z' }))
    const st = await makeClient().getEndUserExport({ externalId: 'u_8812' }, job.job_id)
    expect(lastCall().url).toBe(`${BASE_URL}/end-users/u_8812/export/j1`)
    expect(st.status).toBe('done')
  })
})

describe('issueToken record fields', () => {
  it('sends name, account, groups, notes and metadata only when set', async () => {
    fetchMock.mockImplementation(async () => json({ access_token: 'a', refresh_token: 'r', expires_at: 1 }))
    await makeClient().issueToken({
      scope: 'user', identifier_id: 'u_8812', name: 'Ms Rao', account: 'school:42',
      groups: ['teacher'], notes: 'trial', metadata: { grade: 5 },
    })
    expect(JSON.parse(String(lastCall().init.body))).toEqual({
      scope: 'user', identifier_id: 'u_8812', name: 'Ms Rao', account: 'school:42',
      groups: ['teacher'], notes: 'trial', metadata: { grade: 5 },
    })
    await makeClient().issueToken({ scope: 'user', identifier_id: 'u_8812' })
    expect(JSON.parse(String(lastCall().init.body))).toEqual({ scope: 'user', identifier_id: 'u_8812' })
  })
})
