import { t } from './language.js'
import { get } from './api.js'

const configFields = { 'ai-base': 'apiBase', 'text-model': 'textModel', 'speech-model': 'speechModel', 'auto-feed': 'feed' }

/** 绑定顶部设置弹窗的表单读写、栏目 RSS 解析及主播镜头缓存清空操作。 */
export function initSettingsDialog({ request, setStudioMenu, onSaved }) {
  let originalResearchFeeds = ''
  let restorePresetFeeds = false

  get('research-feeds-label').textContent = t('栏目 RSS 来源', 'Research RSS feeds')
  get('research-feeds-help').textContent = t('每行填写一个来源，使用「来源名称 | HTTPS 订阅地址」格式。', 'One feed per line in the format “Source name | HTTPS feed URL”.')
  get('reset-research-feeds').textContent = t('恢复预设来源', 'Restore preset feeds')
  get('anchor-cache-label').textContent = t('主播镜头缓存', 'Anchor clip cache')
  get('clear-anchor-cache').textContent = t('清空缓存', 'Clear cache')

  function renderAnchorCache(cache) {
    const count = Number(cache?.count ?? 0)
    const bytes = Number(cache?.bytes ?? 0)
    const mb = (bytes / (1024 * 1024)).toFixed(1)
    get('anchor-cache-summary').textContent = count > 0
      ? t(`已缓存 ${count} 段 · ${mb} MB（自动保留最近 50 段）`, `${count} cached clips · ${mb} MB (keeps latest 50)`)
      : t('暂无缓存（自动保留最近 50 段）', 'No cached clips (keeps latest 50)')
    get('clear-anchor-cache').disabled = count <= 0
  }

  /** 将设置表里的来源清单转为结构化数据，未编辑时沿用后台已有配置。 */
  function researchFeedFields() {
    const input = get('research-feeds').value.trim()
    if (restorePresetFeeds) return { researchFeeds: null }
    if (input === originalResearchFeeds) return {}
    const message = t('请按「来源名称 | HTTPS 订阅地址」填写 1 至 6 个来源。', 'Enter 1 to 6 feeds in the format “Source name | HTTPS feed URL”.')
    const rows = input.split('\n').filter(row => row.trim())
    if (!rows.length || rows.length > 6) throw new Error(message)
    const researchFeeds = rows.map(row => {
      const separator = row.lastIndexOf('|')
      const title = row.slice(0, separator).trim()
      const url = row.slice(separator + 1).trim()
      if (separator < 1 || !title || URL.parse(url)?.protocol !== 'https:') throw new Error(message)
      return { title, url }
    })
    return { researchFeeds }
  }

  get('clear-anchor-cache').onclick = async () => {
    const ok = confirm(t('确定清空所有共享的主播镜头缓存吗？历史草稿中已生成的视频不受影响。', 'Clear all shared anchor clip caches? Existing videos in saved drafts will not be affected.'))
    if (!ok) return
    const button = get('clear-anchor-cache')
    button.disabled = true
    get('config-status').textContent = t('正在清空主播缓存…', 'Clearing anchor cache…')
    try {
      const result = await request('/api/settings/anchor-cache/clear', { method: 'POST' })
      renderAnchorCache(result.anchorCache)
      get('config-status').textContent = t(`已清空 ${result.cleared} 段主播缓存，历史草稿成片不受影响。`, `Cleared ${result.cleared} cached anchor clips. Saved drafts are unaffected.`)
    } catch (error) {
      get('config-status').textContent = error.message
      button.disabled = false
    }
  }

  get('research-feeds').oninput = () => { restorePresetFeeds = false }
  get('reset-research-feeds').onclick = () => {
    restorePresetFeeds = true
    get('research-feeds').value = ''
    get('config-status').textContent = t('保存后将恢复预设来源。', 'Saving will restore the preset feeds.')
  }

  get('open-config').onclick = async () => {
    setStudioMenu(false)
    get('config-dialog').showModal()
    get('config-status').textContent = t('正在读取设置…', 'Loading settings…')
    try {
      const config = await request('/api/settings')
      for (const [field, key] of Object.entries(configFields)) get(field).value = config[key] ?? ''
      originalResearchFeeds = (config.researchFeeds ?? []).map(feed => feed.title + ' | ' + feed.url).join('\n')
      get('research-feeds').value = originalResearchFeeds
      restorePresetFeeds = false
      get('default-speed').value = config.speechSpeed
      const fishSpeech = config.speechProvider === 'fish'
      get('compatible-speech-model').hidden = fishSpeech
      get('fish-speech-status').hidden = !fishSpeech
      get('fish-speech-status').textContent = t('配音使用 Fish Audio，由服务端配置。', 'Voice synthesis uses Fish Audio, configured on the server.')
      get('ai-key').placeholder = config.aiConfigured ? t('已配置，留空保留', 'Configured. Leave blank to keep it.') : t('请输入密钥', 'Enter API key')
      get('video-key').placeholder = config.generationConfigured ? t('已配置，留空保留', 'Configured. Leave blank to keep it.') : t('请输入密钥', 'Enter API key')
      renderAnchorCache(config.anchorCache)
      get('config-status').textContent = t('密钥只保存在本机后台。', 'Keys are stored on the local backend only.')
    } catch (error) { get('config-status').textContent = error.message }
  }

  get('close-config').onclick = () => get('config-dialog').close()
  get('config-dialog').addEventListener('close', () => {
    get('ai-key').value = ''
    get('video-key').value = ''
  })

  get('config-form').onsubmit = async event => {
    event.preventDefault()
    const fields = Object.fromEntries(Object.entries(configFields).map(([field, key]) => [key, get(field).value.trim()]))
    try {
      await request('/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...fields, ...researchFeedFields(), speechSpeed: get('default-speed').valueAsNumber,
          aiKey: get('ai-key').value.trim(), videoKey: get('video-key').value.trim(),
        }),
      })
      get('config-dialog').close()
      await onSaved()
    } catch (error) { get('config-status').textContent = error.message }
  }
}
