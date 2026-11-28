import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { buildSubtitleCues, mountEpisode, parseRss, splitSubtitleText } from '../../scripts/mengcast-episode'
import type { TopicResearch } from '../../scripts/editorial-topic-plan'

describe('工作台资讯采集', () => {
  it('保存经验证的栏目来源，拒绝含凭据的地址，复位后使用预设', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mengcast-feeds-'))
    try {
      const app = new Hono()
      await mountEpisode(app, directory, directory, async () => {}, async () => 4)
      const researchFeeds = [{ title: '科技来源', url: 'https://example.org/news.xml' }]
      const save = (settings: object) => app.request('/api/settings', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings),
      })
      expect((await save({ researchFeeds })).status).toBe(200)
      expect((await save({ researchFeeds: [{ title: '错误地址', url: 'https://hidden:secret@example.org/news.xml' }] })).status).toBe(400)
      expect(await (await app.request('/api/settings')).json()).toMatchObject({ researchFeeds })
      expect(await (await save({ researchFeeds: null })).json()).toMatchObject({
        researchFeeds: expect.arrayContaining([{ title: 'NASA News', url: 'https://www.nasa.gov/feed/' }]),
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('按原文去重，保留摘要并按发布时间排序', () => {
    const first = '<item><title>火星 &amp; 地球</title><link>https://example.org/mars</link><description><![CDATA[<p>图像&nbsp;已发布</p>]]></description><pubDate>Mon, 23 Nov 2026 12:00:00 GMT</pubDate></item>'
    const second = '<item><title>后续报道</title><link>https://example.org/new</link><description>后续事实</description><pubDate>Tue, 24 Nov 2026 12:00:00 GMT</pubDate></item>'
    const invalid = second.replace('https://example.org/new', 'https://user:secret@example.org/new')
    expect(parseRss('<rss><channel>' + first + second + first + invalid + '</channel></rss>')).toEqual([
      { title: '后续报道', source: 'https://example.org/new', summary: '后续事实', published: '2026-11-24T12:00:00.000Z' },
      { title: '火星 & 地球', source: 'https://example.org/mars', summary: '图像 已发布', published: '2026-11-23T12:00:00.000Z' },
    ])
  })
})

it('节目草稿保留选中的原文图卡、本地文件和画面取材记录', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-visual-'))
  const source = 'https://example.org/policy'
  const excerpt = '公布新条例自今日生效。'
  const feed = '<rss><channel><item><title>新条例</title><link>' + source +
    '</link><description>' + excerpt + '</description><pubDate>Tue, 24 Nov 2026 12:00:00 GMT</pubDate></item></channel></rss>'
  vi.stubEnv('MENGCAST_TEXT_API_BASE', 'https://text.example.org/v1')
  vi.stubEnv('MENGCAST_TEXT_API_KEY', 'test-text')
  vi.stubEnv('MENGCAST_TEXT_MODEL', 'test-model')
  vi.stubGlobal('fetch', vi.fn(async (input: URL | string, request?: RequestInit) => {
    if (String(input) === 'https://www.nasa.gov/feed/') return new Response(feed)
    expect(String(input)).toBe('https://text.example.org/v1/chat/completions')
    const { messages } = JSON.parse(String(request?.body))
    const value = JSON.parse(messages[1].content)
    const prompt = messages[0].content
    let answer
    if (prompt.startsWith('你是萌宠联播的画面编辑')) {
      answer = { stories: [{ sourceId: 's1', needs: [{ purpose: '查看条例原文', critical: true, evidence: excerpt }] }] }
    } else if (prompt.startsWith('你是萌宠联播的画面素材核对编辑')) {
      answer = { assessments: [{ needId: 's1-v1', matches: [] }] }
    } else if (prompt.startsWith('你是萌宠联播的补材编辑')) {
      answer = { gaps: [{ needId: 's1-v1', excerpt }] }
    } else if (prompt.startsWith('你是萌宠联播的第二位审稿编辑')) {
      answer = { approved: true }
    } else {
      answer = { title: '新条例', stories: [{ sourceId: 's1', shots: [{
        text: excerpt, speaker: 'cat', sourceIds: ['s1'], kind: 'image',
        purpose: '查看条例原文', reason: '有可核对的摘录图卡', mediaId: value.media[0].candidates[0].id, visualTaskIds: ['s1-v1'],
      }] }] }
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] })
  }))
  try {
    const app = new Hono()
    await mountEpisode(app, directory, directory, async () => {}, async () => 4, {
      inspectSource: async () => ({ source, title: '新条例', text: excerpt, links: [], media: [] }),
    })
    expect((await app.request('/api/episode/collect', { method: 'POST' })).status).toBe(202)
    const state = async () => (await (await app.request('/api/episode')).json())
    await vi.waitFor(async () => expect(await state()).toMatchObject({
      running: false, episode: {
        visualSourcing: [{ source, needs: [{ purpose: '查看条例原文', attempts: expect.arrayContaining([
          expect.objectContaining({ action: 'card', status: 'ready' }),
        ]) }] }],
        shots: [{ preview: expect.stringMatching(/\.png$/), media: { source, sourceExcerpt: excerpt } }],
      },
    }), { timeout: 12_000 })
    const result = await state() as { episode: { shots: { preview: string }[] } }
    const bytes = await readFile(join(directory, result.episode.shots[0].preview))
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'))
    const reopened = new Hono()
    await mountEpisode(reopened, directory, directory, async () => {}, async () => 4)
    expect(await (await reopened.request('/api/episode')).json()).toMatchObject({ episode: result.episode })
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
}, 15_000)

it('主服务未启用图像时，关键帧只交给显式配置的图像备用服务', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-vision-permission-'))
  const source = 'https://example.org/demo'
  const feed = '<rss><channel><item><title>活动演示</title><link>' + source +
    '</link><description>发布了活动演示。</description><pubDate>Tue, 24 Nov 2026 12:00:00 GMT</pubDate></item></channel></rss>'
  const visualServices: string[] = []
  vi.stubEnv('MENGCAST_TEXT_API_BASE', 'https://text.example.org/v1')
  vi.stubEnv('MENGCAST_TEXT_API_KEY', 'test-text')
  vi.stubEnv('MENGCAST_TEXT_MODEL', 'test-model')
  vi.stubEnv('MENGCAST_TEXT_VISION', undefined)
  vi.stubEnv('MENGCAST_TEXT_FALLBACKS', JSON.stringify([
    { apiBase: 'https://backup.example.org/v1', apiKey: 'test-backup', model: 'test-vision-model', vision: true },
  ]))
  vi.stubGlobal('fetch', vi.fn(async (input: URL | string, request?: RequestInit) => {
    if (String(input) === 'https://www.nasa.gov/feed/') return new Response(feed)
    const { messages } = JSON.parse(String(request?.body))
    const prompt = messages[0].content
    let answer
    if (Array.isArray(messages[1].content)) {
      visualServices.push(new URL(input).hostname)
      answer = { status: 'pending' }
    } else if (prompt.startsWith('你是萌宠联播的画面编辑')) {
      answer = { stories: [{ sourceId: 's1', needs: [{
        purpose: '核实演示中的动作', critical: true, evidence: '发布了活动演示。',
      }] }] }
    } else if (prompt.startsWith('你是萌宠联播的画面素材核对编辑')) {
      answer = { assessments: [{ needId: 's1-v1', matches: [{ id: 'demo', role: 'direct', reason: '原文提供演示视频' }] }] }
    } else if (prompt.startsWith('你是萌宠联播的补材编辑')) {
      answer = { gaps: [{ needId: 's1-v1' }] }
    } else if (prompt.startsWith('你是萌宠联播的第二位审稿编辑')) {
      answer = { approved: true }
    } else {
      answer = { title: '活动演示', stories: [{ sourceId: 's1', shots: [{
        text: '发布了活动演示。', speaker: 'cat', sourceIds: ['s1'], kind: 'anchor',
        purpose: '交代活动消息', reason: '视频画面尚待核验', visualTaskIds: ['s1-v1'],
        visualFallbackReason: '现有演示片段的动作范围尚待核验。',
      }] }] }
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] })
  }))
  try {
    const bytes = await readFile(new URL('../fixtures/video-6s.mp4', import.meta.url))
    const app = new Hono()
    await mountEpisode(app, directory, directory, async () => {}, async () => 4, {
      inspectSource: async () => ({
        source, links: [], media: [{ id: 'demo', source, url: source + '/video.mp4', kind: 'video', license: 'allowed', title: '活动演示' }],
      }),
      download: async () => ({ bytes, contentType: 'video/mp4' }),
    })
    expect((await app.request('/api/episode/collect', { method: 'POST' })).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({
      running: false, episode: {
        visualSourcing: [{ needs: [{ attempts: expect.arrayContaining([expect.objectContaining({ action: 'media', status: 'pending' })]) }] }],
      },
    }), { timeout: 8_000 })
    const rawLog = await readFile(join(directory, 'workbench.log'), 'utf8')
    const log = rawLog.trim().split('\n').map(line => JSON.parse(line))
    const started = log.find(row => row.event === 'operation.started')
    const terminal = log.filter(row => row.event === 'operation.finished')
    expect(terminal).toHaveLength(1)
    expect(terminal[0]).toMatchObject({ runId: started.runId, outcome: 'partial', retained: 1 })
    const visualNeeds = log.filter(row => row.phase === 'visual-needs')
    expect(visualNeeds.map(row => row.result)).toEqual(['started', 'success', 'received', 'validated'])
    expect(new Set(visualNeeds.map(row => row.stepId)).size).toBe(1)
    expect(rawLog).not.toMatch(/example\.org|test-text|test-backup|活动演示/)
    expect(visualServices).toEqual(['backup.example.org'])
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
}, 12_000)

it('工作台保存默认语速，并对重做镜头使用最新的有效设置', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-speed-'))
  try {
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ aiKey: 'test-ai', videoKey: 'test-video' }))
    await writeFile(join(directory, 'episode.json'), JSON.stringify({
      id: 'episode',
      title: '科技简报',
      story: { source: 'https://example.org/news' },
      shots: [{ text: '这里是萌宠联播。', audio: 'voice.wav' }],
    }))
    const app = new Hono()
    const run = vi.fn<(command: string, output: string, args: string[], key?: string) => Promise<void>>(async () => {})
    await mountEpisode(app, directory, directory, run, async () => 4)
    const post = (path: string, body: object) => app.request(path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    expect(await (await app.request('/api/settings')).json()).toMatchObject({ speechSpeed: 1 })
    expect((await post('/api/settings', { speechSpeed: 2.1 })).status).toBe(400)
    expect(await (await post('/api/settings', { speechSpeed: 1.5 })).json()).toMatchObject({ speechSpeed: 1.5 })
    expect((await post('/api/episode/generate', { id: 'episode' })).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({ running: false }))
    expect(run).toHaveBeenCalledWith('generate', expect.any(String), expect.arrayContaining(['--speed', '1.5']), 'test-video')
    const generation = run.mock.calls.find(([command]) => command === 'generate')
    const args = generation?.[2] ?? []
    const prompt = args[args.indexOf('--prompt') + 1]
    expect(prompt).toContain('口播稿（与输入音频一致）：这里是萌宠联播。')
    expect(prompt).toContain('发声时嘴部随音节清楚开合')
    expect(prompt).toContain('不要添加文字、字幕、特效或转场')
    expect((await post('/api/settings', { speechSpeed: 0.85 })).status).toBe(200)
    expect((await post('/api/episode/generate', { id: 'episode', index: 0 })).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({ running: false }))
    expect(run).toHaveBeenCalledWith('generate', expect.any(String), expect.arrayContaining(['--speed', '0.85']), 'test-video')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('Fish 配音按角色和语速合成，主播和资料镜头均不重复变速', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-fish-'))
  vi.stubEnv('FISH_API_KEY', 'test-fish-key')
  vi.stubEnv('MENGCAST_CAT_VOICE_ID', 'cat-reference')
  vi.stubEnv('MENGCAST_DOG_VOICE_ID', 'dog-reference')
  const requests: unknown[] = []
  let attempts = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    expect(url).toBe('https://api.fish.audio/v1/tts')
    const headers = new Headers(options?.headers)
    expect(headers.get('authorization')).toBe('Bearer test-fish-key')
    expect(headers.get('model')).toBe('s2.1-pro-free')
    if (++attempts === 1) return new Response(null, { status: 503 })
    requests.push(JSON.parse(String(options?.body)))
    const wav = new Uint8Array(44)
    wav.set(new TextEncoder().encode('WAVE'), 8)
    return new Response(wav)
  }))
  try {
    await writeFile(join(directory, 'settings.json'), JSON.stringify({
      aiKey: 'legacy-key', videoKey: 'test-video', speechSpeed: 1.5,
    }))
    await writeFile(join(directory, 'episode.json'), JSON.stringify({
      id: 'episode', title: '科技简报', story: { source: 'https://example.org/news' },
      shots: [
        { kind: 'anchor', speaker: 'cat', text: '猫主播开场。', audio: 'legacy.wav' },
        { kind: 'image', speaker: 'dog', text: '狗主播解说。', preview: 'illustration.jpg' },
      ],
    }))
    const app = new Hono()
    const run = vi.fn(async () => {})
    const mux = vi.fn(async () => {})
    await mountEpisode(app, directory, directory, run, async () => 4, { mux })
    const post = (path: string, body: object) => app.request(path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const settings = await (await app.request('/api/settings')).json()
    expect(settings).toMatchObject({ speechProvider: 'fish', speechConfigured: true })
    expect(JSON.stringify(settings)).not.toContain('test-fish-key')
    const generate = async (body: object) => {
      expect((await post('/api/episode/generate', body)).status).toBe(202)
      await vi.waitFor(async () => {
        const state = await (await app.request('/api/episode')).json()
        expect(state).toMatchObject({ running: false, episode: { video: expect.any(String) } })
        expect(state).not.toHaveProperty('activity.error')
      })
    }
    await generate({ id: 'episode' })
    expect(attempts).toBe(3)
    expect(requests).toEqual([
      { text: '猫主播开场。', format: 'wav', sample_rate: 24000, prosody: { speed: 1.5 }, reference_id: 'cat-reference' },
      { text: '狗主播解说。', format: 'wav', sample_rate: 24000, prosody: { speed: 1.5 }, reference_id: 'dog-reference' },
    ])
    expect(run).toHaveBeenCalledWith('generate', expect.any(String), expect.arrayContaining(['--speed', '1']), 'test-video')
    expect(mux).toHaveBeenCalledWith(expect.objectContaining({ seconds: 4, speed: 1 }))
    await generate({ id: 'episode', index: 0 })
    expect(requests).toHaveLength(2)
    expect((await post('/api/settings', { speechSpeed: 0.85 })).status).toBe(200)
    await generate({ id: 'episode', index: 0 })
    expect(requests[2]).toMatchObject({ prosody: { speed: 0.85 }, reference_id: 'cat-reference' })
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('采集后保留两条新闻的镜头计划，文本服务可独立于配音配置', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-plan-'))
  vi.stubEnv('MENGCAST_TEXT_API_BASE', 'https://text.example.org/v1')
  vi.stubEnv('MENGCAST_TEXT_API_KEY', 'test-text')
  vi.stubEnv('MENGCAST_TEXT_MODEL', 'test-model')
  const feed = '<rss><channel>' + [
    ['创始探测器', 'voyager', 'Mon, 23 Nov 2026 12:00:00 GMT'],
    ['新的卫星观测', 'terra', 'Tue, 24 Nov 2026 12:00:00 GMT'],
  ].map(([title, path, date]) => '<item><title>' + title + '</title><link>https://example.org/' + path +
    '</link><description>已发布科学观测消息</description><pubDate>' + date + '</pubDate></item>').join('') + '</channel></rss>'
  const first = { speaker: 'cat', text: '这是新的科学观测消息。', purpose: '说明原理', reason: '路径适合动画展示' }
  let selectNews = true
  let preparationFails = true
  const render = vi.fn(async ({ output }: { output: string }) => {
    if (preparationFails) throw new Error('internal detail')
    await writeFile(output, 'video fixture')
  })
  const fetcher = vi.fn(async (input: URL | string, request?: RequestInit) => {
    if (String(input) === 'https://www.nasa.gov/feed/') return new Response(feed)
    expect(String(input)).toBe('https://text.example.org/v1/chat/completions')
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer test-text')
    const prompt = JSON.parse(String(request?.body)).messages[0].content
    if (prompt.includes('export function render')) {
      return Response.json({ choices: [{ message: { content: JSON.stringify({ code: 'export function render() {}' }) } }] })
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify({ title: '太空新闻', stories: selectNews ? [
      { sourceId: 's2', shots: [{ ...first, kind: 'animation', sourceIds: ['s2'], animationBrief: '展示飞行路径' }] },
      { sourceId: 's1', shots: [{ ...first, kind: 'anchor', sourceIds: ['s1'] }] },
    ] : [] }) } }] })
  })
  vi.stubGlobal('fetch', fetcher)
  try {
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ apiBase: 'https://speech.example.org/v1', aiKey: 'test-audio' }))
    const research: TopicResearch = {
      criteria: { topic: '此前的主题', mode: 'recent' }, strategy: 'event',
      initial: { status: 'completed', candidates: 0, checked: 0 }, sources: [], decisions: [], questions: [], deferred: [],
    }
    const saveResearch = () => writeFile(join(directory, 'topic-research.json'), JSON.stringify(research))
    const reopen = async () => {
      const instance = new Hono()
      await mountEpisode(instance, directory, directory, async () => {}, async () => 4, { render, sourcing: false })
      return instance
    }
    await saveResearch()
    let app = await reopen()
    const collect = () => app.request('/api/episode/collect', { method: 'POST' })
    const state = async () => (await app.request('/api/episode')).json()
    expect((await collect()).status).toBe(202)
    await vi.waitFor(async () => {
      const result = await state()
      expect(result).toMatchObject({
        running: false,
        textConfigured: true,
        speechConfigured: true,
        episode: {
          title: '太空新闻',
          stories: [{ source: 'https://example.org/voyager' }, { source: 'https://example.org/terra' }],
          shots: [{ kind: 'animation', reason: '路径适合动画展示', visuals: [
            { kind: 'animation', previewStatus: 'failed', previewError: expect.stringMatching(/动画/) },
          ] }, { kind: 'anchor' }],
        },
      })
      expect(result).not.toHaveProperty('research')
    })
    expect(render).toHaveBeenCalledTimes(2)
    preparationFails = false
    const retry = await app.request('/api/episode/preview', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ index: 0, visualIndex: 0 }),
    })
    expect(retry.status).toBe(202)
    await vi.waitFor(async () => expect(await state()).toMatchObject({ episode: { shots: [{ visuals: [
      { kind: 'animation', previewStatus: 'ready', preview: expect.stringMatching(/\.mp4$/) },
    ] }, { kind: 'anchor' }] } }))
    const { episode: { id } } = await state() as { episode: { id: string } }
    app = await reopen()
    expect(await state()).not.toHaveProperty('research')
    await saveResearch()
    app = await reopen()
    selectNews = false
    expect((await collect()).status).toBe(202)
    await vi.waitFor(async () => expect(await state()).toMatchObject({
      running: false, episode: { id }, research, activity: {
        error: '本次未选到可播新闻。', diagnostic: { outcome: 'no-results', code: 'no-results', retained: 2 },
      },
    }))
    selectNews = true
    expect((await collect()).status).toBe(202)
    await vi.waitFor(async () => expect(await state()).toMatchObject({ running: false, episode: { id } }))
    expect(await state()).not.toHaveProperty('research')
    app = await reopen()
    expect(await state()).not.toHaveProperty('research')
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('动画自动修订一次仍失败时保留可播放成片，单段重做成功才替换', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-animation-'))
  const story = { source: 'https://example.org/news', title: '科学新闻', summary: '发布科学观测结果。', published: '2026-11-24T12:00:00.000Z' }
  const nextStory = { ...story, source: 'https://example.org/second' }
  const render = vi.fn()
    .mockRejectedValueOnce(new Error('raw internal diagnostic'))
    .mockRejectedValueOnce(new Error('raw internal diagnostic'))
    .mockResolvedValue(undefined)
  const fetcher = vi.fn(async (input: URL | string) => {
    expect(String(input)).toBe('https://api.openai.com/v1/chat/completions')
    return Response.json({ choices: [{ message: { content: JSON.stringify({ code: 'export function frame() {}' }) } }] })
  })
  vi.stubGlobal('fetch', fetcher)
  vi.stubEnv('MENGCAST_TEXT_API_BASE', '')
  vi.stubEnv('MENGCAST_TEXT_API_KEY', '')
  vi.stubEnv('MENGCAST_TEXT_MODEL', '')
  vi.stubEnv('VIDEO_GENERATION_API_KEY', '')
  try {
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ aiKey: 'test-voice' }))
    await writeFile(join(directory, 'episode.json'), JSON.stringify({
      id: 'episode', title: '科技简报', stories: [story, nextStory], story, video: 'playing.mp4',
      shots: [
        { text: '已做好的镜头。', kind: 'image', video: 'keep.mp4', media: { source: 'https://example.org/photos' } },
        { text: '展示运转的过程。', kind: 'animation', audio: 'voice.wav', story: nextStory, animationBrief: '运动示意' },
      ],
    }))
    const app = new Hono()
    const run = vi.fn(async () => {})
    await mountEpisode(app, directory, directory, run, async () => 4, { render, mux: async () => {} })
    const requestGeneration = () => app.request('/api/episode/generate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'episode', index: 1 }),
    })
    expect((await requestGeneration()).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({
      running: false,
      episode: { video: 'playing.mp4', shots: [{ video: 'keep.mp4' }, { error: expect.stringMatching(/动画/) }] },
      activity: { index: 1, error: expect.stringMatching(/动画/) },
    }))
    expect(render).toHaveBeenCalledTimes(2)
    expect(run).not.toHaveBeenCalled()
    expect((await requestGeneration()).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({
      running: false, episode: { video: expect.not.stringMatching(/^playing\.mp4$/), shots: [{ video: 'keep.mp4' }, { video: expect.any(String) }] },
    }))
    expect(run).toHaveBeenCalledWith('export', expect.any(String), expect.arrayContaining([
      join(directory, 'keep.mp4'), '--source=https://example.org/news', '--source=https://example.org/second',
      '--source=https://example.org/photos',
    ]))
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('素材补查只把可缓存的图片交给模型选择，保留许可与本地预览', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-candidates-'))
  vi.stubEnv('MENGCAST_TEXT_API_BASE', '')
  vi.stubEnv('MENGCAST_TEXT_API_KEY', '')
  vi.stubEnv('MENGCAST_TEXT_MODEL', '')
  vi.stubEnv('SEARCH_API_KEY', 'test-search')
  vi.stubEnv('SEARCH_PROVIDER', 'scrappa')
  const source = 'https://example.org/terra'
  const feed = '<rss><channel><item><title>新卫星观测</title><link>' + source +
    '</link><description>已发布科学观测消息</description><pubDate>Tue, 24 Nov 2026 12:00:00 GMT</pubDate></item></channel></rss>'
  const first = { speaker: 'cat', text: '这是新的科学观测消息。', purpose: '展示观测设备', reason: '图片带有原文出处' }
  const fetcher = vi.fn(async (input: URL | string, request?: RequestInit) => {
    if (String(input) === 'https://www.nasa.gov/feed/') return new Response(feed)
    const messages = JSON.parse(String(request?.body)).messages
    const modelInput = JSON.parse(messages[1].content)
    if (modelInput.media) expect(modelInput.media[0].candidates.map((item: { id: string }) => item.id)).toEqual(['good'])
    const content = modelInput.media ? { title: '卫星新闻', stories: [
      { sourceId: 's1', shots: [{ ...first, kind: 'image', sourceIds: ['s1'], mediaId: 'good' }] },
    ] } : { searches: [{ sourceId: 's1', query: '卫星观测' }] }
    return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] })
  })
  vi.stubGlobal('fetch', fetcher)
  try {
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ aiKey: 'test-text' }))
    const app = new Hono()
    const discover = vi.fn(async () => ['dead', 'good'].map(id => ({
      id, source, title: '资料图', kind: 'image' as const, license: 'unknown' as const, url: source + '/' + id,
    })))
    await mountEpisode(app, directory, directory, async () => {}, async () => 4, {
      discover,
      sourcing: false,
      download: async item => {
        if (item.id === 'dead') throw new Error('not available')
        return { bytes: Buffer.from('media fixture'), contentType: 'image/png' }
      },
    })
    expect((await app.request('/api/episode/collect', { method: 'POST' })).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({
      running: false, episode: { shots: [{ preview: expect.stringMatching(/\.png$/), media: { id: 'good', license: 'unknown', source } }] },
    }))
    expect(discover).toHaveBeenCalledExactlyOnceWith('卫星观测', { provider: 'scrappa', apiKey: 'test-search' })
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('按主题及指定日期采集，展示实际条件与原文来源', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-topic-'))
  const story = {
    title: 'NASA 发布地球观测进展', source: 'https://example.org/terra',
    summary: 'NASA 公布了新的地表观测结果，研究人员解释了卫星的长期覆盖范围。', published: '2026-11-25T12:00:00.000Z',
  }
  const topicSearch = vi.fn(async () => ({ stories: [story], incomplete: false, leads: 1 }))
  let reviewed = 0
  const fetcher = vi.fn(async (url: string | URL, request?: RequestInit) => {
    expect(String(url)).toBe('https://text.example.org/v1/chat/completions')
    const { messages } = JSON.parse(String(request?.body))
    const input = JSON.parse(messages[1].content)
    if (messages[0].content.startsWith('你是萌宠联播的第二位审稿编辑')) {
      reviewed += 1
      return Response.json({ choices: [{ message: { content: '{"approved":true,"sameEvent":false}' } }] })
    }
    if (messages[0].content.startsWith('你是萌宠联播的新闻调查编辑')) {
      return Response.json({ choices: [{ message: { content: '{"questions":[]}' } }] })
    }
    const content = typeof input.topic === 'string' ? { mode: 'recent', queries: ['Terra NASA'] } : {
      title: '地球观测进展',
      stories: [{ sourceId: 's1', eventKey: 'NASA发布地表观测结果', shots: [{
        speaker: 'cat', kind: 'anchor', text: 'NASA 公布了新的地表观测结果。',
        purpose: '交代最新进展', reason: '用主播交代消息', sourceIds: ['s1'], sectionTitle: '观测结果',
        adoptionReason: 'NASA 的发布直接证实了已有新的观测结果', positionReason: '先交代观测结果，再展开覆盖范围',
        evidence: [{ sourceId: 's1', quote: 'NASA 公布了新的地表观测结果' }],
      }] }],
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] })
  })
  vi.stubGlobal('fetch', fetcher)
  vi.stubEnv('MENGCAST_TEXT_API_BASE', 'https://text.example.org/v1')
  vi.stubEnv('MENGCAST_TEXT_API_KEY', 'test-text')
  vi.stubEnv('MENGCAST_TEXT_MODEL', 'test-model')
  vi.stubEnv('SEARCH_PROVIDER', 'scrappa')
  vi.stubEnv('SEARCH_API_KEY', 'test-search')
  try {
    const app = new Hono()
    await mountEpisode(app, directory, directory, async () => {}, async () => 4,
      { topicSearch, sourcing: false })
    const collect = (body: object) => app.request('/api/episode/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const state = async () => (await (await app.request('/api/episode')).json())
    expect((await collect({ topic: '地球观测', from: '2026-11-26', to: '2026-11-20' })).status).toBe(400)
    const criteria = { topic: '地球观测', from: '2026-11-21', to: '2026-11-26' }
    expect((await collect(criteria)).status).toBe(202)
    await vi.waitFor(async () => expect(await state()).toMatchObject({
      running: false, topicConfigured: true,
      research: { strategy: 'event', sources: [{ id: 'r1', story: { source: story.source } }] },
      episode: {
        topicCriteria: { topic: '地球观测', mode: 'recent', from: '2026-11-21', to: '2026-11-26' },
        story: { source: story.source },
        shots: [{ sectionTitle: '观测结果' }],
      },
    }))
    expect(reviewed).toBe(1)
    const { episode: { id } } = await state() as { episode: { id: string } }
    expect((await collect(criteria)).status).toBe(202)
    await vi.waitFor(async () => expect(await state()).toMatchObject({ running: false, episode: { id } }))
    topicSearch.mockResolvedValueOnce({ stories: [], incomplete: false, leads: 0 })
    expect((await collect({ topic: '地球观测', from: '2026-11-22', to: '2026-11-26' })).status).toBe(202)
    await vi.waitFor(async () => expect(await state()).toMatchObject({
      running: false, episode: { id },
      research: { criteria: { from: '2026-11-22' }, initial: { candidates: 0 } },
      activity: {
        code: 'no-results',
        topicCriteria: { topic: '地球观测', mode: 'recent', from: '2026-11-22', to: '2026-11-26' },
      },
    }))
    const reopened = new Hono()
    await mountEpisode(reopened, directory, directory, async () => {}, async () => 4, { topicSearch, sourcing: false })
    expect(await (await reopened.request('/api/episode')).json()).toMatchObject({
      episode: { id, research: { criteria: { from: '2026-11-21' } } },
      research: { criteria: { from: '2026-11-22' }, initial: { candidates: 0 } },
    })
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('继续补查只使用选中问题保存的检索词，失败时保留其它问题', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-continue-'))
  const story = {
    title: 'Terra 地表观测结果', source: 'https://example.org/terra',
    summary: 'Terra 发布了最新地表观测结果。', published: '2026-11-25T12:00:00.000Z',
  }
  const research: TopicResearch = {
    criteria: { topic: 'Terra 地表观测', mode: 'recent', from: '2026-11-21', to: '2026-11-26' },
    strategy: 'event', initial: { status: 'completed', candidates: 1, checked: 1 }, decisions: [], deferred: [],
    sources: [{ id: 'r1', stage: 'initial', story }],
    questions: ['发布日期', '观测范围'].map((question, index) => ({
      id: 'q' + (index + 1), sourceId: 'r1', quote: story.summary, subject: 'Terra',
      question: 'Terra 的' + question, reason: '厘清主要事实', evidenceNeeded: '任务官方说明', impact: '更新介绍',
      query: 'Terra ' + question, status: 'pending', sourceIds: [],
    })),
  }
  const topicSearch = vi.fn(async () => { throw new Error('搜索服务返回 500') })
  const fetcher = vi.fn(async () => Response.json({ choices: [{ message: { content: '{"stories":[],"status":"unverified"}' } }] }))
  vi.stubGlobal('fetch', fetcher)
  vi.stubEnv('MENGCAST_TEXT_API_BASE', 'https://text.example.org/v1')
  vi.stubEnv('MENGCAST_TEXT_API_KEY', 'test-text')
  vi.stubEnv('MENGCAST_TEXT_MODEL', 'test-model')
  vi.stubEnv('SEARCH_PROVIDER', 'scrappa')
  vi.stubEnv('SEARCH_API_KEY', 'test-search')
  try {
    await writeFile(join(directory, 'topic-research.json'), JSON.stringify(research))
    const app = new Hono()
    await mountEpisode(app, directory, directory, async () => {}, async () => 4, { topicSearch, sourcing: false })
    const resume = (questionId: string) => app.request('/api/episode/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ questionId }),
    })
    expect((await resume('unknown')).status).toBe(404)
    expect(topicSearch).not.toHaveBeenCalled()
    expect((await resume('q2')).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({
      running: false,
      research: { questions: [{ id: 'q1', status: 'pending' }, { id: 'q2', status: 'failed', failure: 'search' }] },
    }))
    expect(topicSearch).toHaveBeenCalledExactlyOnceWith(
      { mode: 'recent', from: '2026-11-21', to: '2026-11-26', queries: ['Terra 观测范围'] },
      { apiKey: 'test-search' }, undefined, expect.any(Function),
    )
    expect(fetcher).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('配置 KIE_API_KEY 后可直接启用主播生成，轮询超时时保留 pending 收据以便恢复', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-kie-'))
  vi.stubEnv('KIE_API_KEY', 'test-kie-key')
  vi.stubEnv('VIDEO_GENERATION_API_KEY', '')
  try {
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ aiKey: 'test-ai' }))
    await writeFile(join(directory, 'voice.wav'), Buffer.from('RIFF....WAVEfmt '))
    await writeFile(join(directory, 'episode.json'), JSON.stringify({
      id: 'ep-kie', title: '科技联播',
      story: { title: '新闻', source: 'https://example.org/news', summary: '摘要', published: '2026-11-27' },
      shots: [{ name: '猫主播', speaker: 'cat', kind: 'anchor', text: '各位好。', audio: 'voice.wav' }],
    }))
    const app = new Hono()
    const run = vi.fn(async (command: string, output: string) => {
      if (command === 'generate') {
        await writeFile(join(directory, output + '.task'), 'kie:task-123456\n')
        throw new Error('轮询超时。可用相同输出路径运行 resume 继续查询。')
      }
    })
    await mountEpisode(app, directory, directory, run, async () => 4)
    expect(await (await app.request('/api/settings')).json()).toMatchObject({
      generationConfigured: true, videoProvider: 'kie',
    })
    expect((await app.request('/api/episode/generate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ep-kie', index: 0 }),
    })).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({
      running: false,
      activity: { error: expect.stringMatching(/排队超时/), diagnostic: { code: 'video-task-timeout' } },
      episode: { shots: [{ pending: expect.stringMatching(/\.mp4$/) }] },
    }))
  } finally {
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('字幕按中文标点拆成广播短句并按比例分配时间轴', () => {
  const parts = splitSubtitleText('细菌耐药性日益严峻，MIT研究人员最近成功改造了一种因毒性过大而被弃用的药物，有望扩充新型抗生素库。')
  expect(parts.length).toBeGreaterThanOrEqual(3)
  expect(parts.every(line => [...line].length <= 26)).toBe(true)
  // 无逗号长句应在自然虚词边界切分，不能把“生长室”等双字词劈成两半。
  const longParts = splitSubtitleText('名为Ohalo III的原型生长室将验证微重力下的给水技术，为月球和火星基地的粮食自给提供关键数据。')
  expect(longParts.some(line => line.includes('原型生长室'))).toBe(true)
  expect(longParts.some(line => line.includes('将验证微重力下的给水技术'))).toBe(true)
  const srt = buildSubtitleCues([
    { text: '视线转向星空。11月24日，巨大的“海狸月”照亮全球。', duration: 6 },
    { text: '下一次超级满月将在12月23日上演。', duration: 4 },
  ])
  expect(srt).toContain('00:00:00,000 --> ')
  expect(srt).toContain(' --> 00:00:06,000')
  expect(srt).toContain('00:00:06,000 --> 00:00:10,000')
})

it('未单独配置 Fish 音色编号时，仍为猫狗主播分别传入固定 reference_id', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-fish-voice-'))
  const sentVoices: string[] = []
  vi.stubEnv('FISH_API_KEY', 'test-fish-key')
  vi.stubEnv('MENGCAST_CAT_VOICE_ID', '')
  vi.stubEnv('MENGCAST_DOG_VOICE_ID', '')
  vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, request?: RequestInit) => {
    const body = JSON.parse(String(request?.body))
    sentVoices.push(String(body.reference_id ?? ''))
    return new Response(Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), Buffer.alloc(32)]))
  }))
  try {
    await writeFile(join(directory, 'card.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    await writeFile(join(directory, 'episode.json'), JSON.stringify({
      id: 'ep-voice', title: '固定音色验证',
      story: { title: '新闻', source: 'https://example.org/news', summary: '摘要', published: '2026-11-27' },
      shots: [
        { name: '猫主播', speaker: 'cat', kind: 'image', text: '第一段测试。', preview: 'card.png' },
        { name: '狗主播', speaker: 'dog', kind: 'image', text: '第二段测试。', preview: 'card.png' },
        { name: '猫主播', speaker: 'cat', kind: 'image', text: '第三段测试。', preview: 'card.png' },
      ],
    }))
    const app = new Hono()
    await mountEpisode(app, directory, directory, async () => {}, async () => 4, {
      mux: async ({ output }) => { await writeFile(output, 'mp4') },
    })
    expect((await app.request('/api/episode/generate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ep-voice' }),
    })).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({ running: false }), { timeout: 5_000 })
    expect(sentVoices).toHaveLength(3)
    expect(sentVoices[0]).toMatch(/^[0-9a-f]{32}$/)
    expect(sentVoices[1]).toMatch(/^[0-9a-f]{32}$/)
    expect(sentVoices[0]).toBe(sentVoices[2])
    expect(sentVoices[0]).not.toBe(sentVoices[1])
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('继续采集复用已核验的调研原文，跳过重复的主题分析与搜索', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-resume-collect-'))
  const story = {
    title: 'MIT 工程化抗生素取得新进展', source: 'https://example.org/mit-antibiotic',
    summary: 'MIT 团队利用双重蛋白策略成功降低候选抗生素毒性。', published: '2026-11-26T10:00:00.000Z',
  }
  const research: TopicResearch = {
    criteria: { topic: '科技', mode: 'recent', from: '2026-11-21', to: '2026-11-27' },
    strategy: 'feeds', initial: { status: 'completed', candidates: 1, checked: 1 }, decisions: [], deferred: [],
    sources: [{ id: 'r1', stage: 'initial', story }],
    questions: [],
  }
  const topicSearch = vi.fn(async () => { throw new Error('不应再次触发搜索') })
  const collectFeeds = vi.fn(async () => { throw new Error('不应再次抓取栏目源') })
  const fetcher = vi.fn(async (_url: string | URL, request?: RequestInit) => {
    const prompt = JSON.parse(String(request?.body)).messages[0].content
    if (prompt.startsWith('你是萌宠联播的第二位审稿编辑')) {
      return Response.json({ choices: [{ message: { content: '{"approved":true,"sameEvent":false}' } }] })
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      title: '科技新突破',
      stories: [{ sourceId: 's1', eventKey: 'MIT工程化抗生素', shots: [{
        speaker: 'cat', kind: 'anchor', text: 'MIT 团队利用双重蛋白策略成功降低候选抗生素毒性。',
        purpose: '交代进展', reason: '主播出镜说明核心成果', sourceIds: ['s1'], sectionTitle: '医学突破',
        adoptionReason: '原文明确证实了双重蛋白策略降低毒性', positionReason: '开场交代核心突破',
        evidence: [{ sourceId: 's1', quote: 'MIT 团队利用双重蛋白策略成功降低候选抗生素毒性' }],
      }] }],
    }) } }] })
  })
  vi.stubGlobal('fetch', fetcher)
  vi.stubEnv('MENGCAST_TEXT_API_BASE', 'https://text.example.org/v1')
  vi.stubEnv('MENGCAST_TEXT_API_KEY', 'test-text')
  vi.stubEnv('MENGCAST_TEXT_MODEL', 'test-model')
  vi.stubEnv('SEARCH_PROVIDER', 'scrappa')
  vi.stubEnv('SEARCH_API_KEY', 'test-search')
  try {
    await writeFile(join(directory, 'topic-research.json'), JSON.stringify(research))
    const app = new Hono()
    await mountEpisode(app, directory, directory, async () => {}, async () => 4, { topicSearch, collectFeeds, sourcing: false })
    const response = await app.request('/api/episode/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resume: true }),
    })
    expect(response.status).toBe(202)
    await vi.waitFor(async () => expect(await (await app.request('/api/episode')).json()).toMatchObject({
      running: false,
      episode: { title: '科技新突破', shots: [{ sectionTitle: '医学突破' }] },
    }))
    expect(topicSearch).not.toHaveBeenCalled()
    expect(collectFeeds).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('主播缓存按题材与参考图隔离防串台，并支持统计、清空且不影响已生成草稿成片', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mengcast-anchor-cache-'))
  const ep1 = join(root, 'ep1')
  const ep2 = join(root, 'ep2')
  const ep3 = join(root, 'ep3')
  const ep4 = join(root, 'ep4')
  vi.stubEnv('KIE_API_KEY', 'test-kie-key')
  try {
    const { mkdir } = await import('node:fs/promises')
    for (const dir of [ep1, ep2, ep3, ep4]) await mkdir(dir, { recursive: true })
    await writeFile(join(root, 'cat.jpg'), 'cat-avatar-v1')
    await writeFile(join(root, 'settings.json'), JSON.stringify({ aiKey: 'test-ai' }))
    const makeDraft = async (dir: string, id: string, topic: string) => {
      await writeFile(join(dir, 'voice.wav'), Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '))
      await writeFile(join(dir, 'episode.json'), JSON.stringify({
        id, title: '固定过场复用',
        topicCriteria: { topic, mode: 'recent' },
        story: { title: '新闻', source: 'https://example.org/news', summary: '摘要', published: '2026-11-27' },
        shots: [{ name: '猫主播', speaker: 'cat', kind: 'anchor', text: '下面来看下一条消息。', audio: 'voice.wav' }],
      }))
    }
    await makeDraft(ep1, 'ep-1', '科技')
    await makeDraft(ep2, 'ep-2', '科技')
    await makeDraft(ep3, 'ep-3', '财经')
    await makeDraft(ep4, 'ep-4', '科技')

    let generateCalls = 0
    const runFor = (dir: string) => vi.fn(async (command: string, output: string) => {
      if (command === 'generate') {
        generateCalls++
        await writeFile(join(dir, output), `anchor-mp4-${generateCalls}`)
      }
      if (command === 'export') await writeFile(join(dir, output), 'episode-mp4')
    })

    // 1. 科技第 1 期首次生成：写入缓存
    const ttsFetch = vi.fn(async () => new Response(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ' + '0'.repeat(40))))
    vi.stubGlobal('fetch', ttsFetch)
    const app1 = new Hono()
    await mountEpisode(app1, ep1, root, runFor(ep1), async () => 4, {}, { settingsDirectory: root })
    expect((await app1.request('/api/episode/generate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ep-1' }),
    })).status).toBe(202)
    await vi.waitFor(async () => expect(await (await app1.request('/api/episode')).json()).toMatchObject({ running: false }))
    const ep1Video = ((await (await app1.request('/api/episode')).json()) as { episode: { shots: { video: string }[] } }).episode.shots[0].video
    expect(generateCalls).toBe(1)

    // 2. 科技第 2 期（无预存音频）同台词同造型：命中缓存，零 TTS 调用且零视频生成调用，日志记录 provider=cache 且级别为 info
    await writeFile(join(ep2, 'episode.json'), JSON.stringify({
      id: 'ep-2', title: '固定过场复用',
      topicCriteria: { topic: '科技', mode: 'recent' },
      story: { title: '新闻', source: 'https://example.org/news', summary: '摘要', published: '2026-11-27' },
      shots: [{ name: '猫主播', speaker: 'cat', kind: 'anchor', text: '下面来看下一条消息。' }],
    }))
    const app2 = new Hono()
    await mountEpisode(app2, ep2, root, runFor(ep2), async () => 4, {}, { settingsDirectory: root })
    await app2.request('/api/episode/generate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ep-2' }),
    })
    await vi.waitFor(async () => expect(await (await app2.request('/api/episode')).json()).toMatchObject({ running: false }))
    expect(generateCalls).toBe(1)
    expect(ttsFetch).not.toHaveBeenCalled()
    const ep2Log = (await readFile(join(ep2, 'workbench.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(ep2Log).toContainEqual(expect.objectContaining({ provider: 'cache', result: 'cache-hit', severity: 'info' }))

    // 2b. 单段显式「重做这段」跳过缓存重新生成并刷新缓存
    await app2.request('/api/episode/generate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ep-2', index: 0 }),
    })
    await vi.waitFor(async () => expect(await (await app2.request('/api/episode')).json()).toMatchObject({ running: false }))
    expect(generateCalls).toBe(2)
    expect(ttsFetch).toHaveBeenCalledTimes(1)

    // 3. 财经第 3 期同台词但题材不同：不串台，触发新生成
    const app3 = new Hono()
    await mountEpisode(app3, ep3, root, runFor(ep3), async () => 4, {}, { settingsDirectory: root })
    await app3.request('/api/episode/generate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ep-3' }),
    })
    await vi.waitFor(async () => expect(await (await app3.request('/api/episode')).json()).toMatchObject({ running: false }))
    expect(generateCalls).toBe(3)

    // 4. 更换 cat.jpg 参考图内容后，科技第 4 期即使同台词也不复用旧造型；且超过 50 段自动淘汰最旧文件
    const { utimes } = await import('node:fs/promises')
    const cacheDir = join(root, 'anchor-cache')
    for (let i = 0; i < 50; i++) {
      const dummy = join(cacheDir, `old-${String(i).padStart(2, '0')}.mp4`)
      await writeFile(dummy, 'old')
      const stamp = new Date(Date.now() - (100 - i) * 60_000)
      await utimes(dummy, stamp, stamp)
    }
    await writeFile(join(root, 'cat.jpg'), 'cat-avatar-v2-new-studio')
    const app4 = new Hono()
    let releaseBusy!: () => void
    const busyGate = new Promise<void>(resolve => { releaseBusy = resolve })
    const run4 = vi.fn(async (command: string, output: string) => {
      if (command === 'generate') {
        await busyGate
        generateCalls++
        await writeFile(join(ep4, output), `anchor-mp4-${generateCalls}`)
      }
      if (command === 'export') await writeFile(join(ep4, output), 'episode-mp4')
    })
    await mountEpisode(app4, ep4, root, run4, async () => 4, {}, { settingsDirectory: root })
    await app4.request('/api/episode/generate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ep-4' }),
    })
    // 任务运行中清空缓存必须返回 409 拦截
    await vi.waitFor(async () => expect(run4).toHaveBeenCalled())
    const blockedClear = await app4.request('/api/settings/anchor-cache/clear', { method: 'POST' })
    expect(blockedClear.status).toBe(409)
    releaseBusy()
    await vi.waitFor(async () => expect(await (await app4.request('/api/episode')).json()).toMatchObject({ running: false }))
    expect(generateCalls).toBe(4)

    // 5. 自动淘汰后总数不超过 50 段；清空后归零，且历史草稿已有视频文件完好无损
    const before = await (await app1.request('/api/settings')).json() as { anchorCache: { count: number; bytes: number } }
    expect(before.anchorCache.count).toBe(50)
    expect(before.anchorCache.bytes).toBeGreaterThan(0)
    const cleared = await app1.request('/api/settings/anchor-cache/clear', { method: 'POST' })
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toMatchObject({ cleared: 50, anchorCache: { count: 0, bytes: 0 } })
    await expect(readFile(join(ep1, ep1Video), 'utf8')).resolves.toBe('anchor-mp4-1')
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
