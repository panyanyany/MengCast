import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { mountDrafts, type DraftRuntimeFactory } from '../../scripts/mengcast-drafts'
import { mountWorkbenchAuth } from '../../scripts/mengcast-workbench-auth'
import { loginPageHtml } from '../../scripts/mengcast-workbench-login'

const temporary: string[] = []
const uuid = '00000000-0000-4000-8000-000000000001'

afterEach(async () => {
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-drafts-'))
  temporary.push(directory)
  return directory
}

function post(app: Hono, path: string, value: object) {
  return app.request(path, { method: 'POST', body: JSON.stringify(value), headers: { 'content-type': 'application/json' } })
}

describe('独立节目草稿', () => {
  it('采集尚未完成时就能打开唯一地址，后续失败仍可重读', async () => {
    const directory = await workspace()
    const app = new Hono()
    let fail = async () => {}
    const createRuntime: DraftRuntimeFactory = async (child, _directory, activityChanged) => {
      child.get('/api/episode', c => c.json({ running: true }))
      child.post('/api/episode/collect', c => {
        fail = () => activityChanged({ stage: 'collect', error: '采集失败' }, false)
        return c.json({ accepted: true }, 202)
      })
    }
    await mountDrafts(app, { directory, createRuntime })
    const response = await post(app, '/api/episodes', { topic: '科学专题' })
    expect(response.status).toBe(202)
    const { id } = await response.json() as { id: string }
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(await (await app.request('/api/episodes/' + id)).json()).toMatchObject({ draft: { id, title: '科学专题', status: 'collecting' } })
    expect((await post(app, '/api/episodes', { topic: '重复提交' })).status).toBe(409)
    expect(await (await app.request('/api/episodes')).json()).toMatchObject({ items: [{ id }] })
    await fail()

    const restarted = new Hono()
    await mountDrafts(restarted, { directory, createRuntime: async child => {
      child.get('/api/episode', c => c.json({ running: false }))
    } })
    expect(await (await restarted.request('/api/episodes/' + id)).json()).toMatchObject({
      draft: { id, status: 'failed' }, activity: { error: '采集失败' }, running: false,
    })
  })

  it('升级后可以通过一期的原编号访问历史节目与尚未完成的主播镜头', async () => {
    const directory = await workspace()
    const app = new Hono()
    const file = '00000000-0000-4000-8000-000000000002.mp4'
    await writeFile(join(directory, 'episode.json'), JSON.stringify({ id: uuid, title: '升级前节目', shots: [{ pending: file }] }))
    await writeFile(join(directory, file + '.task'), '旧任务收据')
    await mountDrafts(app, { directory, createRuntime: async (child, draftDirectory) => {
      child.get('/api/episode', async c => {
        const episode = JSON.parse(await readFile(join(draftDirectory, 'episode.json'), 'utf8'))
        const receipt = await readFile(join(draftDirectory, episode.shots[0].pending + '.task'), 'utf8')
        return c.json({ episode, canResume: receipt === '旧任务收据' })
      })
    } })
    expect(await (await app.request('/api/episodes/' + uuid)).json()).toMatchObject({
      draft: { id: uuid, status: 'ready' }, episode: { title: '升级前节目' }, canResume: true,
    })
  })

  it('服务中断后原地址保留，标明状态并允许在同一期重试', async () => {
    const directory = await workspace()
    const createRuntime: DraftRuntimeFactory = async child => {
      child.get('/api/episode', c => c.json({ running: false }))
      child.post('/api/episode/collect', c => c.json({ accepted: true }, 202))
    }
    const original = new Hono()
    await mountDrafts(original, { directory, createRuntime })
    const { id } = await (await post(original, '/api/episodes', {})).json() as { id: string }
    const before = await (await original.request('/api/episodes/' + id)).json() as { activity: { diagnostic: { runId: string } } }
    const runId = before.activity.diagnostic.runId
    expect(runId).toMatch(/^[0-9a-f-]{36}$/)
    const restarted = new Hono()
    await mountDrafts(restarted, { directory, createRuntime })
    expect(await (await restarted.request('/api/episodes/' + id)).json()).toMatchObject({
      draft: { id, status: 'interrupted' }, activity: { stage: 'collect', diagnostic: { runId, code: 'run-interrupted' } }, running: false,
    })
    expect((await post(restarted, '/api/episodes/' + id + '/collect', {})).status).toBe(202)
    expect(await (await restarted.request('/api/episodes')).json()).toMatchObject({ items: [{ id, status: 'collecting' }] })
    const records = (await readFile(join(directory, 'episodes', id, 'workbench.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'operation.started', draftId: id, runId, schemaVersion: 1 }),
      expect.objectContaining({ event: 'operation.finished', draftId: id, runId, outcome: 'interrupted' }),
      expect.objectContaining({ event: 'operation.started', draftId: id, runId: expect.not.stringMatching(runId) }),
    ]))
  })

  it('重试采用最近一次接受的采集条件，并在续查或请求被拒后保持', async () => {
    const directory = await workspace()
    const original = new Hono()
    const received: object[] = []
    let finish = async () => {}
    const createRuntime: DraftRuntimeFactory = async (child, _directory, activityChanged) => {
      child.get('/api/episode', c => c.json({ running: false }))
      child.post('/api/episode/collect', async c => {
        received.push(await c.req.json())
        finish = () => activityChanged({ stage: 'collect', error: '需重试' }, false)
        return c.json({ accepted: true }, 202)
      })
    }
    await mountDrafts(original, { directory, createRuntime })
    const { id } = await (await post(original, '/api/episodes', { topic: '第一版' })).json() as { id: string }
    const path = '/api/episodes/' + id
    await finish()
    const input = { topic: '改过的主题', from: '2026-11-01', to: '2026-11-02' }
    expect((await post(original, path + '/collect', { ...input, topic: ' 改过的主题 ' })).status).toBe(202)
    expect((await post(original, path + '/collect', { topic: '被拒绝的条件' })).status).toBe(409)
    await finish()
    expect((await post(original, path + '/collect', { topic: '无效条件', from: 'not-date' })).status).toBe(400)
    expect((await post(original, path + '/collect', { questionId: 'q1' })).status).toBe(202)
    await finish()
    const restarted = new Hono()
    await mountDrafts(restarted, { directory, createRuntime })
    expect(await (await restarted.request(path)).json()).toMatchObject({ draft: { id, input } })
    expect((await restarted.request(path + '/collect', { method: 'POST' })).status).toBe(202)
    expect(received).toEqual([{ topic: '第一版' }, input, { questionId: 'q1' }, input])
  })

  it('登录页面保存已知草稿的本地回跳地址并拒绝外部地址', async () => {
    const app = new Hono()
    mountWorkbenchAuth(app, { address: '127.0.0.1:4178', renderLogin: loginPageHtml })
    const draftLink = '/episodes/' + uuid
    const host = { host: '127.0.0.1:4178' }
    const response = await app.request(draftLink + '?lang=en', { headers: host })
    expect(response.status).toBe(303)
    const login = new URL(response.headers.get('Location')!, 'http://127.0.0.1:4178')
    expect(login.searchParams.get('next')).toBe(draftLink)
    expect(login.searchParams.get('lang')).toBe('en')
    expect(await (await app.request(login, { headers: host })).text()).toContain(`name="next" type="hidden" value="${draftLink}"`)
    const outside = await app.request('/login?next=//example.org/escape', { headers: host })
    expect(await outside.text()).not.toContain('example.org')
  })

  it('草稿续采透传 resume 且保留原主题，已有就绪草稿遇同步 409 不改写为 failed', async () => {
    const directory = await workspace()
    const app = new Hono()
    const collectBodies: object[] = []
    let finishCollect = async () => {}
    const createRuntime: DraftRuntimeFactory = async (child, _directory, activityChanged) => {
      child.get('/api/episode', c => c.json({ running: false }))
      child.post('/api/episode/collect', async c => {
        collectBodies.push(await c.req.json())
        finishCollect = () => activityChanged(undefined, false)
        return c.json({ accepted: true }, 202)
      })
      child.post('/api/episode/generate', c => c.json({ error: '该段素材尚未准备好。', code: 'media-not-ready' }, 409))
    }
    await mountDrafts(app, { directory, createRuntime })
    const { id } = await (await post(app, '/api/episodes', { topic: '人工智能' })).json() as { id: string }
    await finishCollect()

    // 同步 409 拒绝后，已有草稿仍保持 ready 状态而不被覆盖为 failed。
    const blocked = await post(app, `/api/episodes/${id}/generate`, { id })
    expect(blocked.status).toBe(409)
    expect(await (await app.request(`/api/episodes/${id}`)).json()).toMatchObject({
      draft: { id, status: 'ready', input: { topic: '人工智能' } },
      running: false,
    })

    // 点击「继续采集」发送 { resume: true }，透传给子应用且不覆盖原主题条件。
    const resumed = await post(app, `/api/episodes/${id}/collect`, { resume: true })
    expect(resumed.status).toBe(202)
    await finishCollect()
    expect(collectBodies).toEqual([{ topic: '人工智能' }, { resume: true }])
    expect(await (await app.request(`/api/episodes/${id}`)).json()).toMatchObject({
      draft: { id, status: 'ready', input: { topic: '人工智能' } },
    })
  })
})
