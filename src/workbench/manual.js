import { t } from './language.js'
import { get, RequestFailure, showMedia } from './api.js'

const storageKey = 'mengcast-workbench-v1'
const defaultPrompt = '主播正视镜头，用自然克制的普通话播音方式跟随原始配音。固定机位，保留主播造型与演播室。'

class JobFailure extends Error {
  constructor(message, recoverable) {
    super(message)
    this.recoverable = recoverable
  }
}

/** 每个镜头保存独立配音和语速，成片只在生成成功后替换。 */
function newShot(name, image = 'cat.jpg') {
  return { key: crypto.randomUUID(), kind: 'anchor', name, image, prompt: defaultPrompt }
}

function readDraft() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey))
    if (saved && Array.isArray(saved.shots) && saved.shots.length) return saved
  } catch { /* 本地草稿损坏时从默认镜头开始。 */ }
  return { shots: [newShot(t('猫主播开场', 'Cat anchor opening')), newShot(t('狗主播接播', 'Dog anchor handoff'), 'dog.jpg')] }
}

/** 初始化手动制作面板，独立管理浏览器本地草稿、单镜头生成与导出。 */
export function initManualWorkbench({ request, media }) {
  const draft = readDraft()
  let selected = draft.shots[0].key
  let generationConfigured = false
  let defaultSpeed = 1
  let exporting = false
  const busy = new Set()
  const shotNow = () => draft.shots.find(shot => shot.key === selected)
  const effectiveSpeed = shot => shot.speed ?? defaultSpeed

  function save() {
    localStorage.setItem(storageKey, JSON.stringify(draft))
  }

  function status(text, error = false) {
    get('status').textContent = text
    get('status').classList.toggle('error', error)
  }

  function rowButton(label, title, action, disabled = false) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'move'
    button.textContent = label
    button.setAttribute('aria-label', title)
    button.disabled = disabled
    button.addEventListener('click', action)
    return button
  }

  /** 节目编排就是导出的时间轴顺序。 */
  function renderList() {
    const rows = draft.shots.map((shot, index) => {
      const row = document.createElement('li')
      row.className = `shot${shot.key === selected ? ' active' : ''}`
      const pick = document.createElement('button')
      pick.className = 'pick'
      pick.type = 'button'
      if (shot.key === selected) pick.setAttribute('aria-current', 'true')
      const title = document.createElement('span')
      title.textContent = shot.name || t('未命名镜头', 'Untitled shot')
      const state = document.createElement('span')
      state.textContent = busy.has(shot.key) ? t('处理中', 'Working') : shot.video ? t('可预览', 'Ready') : t('待制作', 'Not produced')
      pick.append(title, state)
      pick.addEventListener('click', () => { selected = shot.key; status(''); render() })
      const move = step => {
        const [item] = draft.shots.splice(index, 1)
        draft.shots.splice(index + step, 0, item)
        save()
        renderList()
      }
      row.append(
        pick,
        rowButton('↑', t('上移 ', 'Move up ') + title.textContent, () => move(-1), index === 0),
        rowButton('↓', t('下移 ', 'Move down ') + title.textContent, () => move(1), index === draft.shots.length - 1),
        rowButton('×', t('移除 ', 'Remove ') + title.textContent, () => {
          draft.shots.splice(index, 1)
          if (selected === shot.key) selected = draft.shots[Math.min(index, draft.shots.length - 1)].key
          save()
          render()
        }, draft.shots.length === 1 || busy.has(shot.key) || Boolean(shot.pending)),
      )
      return row
    })
    get('shots').replaceChildren(...rows)
    get('export').disabled = exporting || draft.shots.some(shot => !shot.video || busy.has(shot.key) || shot.pending)
  }

  /** 镜头设置和试听使用同一份草稿，在切换镜头时还原。 */
  function render() {
    const shot = shotNow()
    const active = busy.has(shot.key)
    const anchor = shot.kind === 'anchor'
    const image = anchor && shot.image ? media(shot.image) : ''
    showMedia(get('video'), shot.video ? media(shot.video) : '')
    showMedia(get('reference'), !shot.video ? image : '')
    get('empty-preview').hidden = Boolean(shot.video || image)
    get('preview-state').textContent = shot.video ? t('已生成片段', 'Generated clip') : image ? t('参考画面', 'Reference frame') : ''
    get('preview-name').textContent = shot.name || t('未命名镜头', 'Untitled shot')
    get('shot-kind').textContent = anchor ? t('主播镜头', 'Anchor shot') : t('导入片段', 'Imported clip')
    get('shot-name').value = shot.name
    get('anchor-fields').hidden = !anchor
    get('clip-fields').hidden = anchor
    get('anchor').value = ['cat.jpg', 'dog.jpg'].includes(shot.image) ? shot.image : 'custom'
    get('custom-reference').hidden = get('anchor').value !== 'custom'
    get('image-label').textContent = shot.imageName ?? ''
    get('audio-label').textContent = shot.audioName ?? t('上传录音或 TTS 配音后可试听语速', 'Upload a recording or TTS track to preview speed')
    get('speed').value = effectiveSpeed(shot)
    get('speed-value').value = effectiveSpeed(shot).toFixed(2) + '×'
    get('reset-speed').hidden = shot.speed === undefined
    get('prompt').value = shot.prompt ?? ''
    showMedia(get('voice'), shot.voice ? media(shot.voice) : '')
    get('prepare').disabled = active || !shot.audio
    get('generate').disabled = active || Boolean(shot.pending) || !generationConfigured || !shot.audio || !shot.image || !shot.prompt?.trim()
    get('generate').textContent = shot.video ? t('重新生成', 'Regenerate') : t('生成镜头', 'Generate shot')
    get('resume').hidden = !shot.pending
    get('resume').disabled = active
    renderList()
  }

  async function upload(file) {
    const extension = file.name.split('.').pop().toLowerCase()
    return (await request('/api/media?ext=' + encodeURIComponent(extension), { method: 'POST', body: file })).id
  }

  function submit(command, body) {
    return request('/api/jobs/' + command, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
  }

  /** 长任务轮询只查询状态。付费任务出错会保留可恢复的本地任务号。 */
  async function waitFor(id) {
    for (let attempt = 0; attempt < 360; attempt++) {
      const { state, error, recoverable } = await request('/api/jobs/' + encodeURIComponent(id))
      if (state === 'done') return
      if (state === 'failed') throw new JobFailure(error, recoverable)
      await new Promise(resolve => setTimeout(resolve, 1500))
    }
    throw new Error(t('等待超时，可稍后恢复下载。', 'Timed out. Resume the download later.'))
  }

  async function runShot(command) {
    const shot = shotNow()
    if (busy.has(shot.key)) return
    if (command === 'generate' && !confirm(t('提交该镜头会使用视频生成额度。继续？', 'This shot uses video generation credits. Continue?'))) return
    // 在发送付费请求前保存本地编号，避免请求超时后丢失恢复入口。
    if (command === 'generate') { shot.pending = crypto.randomUUID() + '.mp4'; save() }
    const input = { audio: shot.audio, image: shot.image, prompt: shot.prompt, speed: effectiveSpeed(shot), id: shot.pending }
    busy.add(shot.key)
    status(command === 'prepare' ? t('正在准备试听…', 'Preparing voice preview…') : t('正在等待镜头…', 'Waiting for shot…'))
    render()
    try {
      const { id } = await submit(command, input)
      if (command !== 'prepare') { shot.pending = id; save() }
      await waitFor(id)
      if (command === 'prepare' && shot.audio === input.audio && effectiveSpeed(shot) === input.speed) shot.voice = id
      if (command !== 'prepare') { shot.video = id; delete shot.pending }
      if (selected === shot.key) status(command === 'prepare' ? t('试听已就绪。', 'Voice preview is ready.') : t('镜头已就绪。', 'Shot is ready.'))
    } catch (error) {
      if (error instanceof JobFailure && (error.recoverable === false || /任务生成失败/.test(error.message))) delete shot.pending
      if (error instanceof RequestFailure && ((command === 'generate' && [400, 403, 413, 503].includes(error.statusCode)) ||
        (command === 'resume' && error.statusCode === 404))) delete shot.pending
      if (selected === shot.key) status(error.message || t('操作失败。', 'Operation failed.'), true)
    } finally {
      busy.delete(shot.key)
      save()
      render()
    }
  }

  function watchFile(id, accept) {
    get(id).addEventListener('change', async event => {
      const input = event.target
      const [file] = input.files
      input.value = ''
      if (!file) return
      try {
        status(t('正在上传…', 'Uploading…'))
        await accept(file)
        save()
        render()
        status(t('文件已就绪。', 'File is ready.'))
      } catch (error) { status(error.message, true) }
    })
  }

  get('settings').addEventListener('submit', event => event.preventDefault())
  get('shot-name').addEventListener('input', event => {
    shotNow().name = event.target.value
    get('preview-name').textContent = event.target.value
    save()
    renderList()
  })
  get('anchor').addEventListener('change', event => {
    shotNow().image = event.target.value === 'custom' ? shotNow().customImage : event.target.value
    save()
    render()
  })
  get('speed').addEventListener('input', event => {
    const shot = shotNow()
    shot.speed = Number(event.target.value)
    delete shot.voice
    save()
    render()
  })
  get('reset-speed').addEventListener('click', () => {
    const shot = shotNow()
    delete shot.speed
    delete shot.voice
    save()
    render()
  })
  get('prompt').addEventListener('input', event => {
    shotNow().prompt = event.target.value
    save()
    get('generate').disabled = !shotNow().prompt.trim() || !shotNow().audio || !shotNow().image ||
      busy.has(selected) || Boolean(shotNow().pending) || !generationConfigured
  })
  watchFile('image-file', async file => {
    const shot = shotNow()
    shot.image = shot.customImage = await upload(file)
    shot.imageName = file.name
  })
  watchFile('audio-file', async file => {
    const shot = shotNow()
    shot.audio = await upload(file)
    shot.audioName = file.name
    delete shot.voice
  })
  watchFile('clip-file', async file => {
    const shot = shotNow()
    shot.video = await upload(file)
  })
  watchFile('import-file', async file => {
    const video = await upload(file)
    const shot = { key: crypto.randomUUID(), kind: 'clip', name: file.name, video }
    draft.shots.push(shot)
    selected = shot.key
  })
  watchFile('subtitles', async file => {
    draft.subtitles = await upload(file)
    draft.subtitleName = file.name
    get('subtitle-label').textContent = file.name
  })
  get('source').value = draft.source ?? ''
  get('copy').value = draft.copy ?? ''
  get('subtitle-label').textContent = draft.subtitleName ?? ''
  for (const id of ['source', 'copy']) get(id).addEventListener('input', event => { draft[id] = event.target.value; save() })
  get('add').addEventListener('click', () => {
    const shot = newShot(t('新主播镜头', 'New anchor shot'))
    draft.shots.push(shot)
    selected = shot.key
    save()
    render()
  })
  get('import').addEventListener('click', () => get('import-file').click())
  for (const command of ['prepare', 'generate', 'resume']) get(command).addEventListener('click', () => runShot(command))
  get('export').addEventListener('click', async () => {
    const clips = draft.shots.map(shot => shot.video)
    if (exporting || clips.some(id => !id)) return
    exporting = true
    renderList()
    status(t('正在合成节目…', 'Assembling episode…'))
    try {
      const { id } = await submit('export', { clips, subtitles: draft.subtitles, source: draft.source })
      await waitFor(id)
      showMedia(get('episode'), media(id))
      get('download').href = media(id)
      get('output').hidden = false
      get('output').scrollIntoView({ block: 'nearest' })
      status(t('节目已导出。', 'Episode exported.'))
    } catch (error) { status(error.message, true) }
    finally { exporting = false; renderList() }
  })

  render()

  return {
    syncSettings({ generationConfigured: nextConfigured, speechSpeed }) {
      const configuredChanged = generationConfigured !== nextConfigured
      generationConfigured = nextConfigured
      const nextSpeed = speechSpeed ?? 1
      const speedChanged = nextSpeed !== defaultSpeed
      if (speedChanged) {
        defaultSpeed = nextSpeed
        for (const shot of draft.shots) {
          if (shot.speed === undefined) delete shot.voice
        }
        save()
      }
      if (configuredChanged || speedChanged) render()
    },
  }
}
