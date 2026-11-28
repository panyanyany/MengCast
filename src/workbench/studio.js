import { localizeInterface, t } from './language.js'
import { pictureLabel, renderProduction } from './production.js'
import { renderResearch } from './research.js'
import { createStudioClient, get, showMedia } from './api.js'
import { initManualWorkbench } from './manual.js'
import { renderDraftDiagnostic, renderDraftProgress, statusLabel, topicError } from './diagnostics.js'
import { initSettingsDialog } from './settings.js'

localizeInterface()

const sampleView = new URLSearchParams(location.search).get('samples') === '1'
const language = t('zh', 'en')
const draftPath = /^\/episodes\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i.exec(location.pathname)
const draftId = draftPath?.[1]
const draftPage = Boolean(draftId && !sampleView)
const episodeEndpoint = draftId ? '/api/episodes/' + draftId : '/api/episode'

get('sample-view-link').href = sampleView ? `/?lang=${language}` : `/?samples=1&lang=${language}`
get('sample-view-link').textContent = sampleView ? t('返回工作台', 'Back to studio') : t('示例节目', 'Sample episodes')
get('episode-home').href = `/?lang=${language}#episode-history`
get('episode-home').textContent = t('节目历史', 'Episode history')
get('copy-draft-link').textContent = t('复制链接', 'Copy link')
get('draft-link-text').setAttribute('aria-label', t('草稿链接', 'Draft link'))
get('history-title').textContent = t('节目历史', 'Episode history')
get('history-empty').textContent = t('还没有节目草稿。', 'No episode drafts yet.')
get('logout-lang').value = language
get('logout-button').textContent = t('退出登录', 'Sign out')

/** 草稿将复采条件与动作放在同一处，首页继续直接输入主题。 */
if (draftPage) {
  document.body.classList.add('draft-page')
  const refine = get('topic-refine')
  refine.querySelector('summary').after(get('topic-field'))
  refine.append(get('collect'))
  const controls = document.querySelector('.home-controls')
  controls.insertBefore(get('topic-result'), get('auto-status'))
  refine.before(get('auto-generate'))
  get('auto-generate').hidden = true
  get('story-summary').after(get('auto-source'))
  const finished = document.createElement('section')
  finished.className = 'draft-finished'
  finished.hidden = true
  finished.id = 'draft-finished'
  finished.setAttribute('aria-labelledby', 'draft-finished-title')
  const title = document.createElement('h2')
  title.id = 'draft-finished-title'
  const player = document.querySelector('.home-player')
  document.querySelector('.home-grid').after(finished)
  finished.append(title, player)
  get('plan-video').parentElement.append(get('preview-rundown'))
  get('draft-progress').setAttribute('aria-label', t('采集进度', 'Collection progress'))
}

/** 手机菜单以原有设置和语言控件为内容，关闭后焦点留在菜单按钮上。 */
const studioMenu = get('studio-menu')
studioMenu.setAttribute('aria-label', t('工作台菜单', 'Studio menu'))
const setStudioMenu = open => studioMenu.setAttribute('aria-expanded', String(open))
studioMenu.onclick = () => setStudioMenu(studioMenu.getAttribute('aria-expanded') !== 'true')
document.addEventListener('click', event => {
  if (!studioMenu.contains(event.target) && !get('masthead-actions').contains(event.target)) setStudioMenu(false)
})
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && studioMenu.getAttribute('aria-expanded') === 'true') {
    setStudioMenu(false)
    studioMenu.focus()
  }
})

const { request, media, episodeMedia } = createStudioClient({ language, draftId, episodeEndpoint })
const manual = initManualWorkbench({ request, media })

let auto
let sending = false
let lastShots = ''
let demos
let chosenDemo
let shownDemo
let topicEdited = false
let draftHydrated = false
let historySignature = ''
let historyPositioned = false
let timer

/** 区分当前查询与已保留的串联单条件。 */
function renderTopicControls(episode, activity) {
  get('topic-field').hidden = sampleView || auto.topicConfigured === undefined
  const result = episode?.topicCriteria
  const criteria = activity?.topicCriteria ?? result ?? auto.draft?.input
  get('topic-refine').hidden = get('topic-field').hidden || (!draftPage && !criteria && !activity?.code)
  const summary = get('topic-result')
  summary.hidden = get('topic-field').hidden || !criteria?.topic
  if (!summary.hidden) {
    const describe = displayed => {
      const mode = displayed.mode === 'recent' ? t('近期动态', 'Recent developments')
        : displayed.mode === 'retrospective' ? t('专题回顾', 'Retrospective') : t('自动判断', 'Automatic')
      const date = day => {
        const value = new Date(day + 'T00:00:00Z')
        return draftPage && Number.isFinite(value.valueOf())
          ? new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(value)
          : day
      }
      const range = displayed.from && displayed.to ? `${date(displayed.from)} – ${date(displayed.to)}`
        : displayed.from ? t(`${displayed.from} 起`, `From ${displayed.from}`)
          : displayed.to ? t(`截至 ${displayed.to}`, `Through ${displayed.to}`)
            : displayed.mode ? t('不限日期', 'Any date') : undefined
      return [displayed.topic, mode, range].filter(Boolean).join(' · ')
    }
    summary.textContent = describe(criteria)
    if (activity?.error && activity.topicCriteria && result) {
      const attempt = document.createElement('span')
      attempt.textContent = t('本次采集', 'Latest attempt') + ' · ' + describe(criteria)
      const previous = document.createElement('span')
      previous.textContent = t('已保留结果', 'Previous result') + ' · ' + describe(result)
      summary.replaceChildren(attempt, document.createElement('br'), previous)
    }
  }
  if (!get('topic-query').value && !topicEdited && criteria?.topic && draftId) {
    get('topic-query').value = criteria.topic
  }
  if (draftId && !draftHydrated && auto.draft) {
    for (const key of ['mode', 'from', 'to']) get('topic-' + key).value = criteria?.[key] ?? ''
    draftHydrated = true
  }
}

function topicInput() {
  const topic = get('topic-query').value.trim()
  if (!topic || get('topic-field').hidden) return {}
  const input = { topic }
  if (!get('topic-refine').hidden) {
    for (const key of ['mode', 'from', 'to']) {
      const value = get('topic-' + key).value
      if (value) input[key] = value
    }
  }
  return input
}

/** 示例模式从构建资源加载三期样片，操作仅改变当前浏览器的节目状态。 */
async function loadDemos() {
  const catalog = await request('/ui/demo/episodes.json')
  if (!Array.isArray(catalog) || !catalog.length) throw new Error('Sample episodes are unavailable.')
  demos = catalog
  const saved = chosenDemo?.id ?? sessionStorage.getItem('mengcast-demo-episode')
  chosenDemo = catalog.find(item => item.id === saved) ?? catalog[0]
  const menu = get('demo-episode')
  menu.replaceChildren(...catalog.map(item => new Option(item.title, item.id)))
  menu.value = chosenDemo.id
  menu.onchange = () => {
    chosenDemo = demos.find(item => item.id === menu.value)
    sessionStorage.setItem('mengcast-demo-episode', menu.value)
    shownDemo = undefined
    renderEpisode()
  }
}

/** 按待执行镜头检查依赖与非主播素材预览就绪状态，与后端 generate 校验保持一致。 */
function canGenerate(state, index) {
  if (!state.episode) return false
  const shots = index === undefined
    ? state.episode.shots.filter(shot => !shot.video || shot.pending || shot.error)
    : [state.episode.shots[index]]
  return shots.every(shot =>
    (shot.audio || shot.pending || (state.speechConfigured ?? state.aiConfigured)) &&
    ((shot.kind ?? 'anchor') !== 'anchor' || state.generationConfigured) &&
    (Boolean(shot.visuals) || shot.kind !== 'animation' || (state.textConfigured ?? state.aiConfigured)) &&
    !(shot.visuals?.some(visual => visual.kind !== 'anchor' && !visual.preview)))
}

/** 历史直接读取服务端节目，链接可以在不同浏览器中复用。 */
async function refreshHistory() {
  if (draftId || sampleView) return
  const history = get('episode-history')
  history.hidden = false
  if (!historyPositioned && location.hash === '#episode-history') {
    historyPositioned = true
    requestAnimationFrame(() => history.scrollIntoView({ block: 'start' }))
  }
  const target = get('history-empty')
  let items
  try {
    ({ items } = await request('/api/episodes'))
  } catch {
    target.hidden = false
    target.textContent = t('无法读取节目历史。', 'Episode history could not be loaded.')
    return
  }
  target.hidden = Boolean(items.length)
  target.textContent = t('还没有节目草稿。', 'No episode drafts yet.')
  const next = JSON.stringify(items)
  if (next === historySignature) return
  historySignature = next
  const format = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' })
  get('history-list').replaceChildren(...items.map(item => {
    const row = document.createElement('li')
    const link = document.createElement('a')
    link.href = '/episodes/' + encodeURIComponent(item.id) + '?lang=' + language
    link.textContent = item.title || t('未命名节目', 'Untitled episode')
    link.className = 'draft-history-link'
    const metadata = document.createElement('span')
    metadata.className = 'draft-history-meta'
    const state = document.createElement('span')
    state.textContent = statusLabel(item.status)
    state.className = 'draft-history-state'
    state.dataset.state = item.status
    const time = document.createElement('time')
    const instant = new Date(item.createdAt)
    if (Number.isFinite(instant.valueOf())) {
      time.dateTime = instant.toISOString()
      time.textContent = format.format(instant)
    }
    metadata.append(state, time)
    row.append(link, metadata)
    return row
  }))
}

get('copy-draft-link').onclick = async () => {
  if (!draftId) return
  const link = new URL('/episodes/' + draftId, location.origin).href
  try {
    await navigator.clipboard.writeText(link)
    get('draft-link-text').hidden = true
    get('draft-link-status').textContent = t('链接已复制。', 'Link copied.')
  } catch {
    const field = get('draft-link-text')
    field.value = link
    field.hidden = false
    field.focus()
    field.select()
    get('draft-link-status').textContent = t('请复制选中的链接。', 'Copy the selected link.')
  }
  get('draft-link-status').hidden = false
}

/** 展示服务端草稿和可播放成片，轮询时不重建相同的视频元素。 */
function renderEpisode() {
  const { episode, activity, running } = auto
  renderTopicControls(episode, activity)
  get('open-config').hidden = sampleView
  get('manual').hidden = Boolean(sampleView || draftPage)
  get('demo-choice').hidden = !sampleView
  get('auto-generate').hidden = false
  if (sampleView) {
    const displayed = chosenDemo
    const video = shownDemo?.video || ''
    get('auto-title').textContent = displayed?.title ?? t('示例节目', 'Sample episodes')
    get('auto-status').textContent = shownDemo
      ? t('示例成片已就绪，可直接播放。', 'The sample episode is ready to play.')
      : t('选择一期示例，查看串联单或播放成片。', 'Select a sample to view its running order or play the episode.')
    get('auto-status').classList.toggle('error', false)
    get('auto-generate').disabled = !chosenDemo
    get('auto-generate').textContent = t('播放示例', 'Play sample')
    showMedia(get('auto-video'), video)
    get('auto-poster').hidden = Boolean(video)
    get('auto-download').hidden = !video
    if (video) get('auto-download').href = video
    const source = URL.parse(displayed?.source || displayed?.story?.source || '')
    get('auto-source').hidden = source?.protocol !== 'https:'
    if (source?.protocol === 'https:') get('auto-source').href = source.href
    get('auto-details').hidden = true
    renderProduction(displayed, media)
    renderResearch(undefined, displayed?.research, continueResearch, true)
    return
  }
  get('draft-actions').hidden = !auto.draft
  get('draft-state').hidden = !auto.draft
  if (auto.draft) {
    get('draft-state').textContent = statusLabel(auto.draft.status)
    get('draft-state').dataset.state = auto.draft.status
    document.title = (episode?.title || auto.draft.title || t('节目草稿', 'Episode draft')) + ' · ' + t('萌宠联播', 'MengCast')
  }
  get('auto-title').textContent = episode?.title || auto.draft?.title || t('制作一期萌宠联播', 'Produce a MengCast episode')
  const stages = {
    collect: t('正在采集资讯并准备声画计划', 'Collecting news and preparing the picture and sound plan'),
    voice: t('正在生成配音', 'Generating voice track'),
    shot: t('正在制作镜头', 'Producing shot'),
    compose: t('正在合成整期节目', 'Assembling episode'),
  }
  const canCollect = auto.textConfigured ?? auto.aiConfigured
  const readyToGenerate = canGenerate(auto)
  const interrupted = auto.draft?.status === 'interrupted'
  const collecting = draftPage && auto.draft?.status === 'collecting'
  get('auto-status').textContent = activity?.error ? (topicError(activity) ?? t(activity.error, 'Production failed. Check the local workbench log for details.')) :
    interrupted ? t('上次处理已中断，可在本页重新采集。', 'The previous run was interrupted. You can collect again from this page.') :
    running && activity ? (stages[activity.stage] ?? t('正在处理', 'Working')) +
    (activity.index === undefined ? '…' : t(` · 第 ${activity.index + 1} 段`, ` · Shot ${activity.index + 1}`)) :
      episode?.video ? t('成片已就绪，可以直接播放。', 'The episode is ready to play.') :
        !canCollect || (episode && !readyToGenerate) ? t('请补齐采集或待制作镜头所需的服务配置。', 'Configure the services needed to collect sources or produce the remaining shots.') :
          episode?.previousVideo ? t('新节目待制作，播放器显示上一期成片。', 'The new episode is ready to produce. The player shows the previous episode.') :
            episode ? t('声画计划已就绪。', 'The picture and sound plan is ready.') : t('点击开始采集，准备第一期节目。', 'Collect sources to prepare your first episode.')
  get('auto-status').classList.toggle('error', Boolean(activity?.error || interrupted))
  get('auto-status').hidden = Boolean(draftPage && (collecting || (!activity?.error && !interrupted && !running &&
    episode && !episode.previousVideo && (readyToGenerate || episode.video))))
  get('collect').disabled = sending || running || !canCollect
  get('collect').hidden = collecting
  get('collect').textContent = draftId ? t('重新采集', 'Collect again') : t('开始采集', 'Collect sources')
  // 采集失败或中断时直接在错误卡片下方外露恢复按钮；已有核验原文时优先提供「继续采集」。
  const canResumeResearch = Boolean(draftPage && !episode && auto.research?.sources?.length)
  const showRecovery = Boolean(draftPage && !collecting && !running && (activity?.error || interrupted) && (!episode || activity?.stage === 'collect'))
  const resumeButton = get('resume-collect')
  resumeButton.hidden = !showRecovery
  resumeButton.disabled = sending || running || !canCollect
  resumeButton.textContent = canResumeResearch
    ? t('继续采集（复用已核验原文）', 'Continue collection (reuse verified sources)')
    : t('重试采集', 'Retry collection')
  renderDraftDiagnostic(activity, interrupted, { draftPage, running })
  renderDraftProgress(activity, collecting)
  if (draftPage) {
    get('topic-refine').querySelector('summary').textContent = collecting
      ? t('采集条件', 'Collection criteria') : t('调整采集条件', 'Adjust collection criteria')
    for (const field of ['topic-query', 'topic-mode', 'topic-from', 'topic-to']) get(field).disabled = collecting
    get('draft-preview-pending').hidden = !collecting || Boolean(episode)
    get('draft-preview-message').textContent = t('串联单完成后可预览', 'Preview available when the running order is ready')
    get('draft-shot-count').hidden = !episode
    if (episode) {
      const count = episode.shots.length
      get('draft-shot-count').textContent = t(count + ' 段', count === 1 ? '1 segment' : count + ' segments')
    }
    get('auto-generate').hidden = Boolean(collecting || running || !episode)
    get('auto-generate').classList.add('primary')
  }
  get('auto-generate').disabled = sending || running || !readyToGenerate
  get('auto-generate').textContent = episode?.shots.some(shot => shot.pending)
    ? t('继续生成', 'Resume generation') : t('生成视频', 'Generate video')
  const playable = episode?.video ?? episode?.previousVideo
  showMedia(get('auto-video'), playable ? episodeMedia(playable) : '')
  get('auto-poster').hidden = draftPage || Boolean(playable)
  get('auto-download').hidden = !playable
  if (playable) get('auto-download').href = episodeMedia(playable)
  if (draftPage) {
    get('draft-finished').hidden = !playable
    get('draft-finished-title').textContent = !episode?.video && episode?.previousVideo
      ? t('上次生成的成片', 'Last rendered episode') : t('整期成片', 'Finished episode')
  }
  get('auto-source').hidden = !episode
  get('auto-details').hidden = !episode
  renderProduction(episode, episodeMedia, retryMaterial, sending || running)
  renderResearch(auto.research ?? episode?.research, episode?.research, continueResearch, sending || running || !canCollect)
  if (!episode) return
  get('auto-source').href = episode.story.source
  get('story-summary').textContent = episode.stories?.map(story => story.title).join(' · ') ?? episode.story.summary
  const snapshot = JSON.stringify([episode.id, episode.shots, running, sending, auto.generationConfigured, auto.speechConfigured ?? auto.aiConfigured, canCollect])
  if (lastShots === snapshot) return
  lastShots = snapshot
  get('auto-shots').replaceChildren(...episode.shots.map((shot, index) => {
    const li = document.createElement('li')
    const text = document.createElement('span')
    text.textContent = [shot.sectionTitle || shot.story?.title, shot.kind ? pictureLabel(shot.kind) : shot.name, shot.text].filter(Boolean).join(' · ')
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = shot.pending ? t('继续生成', 'Resume') : shot.video || shot.error ? t('重做这段', 'Regenerate shot') : t('生成这段', 'Generate shot')
    button.disabled = sending || running || !canGenerate(auto, index)
    button.onclick = () => runEpisode('generate', index)
    li.append(text, button)
    if (shot.error) {
      const error = document.createElement('p')
      error.className = 'status error'
      error.textContent = shot.error
      li.append(error)
    }
    if (shot.video) {
      const video = document.createElement('video')
      video.controls = video.playsInline = true
      video.preload = 'metadata'
      video.src = episodeMedia(shot.video)
      li.append(video)
    }
    return li
  }))
}

async function refreshEpisode() {
  const state = await request(episodeEndpoint)
  get('logout-form').hidden = false
  get('sample-view-link').hidden = false
  get('episode-home').hidden = !draftId
  // 登录后的示例只读取预制资源，不参与采集、任务轮询或生产草稿更新。
  if (sampleView) {
    get('collect').hidden = true
    auto = { running: false }
    if (!demos) await loadDemos()
    renderEpisode()
    return
  }
  auto = state
  manual.syncSettings({ generationConfigured: auto.generationConfigured, speechSpeed: auto.speechSpeed })
  renderEpisode()
  await refreshHistory()
}

/** 自动流程发起后只轮询状态，翻页不会自动重试付费请求。 */
async function runEpisode(action, index, questionId, resume = false) {
  if (sending || !auto || auto.running) return
  const criteria = action === 'collect' && !questionId && !resume ? topicInput() : undefined
  if (criteria) topicEdited = true
  if (sampleView) {
    if (action === 'generate' && chosenDemo) {
      shownDemo = chosenDemo
      renderEpisode()
      void get('auto-video').play().catch(() => {})
    }
    return
  }
  const needsShot = index !== undefined || auto.episode?.shots.some(shot => !shot.video || shot.pending)
  if (action === 'generate' && !auto.episode?.stories && needsShot &&
    !confirm(t('生成缺失或选中的镜头会使用视频与配音 API 额度。继续？', 'This will use video and voice API credits. Continue?'))) return
  sending = true
  renderEpisode()
  let failure
  let navigated = false
  try {
    if (action === 'collect' && !draftId && !questionId && !resume) {
      const result = await submitEpisode('', criteria, '/api/episodes')
      navigated = true
      location.assign('/episodes/' + encodeURIComponent(result.id) + '?lang=' + language)
      return
    }
    await submitEpisode(action, resume ? { resume: true } : questionId ? { questionId } : criteria ?? { id: auto.episode?.id, index })
    if (draftPage && action === 'collect') get('topic-refine').open = false
    await refreshEpisode()
  } catch (error) {
    failure = error.message
  } finally {
    sending = false
    if (!navigated) {
      renderEpisode()
      if (failure) {
        get('auto-status').hidden = false
        get('auto-status').classList.add('error')
        get('auto-status').textContent = failure
        // 提交失败时延迟再恢复常规轮询，避免 800ms 后立即冲掉报错提示。
        clearTimeout(timer)
        timer = setTimeout(tickEpisode, 5000)
      } else {
        clearTimeout(timer)
        timer = setTimeout(tickEpisode, 800)
      }
    }
  }
}

/** 续查请求只传问题编号。 */
function continueResearch(questionId) {
  void runEpisode('collect', undefined, questionId)
}

function submitEpisode(action, body, endpoint = episodeEndpoint) {
  return request(action ? endpoint + '/' + action : endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
}

async function retryMaterial(index, visualIndex, button) {
  try {
    await submitEpisode('preview', { index, visualIndex })
    await refreshEpisode()
  } catch (error) {
    const message = button.parentElement?.querySelector('[role="status"]')
    if (message) message.textContent = error.message
    button.disabled = false
  }
}

async function tickEpisode() {
  clearTimeout(timer)
  try { await refreshEpisode() }
  catch (error) {
    if (error.statusCode === 401 && error.code === 'authentication-required') return
    if (draftId && error.statusCode === 404) {
      get('episode-home').hidden = false
      get('draft-actions').hidden = false
      get('copy-draft-link').hidden = true
      get('auto-status').hidden = false
      get('auto-status').textContent = t('这期草稿不存在。可返回节目历史。', 'This draft could not be found. Return to episode history.')
      return
    }
    get('auto-status').hidden = false
    get('auto-status').textContent = t('无法连接后台，正在重试。', 'Backend unavailable. Retrying.')
  }
  if (!sampleView || !demos) timer = setTimeout(tickEpisode, auto?.running ? 1200 : 5000)
}

get('collect').onclick = () => runEpisode('collect')
get('resume-collect').onclick = () => runEpisode('collect', undefined, undefined, Boolean(!auto?.episode && auto?.research?.sources?.length))
get('topic-query').oninput = () => {
  topicEdited = true
  if (!draftPage) get('topic-refine').open = false
  for (const key of ['mode', 'from', 'to']) get('topic-' + key).value = ''
}
get('topic-query').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing && !get('collect').disabled) {
    event.preventDefault()
    void runEpisode('collect')
  }
}
get('auto-generate').onclick = () => runEpisode('generate')

initSettingsDialog({ request, setStudioMenu, onSaved: refreshEpisode })
void tickEpisode()
