import { t } from './language.js'
import { get } from './api.js'

let researchSignature = ''
let sourcingSignature = ''
let activeResearch
let resumeQuestion
let researchBusy

export function planLink(source, label = t('原文 ↗', 'Source ↗')) {
  const link = document.createElement('a')
  const url = URL.parse(source)
  if (!url || url.protocol !== 'https:' || url.username || url.password) return link
  link.href = url.href
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  link.textContent = label
  return link
}

function describeResearch(fields) {
  const description = document.createElement('dl')
  for (const [label, value] of fields) {
    if (!value) continue
    const term = document.createElement('dt')
    term.textContent = label
    const detail = document.createElement('dd')
    detail.textContent = value
    description.append(term, detail)
  }
  return description
}

/** 按报道展开画面需求，保留每次取材的结果与可打开的来源。 */
export function renderVisualSourcing(traces, shots) {
  const panel = get('visual-sourcing')
  panel.hidden = !traces?.length
  const bindings = shots?.filter(shot => shot.visualTaskIds?.length).map(({ visualTaskIds, visualFallbackReason }) => ({
    visualTaskIds, visualFallbackReason,
  })) ?? []
  const next = JSON.stringify([traces ?? [], bindings])
  if (next === sourcingSignature) return
  sourcingSignature = next
  get('visual-sourcing-title').textContent = t('画面取材记录', 'Visual sourcing')
  const actions = {
    original: t('检查原文', 'Inspect original'),
    linked: t('查阅关联来源', 'Inspect linked source'),
    x: t('查阅 X 帖子', 'Read X conversation'),
    search: t('定向搜索', 'Targeted search'),
    media: t('核对或准备媒体', 'Check or prepare media'),
    card: t('制作原文图卡', 'Prepare source card'),
  }
  const states = {
    ready: t('已有结果', 'Results available'),
    empty: t('未找到素材', 'No material found'),
    pending: t('待核', 'Needs review'),
    failed: t('失败', 'Failed'),
  }
  const coverageStates = {
    complete: t('已返回', 'Retrieved'),
    partial: t('部分返回', 'Partially retrieved'),
    failed: t('未取得', 'Unavailable'),
  }
  const items = (traces ?? []).map(story => {
    const section = document.createElement('article')
    const heading = document.createElement('h3')
    const source = planLink(story.source, story.title + ' ↗')
    heading.append(source.href ? source : story.title)
    section.append(heading)
    if (story.oralReason) {
      const oral = document.createElement('p')
      const label = document.createElement('strong')
      label.textContent = t('采用口播', 'Anchor narration')
      oral.append(label, ' · ', story.oralReason)
      section.append(oral)
    }
    const chosen = new Set(story.chosenIds)
    for (const need of story.needs) {
      const purpose = document.createElement('h4')
      const adopted = bindings.find(shot => shot.visualTaskIds.includes(need.id))
      const fallback = need.coverageReason ?? adopted?.visualFallbackReason
      const background = need.backgroundIds?.length
      const coverage = need.coverage ?? (fallback ? 'anchor'
        : adopted || need.candidateIds.some(id => chosen.has(id)) ? 'direct' : need.id ? 'unused' : '')
      const state = {
        anchor: t('采用口播', 'Anchor narration used'),
        direct: t('已有入选素材', 'Material selected'),
        illustration: t('采用示意画面', 'Illustration used'),
        unused: t('未采用', 'Not used'),
      }[coverage]
      const modalityLabel = {
        footage: t('实拍素材', 'Footage'),
        animation: t('示意动画', 'Animation'),
        card: t('新闻图卡', 'Info card'),
      }[need.modality]
      purpose.textContent = [need.purpose, modalityLabel, need.critical && t('关键画面', 'Key visual'), state].filter(Boolean).join(' · ')
      const details = describeResearch([
        [t('原文依据', 'Source evidence'), need.evidence],
        [t('背景候选', 'Context only'), background ? t(`${background} 项`, String(background)) : undefined],
        [t('示意方案', 'Explanatory animation plan'), need.animationBrief],
        [t('口播理由', 'Reason for anchor narration'), fallback],
      ])
      section.append(purpose)
      if (details.childElementCount) section.append(details)
      const attempts = document.createElement('ul')
      for (const attempt of need.attempts) {
        const item = document.createElement('li')
        const status = document.createElement('span')
        status.className = 'sourcing-state'
        status.dataset.state = attempt.status
        status.textContent = states[attempt.status]
        item.append(actions[attempt.action], ' · ', status)
        if (attempt.role === 'background') item.append(' · ', t('仅作背景', 'Context only'))
        const link = planLink(attempt.source)
        if (link.href) item.append(' · ', link)
        if (attempt.count > 0) item.append(' · ', t(`${attempt.count} 项素材`, `${attempt.count} media items`))
        if (attempt.query) item.append(' · ', attempt.query)
        if (attempt.reason) {
          const reason = document.createElement('p')
          reason.textContent = attempt.reason
          item.append(reason)
        }
        if (attempt.coverage) {
          const { original, thread, replies, replyCount, replyPages, hasMore } = attempt.coverage
          const coverageRows = [
            [t('原帖', 'Original post'), coverageStates[original]],
            [t('作者自续帖', 'Author thread'), coverageStates[thread]],
            [t('回复', 'Replies'), coverageStates[replies]],
            [t('已读取', 'Read'), t(`${replyPages} 页、${replyCount} 条回复`, `${replyPages} pages, ${replyCount} replies`)],
          ]
          if (hasMore) coverageRows.push(['', t('仍有后续页', 'More pages available')])
          const detail = document.createElement('p')
          detail.textContent = coverageRows.map(pair => pair.filter(Boolean).join(' ')).join(' · ')
          item.append(detail)
        }
        attempts.append(item)
      }
      section.append(attempts)
    }
    return section
  })
  get('visual-sourcing-items').replaceChildren(...items)
}

/** 证据链接使用稳定编号，补查之前的来源不会跟着编排顺序变化。 */
function sourceLinks(sources) {
  const list = document.createElement('ul')
  list.className = 'research-sources'
  for (const source of sources) {
    const { story } = source
    const item = document.createElement('li')
    const link = planLink(story.source, story.title + ' ↗')
    item.append(link.href ? link : story.title)
    if (story.publisher) {
      const publisher = document.createElement('span')
      publisher.className = 'research-publisher'
      publisher.textContent = story.publisher
      item.append(publisher)
    }
    if (story.published) {
      const date = document.createElement('time')
      date.dateTime = story.published
      date.textContent = story.published.slice(0, 10)
      item.append(date)
    }
    list.append(item)
  }
  return list
}

function researchStep(title, context) {
  const section = document.createElement('section')
  const heading = document.createElement('h3')
  heading.textContent = title
  section.append(heading)
  if (context) {
    const line = document.createElement('p')
    line.textContent = context
    section.append(line)
  }
  return section
}

function canContinue(question) {
  return question.status === 'pending' || question.status === 'failed'
}

/** 只续查当前调研中的一个问题，正在采编时停用重复操作。 */
function researchAction(question, research, close) {
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = t('继续补查', 'Continue research')
  button.setAttribute('aria-label', t('继续补查：', 'Continue research: ') + question.question)
  button.disabled = researchBusy
  button.onclick = () => {
    if (researchBusy || JSON.stringify(research) !== JSON.stringify(activeResearch)) return
    close?.()
    resumeQuestion(question.id)
  }
  return button
}

const decisionFields = decision => [
  [t('采用理由', 'Why it was used'), decision.adoptionReason],
  [t('排在这里的原因', 'Why it comes here'), decision.positionReason],
]

/** 从调研记录生成对应的来源路径，归档的节目只供核对。 */
function fillResearchPath(panel, research, title, resumable) {
  panel.hidden = !research
  const content = panel.querySelector('.research-grid')
  if (!research) { content.replaceChildren(); return }
  const { initial, criteria } = research
  panel.querySelector('summary span').textContent = title
  panel.querySelector('.research-topic').textContent = criteria.topic
  const sources = new Map(research.sources.map(source => [source.id, source]))
  const forIds = ids => ids.map(id => sources.get(id)).filter(Boolean)
  const dates = [criteria.from, criteria.to].filter(Boolean).join(' – ')
  const fromFeeds = research.strategy === 'feeds'
  const discovery = researchStep(t('首轮采集', 'Initial collection'), fromFeeds
    ? t('从栏目可信资讯源采集', 'Collected from the section’s trusted feeds')
    : t('围绕具体事件检索', 'Searched for the specific event'))
  const counts = t(`${initial.candidates} 条候选 · ${initial.checked} 条已核查`, `${initial.candidates} candidates · ${initial.checked} verified`)
  const initialStatus = {
    failed: t('首轮采集失败', 'Initial collection failed'),
    partial: t('首轮仅完成部分采集', 'Initial collection partially completed'),
  }[initial.status]
  discovery.append(describeResearch([
    [t('日期范围', 'Date range'), dates],
    [t('结果', 'Result'), [initialStatus, counts].filter(Boolean).join(' · ')],
  ]), sourceLinks(research.sources.filter(source => source.stage === 'initial')))
  const followup = researchStep(t('补查核验', 'Follow-up verification'), research.planningFailed
    ? t('补查问题规划失败。', 'Follow-up planning failed.')
    : research.questions.length ? '' : t('本轮没有补查问题。', 'No follow-up questions in this round.'))
  for (const question of research.questions) {
    const article = document.createElement('article')
    const heading = document.createElement('h4')
    heading.textContent = question.question
    const status = document.createElement('p')
    status.className = 'research-state'
    status.dataset.state = question.status
    status.textContent = question.status === 'verified' ? t('已核实', 'Verified')
      : question.failure === 'search' ? t('搜索失败', 'Search failed')
        : question.failure === 'verification' ? t('核验失败', 'Verification failed') : t('待核实', 'Pending verification')
    article.append(heading, status, describeResearch([
      [t('为什么追查', 'Why it was investigated'), question.reason],
      [t('需要的证据', 'Evidence needed'), question.evidenceNeeded],
      [t('对节目的影响', 'Editorial impact'), question.impact],
      [t('核查结果', 'Finding'), question.result],
    ]), sourceLinks(forIds([...new Set([question.sourceId, ...question.sourceIds])])))
    if (resumable && canContinue(question)) article.append(researchAction(question, research))
    followup.append(article)
  }
  const order = researchStep(t('串联单编排', 'Running order decisions'), research.decisions.length ? ''
    : t('本次调研尚无串联单。', 'This research has no running order yet.'))
  for (const decision of research.decisions) {
    const article = document.createElement('article')
    const heading = document.createElement('h4')
    heading.textContent = t(`第 ${decision.index + 1} 段`, `Segment ${decision.index + 1}`)
    article.append(heading, describeResearch(decisionFields(decision)), sourceLinks(forIds(decision.sourceIds)))
    order.append(article)
  }
  const deferredReasons = {
    'not-selected': t('本期串联单未选用。', 'The running order did not select this source.'),
    'outside-editorial-limit': t('超出本期编排的资料数量上限。', 'This source exceeded the editorial source limit.'),
    'rundown-unavailable': t('本次尚无串联单，等待编排。', 'Waiting for a running order.'),
  }
  for (const deferred of research.deferred ?? []) {
    const article = researchStep(t('暂缓采用', 'Deferred source'), deferredReasons[deferred.reason])
    article.className = 'research-deferred'
    article.append(sourceLinks(forIds([deferred.sourceId])))
    order.append(article)
  }
  content.replaceChildren(discovery, followup, order)
}

/** 当最新调研还未写入串联单时，单独显示它及上期已归档的来源路径。 */
export function renderResearch(research, saved, resume, busy) {
  const savedSeparate = saved && JSON.stringify(saved) !== JSON.stringify(research)
  researchBusy = busy
  activeResearch = research
  resumeQuestion = resume
  const next = JSON.stringify([research, saved, busy])
  if (next === researchSignature) return
  researchSignature = next
  const shortcut = get('open-research')
  const title = t('整期来源路径', 'Episode source path')
  shortcut.hidden = !saved
  shortcut.textContent = title
  shortcut.setAttribute('aria-controls', savedSeparate ? 'saved-research-path' : 'research-path')
  fillResearchPath(get('saved-research-path'), savedSeparate ? saved : undefined, title, false)
  fillResearchPath(get('research-path'), research, savedSeparate ? t('本次调研路径', 'Latest research path') : title, true)
}

function openResearchPath() {
  const panel = get(get('open-research').getAttribute('aria-controls'))
  panel.open = true
  panel.querySelector('summary').focus()
  panel.scrollIntoView({ block: 'start' })
}
get('open-research').onclick = openResearchPath

const evidenceDialog = get('evidence-dialog')
get('close-evidence').setAttribute('aria-label', t('关闭', 'Close'))
get('close-evidence').onclick = () => evidenceDialog.close()

/** 单段依据取自该期已完成的串联单，和最新一次采集失败的结果分开。 */
export function showEvidence(segment, decision, research) {
  get('evidence-title').textContent = segment.name
  const sources = research.sources.filter(source => decision.sourceIds.includes(source.id))
  const references = researchStep(t('采用的原始来源', 'Original sources used'), sources.length ? ''
    : t('本段没有引用来源。', 'This segment has no source citations.'))
  references.append(sourceLinks(sources))
  const content = get('evidence-content')
  content.replaceChildren(references, describeResearch(decisionFields(decision)))
  if (JSON.stringify(research) === JSON.stringify(activeResearch)) {
    for (const question of research.questions.filter(item => canContinue(item) && decision.sourceIds.includes(item.sourceId))) {
      content.append(researchAction(question, research, () => evidenceDialog.close()))
    }
  }
  evidenceDialog.showModal()
}
