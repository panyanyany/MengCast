import { t } from './language.js'
import { get } from './api.js'
import { planLink, renderVisualSourcing, showEvidence } from './research.js'

const player = get('plan-video')
let plan
let selection = 0
let visualSelection = 0
let playMode = ''
let signature = ''
let timer
let materialRetry
let materialBusy
let materialSet = ''

function timecode(seconds) {
  const ticks = Math.round(seconds * 10)
  return String(Math.floor(ticks / 600)).padStart(2, '0') + ':' +
    ((ticks % 600) / 10).toFixed(1).padStart(4, '0')
}

/** 声画计划和恢复入口使用相同的素材类型名称。 */
export function pictureLabel(kind) {
  const labels = {
    anchor: t('主播镜头', 'Anchor shot'),
    image: t('图片', 'Image'),
    video: t('资料视频', 'Source video'),
    animation: t('示意动画', 'Explanatory animation'),
  }
  return labels[kind ?? 'anchor']
}

/** 旧节目只有一个画面，按同一套素材卡显示并保留已下载的预览。 */
function segmentVisuals(shot, speaker, media) {
  const current = shot.visuals?.length ? shot.visuals : [shot]
  return current.map(visual => {
    const kind = visual.kind ?? 'anchor'
    const anchor = kind === 'anchor'
    const reference = visual.preview ? media(visual.preview) : undefined
    const animation = kind === 'animation'
    const ready = reference ? 'ready' : visual.previewStatus
    return {
      label: visual.media?.sourceExcerpt ? t('原文图卡', 'Source excerpt card') : pictureLabel(kind),
      anchor,
      kind,
      poster: anchor ? (speaker === 'dog' ? '/ui/dog.jpg' : '/ui/cat.jpg') : kind === 'image' ? reference : undefined,
      video: kind === 'video' || animation ? reference : undefined,
      credit: anchor ? t('AI 主播', 'AI anchor') : pictureLabel(kind),
      title: visual.media?.title || pictureLabel(kind),
      source: visual.media?.source,
      excerptRange: visual.media?.excerptRange,
      sourceExcerpt: visual.media?.sourceExcerpt,
      license: visual.media?.license,
      status: ready,
      error: visual.previewError,
      canRetry: (animation || Boolean(visual.media)) && ready !== 'ready' && ready !== 'preparing',
    }
  })
}

/** 从本地媒体句柄准备每段预览，来源链接仅供编辑查阅。 */
function liveSegment(shot, index, start, end, media) {
  const anchor = !shot.kind || shot.kind === 'anchor'
  const voice = shot.speaker ?? (index === 1 ? 'dog' : 'cat')
  const label = pictureLabel(shot.kind)
  const speaker = voice === 'dog' ? t('狗主播', 'Dog anchor') : t('猫主播', 'Cat anchor')
  const visuals = segmentVisuals(shot, voice, media)
  const license = {
    unknown: t('许可不明', 'License unknown'),
    allowed: t('允许使用', 'Use permitted'),
    prohibited: t('禁止使用', 'Use prohibited'),
  }[shot.media?.license]
  return {
    name: shot.sectionTitle || (shot.story ? shot.story.title + ' · ' + label : speaker),
    headline: shot.sectionTitle ?? shot.story?.title,
    start, end, anchor, line: shot.text, visuals,
    description: shot.kind
      ? [visuals.map(visual => visual.label).join(' → '), shot.purpose, shot.reason,
        shot.visualFallbackReason && t('口播理由 ', 'Reason for anchor narration ') + shot.visualFallbackReason].filter(Boolean).join(' · ')
      : t('演播室全屏，字幕置底', 'Full-screen studio shot, captions below'),
    credit: anchor ? t('AI 主播', 'AI anchor') : label,
    source: shot.story?.source, mediaSource: shot.media?.source, license,
    kind: shot.video ? 'video' : 'image', video: shot.video ? media(shot.video) : undefined,
  }
}

function describe(index) {
  const segment = plan.segments[index]
  const visual = segment.visuals?.[visualSelection]
  get('plan-broadcast').hidden = visual ? playMode === 'source' : !segment.anchor || playMode === 'source'
  get('plan-headline').textContent = segment.headline ?? plan.title
  get('plan-credit').textContent = visual?.credit ?? segment.credit
  get('plan-line').textContent = segment.line || t('静音片尾', 'Silent credits')
  get('plan-caption').textContent = segment.line
  for (const [i, button] of [...get('plan-rundown').querySelectorAll('[data-rundown-select]')].entries()) {
    button.setAttribute('aria-current', String(i === index))
  }
}

function unavailableVisual(visual) {
  if (visual.status === 'preparing') return t('正在准备预览', 'Preparing preview')
  if (visual.status === 'failed') return visual.error || t('预览失败', 'Preview failed')
  return t('暂无可播放的预览', 'Preview unavailable')
}

/** 素材卡只控制自己的媒体元素。轮询时保留未变化卡片的播放位置和焦点。 */
function renderMaterials(segment, index) {
  const panel = get('segment-materials')
  const list = get('materials-list')
  const visuals = segment.visuals?.map((visual, visualIndex) => ({ visual, visualIndex })).filter(item => !item.visual.anchor)
  if (!visuals) { panel.hidden = true; materialSet = ''; return }
  panel.hidden = false
  const key = plan.id + ':' + index
  if (materialSet !== key) {
    list.replaceChildren()
    list.scrollLeft = 0
    materialSet = key
  }
  if (!visuals.length) {
    if (list.children[0]?.dataset.empty !== 'true') {
      const empty = document.createElement('li')
      empty.dataset.empty = 'true'
      empty.className = 'status'
      empty.textContent = t('这段安排了主播口播。', 'This segment is an anchor shot.')
      list.replaceChildren(empty)
    }
    return
  }
  for (const [position, { visual, visualIndex }] of visuals.entries()) {
    const old = list.children[position]
    if (old?.dataset.material === JSON.stringify(visual)) {
      const retry = old.querySelector('button')
      if (retry && retry.dataset.sending !== 'true') retry.disabled = materialBusy
      continue
    }
    const card = document.createElement('li')
    card.className = 'material-card'
    card.dataset.material = JSON.stringify(visual)
    const frame = document.createElement('div')
    frame.className = 'material-screen'
    const footer = document.createElement('div')
    footer.className = 'material-footer'
    const label = document.createElement('span')
    label.className = 'material-kind'
    label.textContent = visual.label
    const title = document.createElement('p')
    title.textContent = visual.title
    footer.append(label, title)
    if (visual.poster) {
      const original = document.createElement('a')
      original.href = visual.poster
      original.target = '_blank'
      original.rel = 'noopener'
      original.className = 'material-original'
      const openImage = visual.sourceExcerpt ? t('查看图卡', 'View source card') : t('查看原图', 'View original image')
      original.setAttribute('aria-label', openImage + ' · ' + visual.title)
      const photo = document.createElement('img')
      photo.src = visual.poster
      photo.alt = visual.sourceExcerpt || visual.title
      photo.loading = 'lazy'
      const view = document.createElement('span')
      view.textContent = openImage + ' ↗'
      original.append(photo, view)
      frame.append(original)
    } else if (visual.video) {
      const video = document.createElement('video')
      video.src = visual.video
      video.preload = 'metadata'
      video.controls = true
      video.playsInline = true
      video.setAttribute('aria-label', t('播放素材', 'Play material') + ' · ' + visual.title)
      frame.append(video)
    } else {
      const message = document.createElement('p')
      message.setAttribute('role', 'status')
      message.textContent = unavailableVisual(visual)
      if (visual.status === 'failed') message.className = 'error'
      frame.append(message)
      if (visual.canRetry && materialRetry) {
        const retry = document.createElement('button')
        retry.type = 'button'
        retry.textContent = t('重试素材预览', 'Retry material preview')
        retry.disabled = materialBusy
        retry.onclick = async () => {
          retry.dataset.sending = 'true'
          retry.disabled = true
          await materialRetry(index, visualIndex, retry)
          delete retry.dataset.sending
          if (retry.isConnected) retry.disabled = materialBusy
        }
        frame.append(retry)
      }
    }
    const source = planLink(visual.source, t('来源 ↗', 'Source ↗'))
    if (source.href) footer.append(source)
    const { startSeconds, endSeconds } = visual.excerptRange ?? {}
    if (Number.isFinite(startSeconds) && Number.isFinite(endSeconds) && startSeconds >= 0 && endSeconds > startSeconds) {
      const range = document.createElement('small')
      range.className = 'material-timecodes'
      range.textContent = t('原片时码', 'Original timecode') + ' ' + timecode(startSeconds) + '–' + timecode(endSeconds)
      footer.append(range)
    }
    const license = {
      unknown: t('许可不明', 'License unknown'),
      allowed: t('允许使用', 'Use permitted'),
    }[visual.license]
    if (license) {
      const note = document.createElement('small')
      note.textContent = license
      footer.append(note)
    }
    card.append(frame, footer)
    if (old) old.replaceWith(card)
    else list.append(card)
  }
  while (list.children.length > visuals.length) list.lastElementChild.remove()
}

function showVisual(segment, index, autoplay = false) {
  const visual = segment.visuals?.[index]
  visualSelection = index
  const posterUrl = visual?.poster ?? segment.poster
  const poster = get('plan-image')
  if (posterUrl) poster.src = posterUrl
  else poster.removeAttribute('src')
  poster.alt = visual?.title ?? segment.name
  poster.hidden = !posterUrl
  const placeholder = get('plan-empty')
  placeholder.hidden = Boolean(posterUrl || visual?.video) || !visual
  if (!placeholder.hidden) placeholder.textContent = unavailableVisual(visual)
  player.pause()
  player.hidden = !visual?.video
  if (visual?.video) {
    player.muted = true
    if (player.getAttribute('src') !== visual.video) player.src = visual.video
    else player.currentTime = 0
    if (autoplay) void player.play().catch(() => {})
  }
  get('plan-caption').hidden = false
  describe(selection)
}

/** 选中一段时显示排版静帧，视频素材可按该段时码单独预览。 */
function select(index, play = false) {
  clearTimeout(timer)
  player.pause()
  playMode = ''
  get('preview-rundown').textContent = t('从头预览', 'Preview from start')
  get('preview-segment').textContent = t('预览本段', 'Preview segment')
  selection = index
  const segment = plan.segments[index]
  showVisual(segment, 0)
  renderMaterials(segment, index)
  if (play && segment.kind === 'video' && (segment.video || (!segment.visuals && plan.sample))) {
    startPlayback(segment.video ? 0 : segment.start, segment.video ? 'source' : 'segment', segment.video || plan.sample)
  }
}

function startPlayback(start, mode, source) {
  if (player.getAttribute('src') !== source) player.src = source
  player.currentTime = start
  player.muted = false
  playMode = mode
  player.hidden = false
  get('plan-image').hidden = true
  get('plan-empty').hidden = true
  get('plan-caption').hidden = true
  describe(selection)
  void player.play().catch(() => {})
}

/** 未生成时按声画计划的段内顺序预览所有画面槽位。 */
function playDraft(from, whole) {
  const mode = whole ? 'timed' : 'timed-segment'
  const control = get(whole ? 'preview-rundown' : 'preview-segment')
  function advance(index, item = 0) {
    if (item === 0) select(index)
    playMode = mode
    control.textContent = t('停止预览', 'Stop preview')
    const segment = plan.segments[index]
    const slots = segment.visuals?.length ?? 1
    showVisual(segment, item, true)
    timer = setTimeout(() => {
      if (item + 1 < slots) advance(index, item + 1)
      else if (whole && plan.segments[index + 1]) advance(index + 1)
      else {
        playMode = ''
        player.pause()
        control.textContent = whole ? t('从头预览', 'Preview from start') : t('预览本段', 'Preview segment')
      }
    }, (segment.end - segment.start) * 1000 / slots)
  }
  advance(from)
}

get('preview-rundown').onclick = () => {
  if (!plan) return
  if (playMode === 'timed') { select(selection); return }
  if (plan.sample) {
    select(0)
    startPlayback(0, 'all', plan.sample)
    return
  }
  playDraft(0, true)
}
get('preview-segment').onclick = () => playMode === 'timed-segment' ? select(selection) : playDraft(selection, false)
player.ontimeupdate = () => {
  if (!plan?.sample) return
  if (playMode === 'segment' && player.currentTime >= plan.segments[selection].end) player.pause()
  if (playMode === 'all') {
    const index = plan.segments.findIndex(row => player.currentTime < row.end)
    if (index >= 0 && index !== selection) { selection = index; describe(index) }
  }
}

/** 同一套节目结构同时驱动串联单、声画对照稿和画面预览。 */
export function renderProduction(episode, media, retry, busy = false) {
  materialRetry = retry
  materialBusy = busy
  renderVisualSourcing(episode?.visualSourcing, episode?.shots)
  const panel = get('production')
  panel.hidden = !episode
  if (!episode) {
    clearTimeout(timer)
    player.pause()
    plan = undefined
    signature = ''
    materialSet = ''
    return
  }
  const date = /^\d{4}-\d{2}-\d{2}/.exec(episode.date ?? episode.story?.published ?? '')?.[0]
  const next = JSON.stringify([episode.id, episode.title, date, episode.video, episode.segments, episode.shots, episode.research])
  if (next === signature) {
    if (plan?.segments[selection]) renderMaterials(plan.segments[selection], selection)
    return
  }
  signature = next
  const previousSelection = plan?.id === episode.id ? selection : 0
  const previousSegment = plan?.id === episode.id ? plan.segments[selection] : undefined
  const sources = new Map(episode.sources?.map(entry => [entry.id, entry.story]))
  let offset = 0
  const segments = episode.segments ?? episode.shots.map((shot, index) => {
    const start = offset
    offset += shot.duration ?? Math.min(15, Math.max(3, Math.ceil(shot.text.length / 4)))
    return {
      ...liveSegment(shot, index, start, offset, media),
      references: (shot.sourceIds ?? []).map(id => sources.get(id)).filter(Boolean),
    }
  })
  get('plan-station-name').textContent = t('萌宠联播', 'MengCast')
  get('plan-edition-name').textContent = t('科技简报', 'SCIENCE BRIEF')
  const editionDate = get('plan-edition-date')
  editionDate.hidden = !date
  editionDate.dateTime = date ?? ''
  editionDate.textContent = date?.replaceAll('-', '.') ?? ''
  plan = { id: episode.id, title: episode.title, segments, sample: episode.segments ? episode.video : episode.video ? media(episode.video) : undefined }
  get('preview-segment').hidden = Boolean(episode.segments)
  get('materials-title').textContent = t('本段采用的素材', 'Materials used in this segment')
  const list = []
  const table = []
  for (const [index, segment] of segments.entries()) {
    const item = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.rundownSelect = ''
    const label = document.createElement('span')
    label.textContent = segment.name
    const timing = document.createElement('span')
    timing.textContent = timecode(segment.start) + '–' + timecode(segment.end)
    button.append(label, timing)
    button.onclick = () => select(index, true)
    item.append(button)
    const decision = episode.research?.decisions.find(entry => entry.index === index)
    if (decision) {
      const evidence = document.createElement('button')
      evidence.type = 'button'
      evidence.className = 'rundown-evidence'
      evidence.textContent = t('查看依据', 'View evidence')
      evidence.setAttribute('aria-label', t('查看依据：', 'View evidence: ') + segment.name)
      evidence.setAttribute('aria-haspopup', 'dialog')
      evidence.onclick = () => showEvidence(segment, decision, episode.research)
      item.append(evidence)
    }
    list.push(item)

    const row = document.createElement('tr')
    for (const text of [timing.textContent, segment.description, segment.line || t('静音片尾', 'Silent credits')]) {
      row.insertCell().textContent = text
    }
    const source = row.insertCell()
    const credit = [segment.credit, segment.license].filter(Boolean).join(' · ')
    if (credit) source.append(document.createTextNode(credit + ' · '))
    const primarySource = segment.source || episode.source || episode.story?.source
    source.append(planLink(primarySource))
    for (const reference of segment.references ?? []) {
      if (reference.source !== primarySource) source.append(' · ', planLink(reference.source, reference.title + ' ↗'))
    }
    if (segment.mediaSource && segment.mediaSource !== segment.source) {
      source.append(' · ', planLink(segment.mediaSource, t('素材 ↗', 'Media ↗')))
    }
    table.push(row)
  }
  get('plan-rundown').replaceChildren(...list)
  get('plan-script').replaceChildren(...table)
  const current = segments[previousSelection]
  if (previousSegment && current && previousSegment.start === current.start && previousSegment.end === current.end &&
      previousSegment.visuals?.length === current.visuals?.length) {
    const changed = JSON.stringify(previousSegment.visuals?.[visualSelection]) !== JSON.stringify(current.visuals?.[visualSelection])
    if (changed && !['all', 'segment', 'source'].includes(playMode)) showVisual(current, visualSelection, playMode.startsWith('timed'))
    else describe(previousSelection)
    renderMaterials(current, previousSelection)
  } else select(Math.min(previousSelection, segments.length - 1))
}
