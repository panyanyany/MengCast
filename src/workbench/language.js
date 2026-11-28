// 界面语言可独立切换，资料、口播、新闻标题和媒体内容保持原文。
const params = new URLSearchParams(location.search)
export const english = (params.get('lang') || localStorage.getItem('mengcast-language') || (navigator.language.startsWith('zh') ? 'zh' : 'en')) === 'en'
export const t = (zh, en) => english ? en : zh

const labels = {
  '萌宠联播 · 制作工作台': 'MengCast · Studio',
  '萌宠联播': 'MengCast',
  '制作工作台': 'Studio',
  '设置': 'Settings',
  '制作节目': 'Produce an episode',
  '示例节目': 'Sample episode',
  '制作一期萌宠联播': 'Produce a MengCast episode',
  '正在连接工作台…': 'Connecting to the studio…',
  '开始采集': 'Collect sources',
  '主题（选填）': 'Topic (optional)',
  '例如：最近一周的太空新闻': 'For example, space news from the past week',
  '调整采集条件': 'Adjust collection criteria',
  '采集模式': 'Collection mode',
  '自动判断': 'Automatic',
  '近期动态': 'Recent developments',
  '专题回顾': 'Retrospective',
  '开始日期': 'Start date',
  '结束日期': 'End date',
  '生成视频': 'Generate video',
  '下载 MP4': 'Download MP4',
  '查看新闻原文 ↗': 'Read original story ↗',
  '节目预览': 'Programme preview',
  '生成前核对节目顺序、画面和声音。': 'Review the order, picture and sound before generating.',
  '从头预览': 'Preview from start',
  '节目串联单': 'Running order',
  '声画对照稿': 'Picture and sound script',
  '时码': 'Timecode',
  '画面与排版': 'Picture and layout',
  '声音与字幕': 'Sound and captions',
  '来源': 'Source',
  '节目详情': 'Episode details',
  '服务设置': 'Service settings',
  '默认播报语速（倍）': 'Default speech speed (×)',
  '使用默认语速': 'Use default speed',
  '关闭': 'Close',
  '文本与配音 API 密钥': 'Text and voice API key',
  '视频生成 API 密钥': 'Video generation API key',
  '接口与资讯源': 'API and news sources',
  '文本与配音 API 地址': 'Text and voice API URL',
  '文本模型': 'Text model',
  '配音模型': 'Voice model',
  'RSS 资讯源': 'RSS feed',
  '保存设置': 'Save settings',
  '手动制作': 'Manual production',
  '合成手动节目': 'Assemble manual episode',
  '节目预览与设置': 'Preview and settings',
  '镜头预览': 'Shot preview',
  '选中片段后可查看预览': 'Select a clip to preview it',
  '镜头设置': 'Shot settings',
  '镜头名称': 'Shot name',
  '主播参考图': 'Anchor reference image',
  '银虎斑猫 · 蓝色演播室': 'Silver tabby · Blue studio',
  '柴犬 · 蓝色演播室': 'Shiba Inu · Blue studio',
  '自定义参考图': 'Custom reference',
  '选择参考图': 'Choose reference image',
  '原始配音': 'Original voice track',
  '生成前语速': 'Speech speed before generation',
  '表演提示词': 'Performance prompt',
  '试听语速': 'Preview speech speed',
  '生成镜头': 'Generate shot',
  '恢复下载': 'Resume download',
  '替换视频片段': 'Replace video clip',
  '节目编排': 'Programme order',
  '按照播出顺序排列主播镜头、图卡和片尾': 'Arrange anchor shots, graphics and credits in broadcast order',
  '＋ 主播镜头': '+ Anchor shot',
  '＋ 导入片段': '+ Import clip',
  '新闻来源与字幕': 'News sources and captions',
  '原文链接（导出到片尾）': 'Original source URL (included in credits)',
  '成片字幕（SRT）': 'Episode captions (SRT)',
  '事实与播报稿': 'Facts and broadcast script',
  '记录核查后的事实、归因和主播台词': 'Record verified facts, attribution and anchor lines',
  '整期成片': 'Finished episode',
  '导出结果': 'Exported episode',
  '蓝色演播室里的猫主播': 'Cat anchor in the blue studio',
  '主播参考画面': 'Anchor reference frame',
}

/** 切换静态界面文案及无障碍名称，用户输入和示例报道保持原语言。 */
export function localizeInterface() {
  document.documentElement.lang = english ? 'en' : 'zh-CN'
  const selector = document.getElementById('locale')
  selector.value = english ? 'en' : 'zh'
  selector.addEventListener('change', () => {
    localStorage.setItem('mengcast-language', selector.value)
    const url = new URL(location.href)
    url.searchParams.set('lang', selector.value)
    location.href = url.href
  })
  if (!english) return
  const iter = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT)
  for (let node = iter.nextNode(); node; node = iter.nextNode()) {
    const label = node.textContent.trim()
    if (labels[label]) node.textContent = node.textContent.replace(label, labels[label])
  }
  for (const el of document.querySelectorAll('[aria-label], [alt], [placeholder]')) {
    for (const name of ['aria-label', 'alt', 'placeholder']) {
      const value = el.getAttribute(name)
      if (labels[value]) el.setAttribute(name, labels[value])
    }
  }
}
