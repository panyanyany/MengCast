import { t } from './language.js'
import { get } from './api.js'

function diagnosticPhaseLabel(phase) {
  return {
    analysis: t('主题分析', 'Topic analysis'),
    'topic-analysis': t('主题分析', 'Topic analysis'),
    search: t('搜索来源', 'Source search'),
    source: t('原文核对', 'Source verification'),
    'story-selection': t('选择报道', 'Story selection'),
    'source-inspection': t('检查原文与素材', 'Source and material inspection'),
    'visual-needs': t('画面需求判断', 'Visual planning'),
    'candidate-assessment': t('候选画面核对', 'Candidate assessment'),
    'visual-gap-actions': t('补材规划', 'Material gathering plan'),
    'linked-excerpt': t('核对关联原文摘录', 'Linked-source excerpt review'),
    'media-request': t('补查素材', 'Material search'),
    'material-preparation': t('准备素材', 'Material preparation'),
    planning: t('节目编排', 'Programme planning'),
    'final-rundown': t('串联单校验', 'Running order validation'),
    'visual-review': t('画面覆盖审核', 'Visual coverage review'),
    'rundown-repair': t('修订串联单', 'Running order revision'),
    'independent-review': t('独立审稿', 'Independent review'),
    collect: t('采集', 'Collection'),
    save: t('保存草稿', 'Draft save'),
    voice: t('配音', 'Voice track'),
    shot: t('镜头制作', 'Shot production'),
    compose: t('整期合成', 'Episode assembly'),
    preview: t('素材预览', 'Material preview'),
    animation: t('示意动画渲染', 'Animation rendering'),
  }[phase]
}

/** 将后台脱敏错误码转为明确、可行动的中文/英文说明，避免未知错误码被静默吞掉。 */
function diagnosticReason(code) {
  if (!code || code === 'run-started' || code === 'completed' || code === 'run-complete') return undefined
  const reasons = {
    'run-partial': t('已生成草稿，但部分来源、待核问题或素材尚未全部完成。', 'Draft saved, though some sources, open questions, or visuals did not complete.'),
    'run-interrupted': t('工作台重启导致上次任务中断，可在本页继续或重试。', 'Workbench restart interrupted the previous run. Continue or retry from this page.'),
    'no-results': t('本次没有找到符合条件的可播新闻。', 'No publishable news stories matched these criteria.'),
    'media-not-ready': t('有非主播素材尚未完成预览准备，请先等待或重试失败素材。', 'Some non-anchor visuals are not ready yet. Wait for previews or retry failed items.'),
    'pending-host-shot': t('仍有待恢复的主播镜头，请先完成或恢复后再重新采集。', 'An anchor shot is still pending. Resume or finish it before collecting again.'),
    'voice-format-invalid': t('配音服务未返回有效的 WAV 音轨。', 'The voice service did not return a valid WAV track.'),
    'voice-duration-invalid': t('单段配音时长超出当前合成上限（30 秒）。', 'The voice track duration exceeds the 30-second mux limit.'),
    'shot-duration-invalid': t('无法确认已生成镜头的有效时长。', 'Could not verify the rendered clip duration.'),
    'feed-too-large': t('资讯源响应体积超出采集上限。', 'The feed response exceeded the collection size limit.'),
    'save-research-failed': t('未能保存本次调研成果，请检查工作台目录权限。', 'Could not save topic research to the workbench directory.'),
    'save-rundown-failed': t('未能保存本次串联单，请检查工作台目录权限。', 'Could not save the running order to the workbench directory.'),
    'request-rejected': t('当前草稿状态暂不允许执行该操作。', 'This action was rejected for the current draft state.'),
    'run-start-failed': t('任务启动阶段发生异常，请查看后台日志。', 'Failed while starting the run. Check the workbench log.'),
    'planning-linked-excerpt-invalid': t('关联原文摘录未通过核对。', 'The linked-source excerpt could not be verified.'),
    'planning-model-timeout': t('文本模型请求超时（超过单次等待时限）。', 'The text model request timed out.'),
    'planning-model-rate-limited': t('文本模型触发限流，请稍后再试。', 'The text model was rate-limited. Try again shortly.'),
    'planning-model-temporary': t('文本模型服务暂时异常（上游 5xx）。', 'The text model returned a temporary server error.'),
    'planning-model-network': t('无法连接到文本模型服务（网络中断）。', 'Could not reach the text model service.'),
    'planning-model-credentials': t('文本模型密钥或权限配置无效。', 'The text model credentials are invalid.'),
    'planning-model-invalid-input': t('文本模型拒绝了本次请求参数。', 'The text model rejected the request parameters.'),
    'planning-model-invalid-response': t('文本模型返回内容无法解析为有效 JSON。', 'The text model returned an unreadable response.'),
    'planning-model-unavailable': t('文本模型服务当前不可用。', 'The text model service is currently unavailable.'),
    'planning-source-not-permitted': t('终稿引用了本轮未选入的来源。', 'The final running order referenced a source outside this run’s selection.'),
    'planning-title-invalid': t('终稿标题不符合编排要求。', 'The final title did not meet the running order requirements.'),
    'planning-shot-invalid': t('终稿段落不符合编排要求。', 'A final segment did not meet the running order requirements.'),
    'planning-field-invalid': t('终稿字段未通过校验。', 'A final running order field did not pass validation.'),
    'planning-media-reference-invalid': t('终稿引用的素材无法对应到本轮已准备的文件。', 'A final material reference did not match a prepared file.'),
    'planning-source-reference-invalid': t('终稿引用的报道编号无法核对。', 'A final source reference could not be verified.'),
    'planning-sourced-duplicate-event': t('串联单把同一事件编成了两条。', 'The running order listed the same event twice.'),
    'planning-model-response': t('模型结果无法解码或校验。', 'The model response could not be decoded or validated.'),
    'evidence-reference-invalid': t('报道依据与已核验原文无法对应。', 'The cited evidence did not match a verified original.'),
    'evidence-reference-missing': t('终稿缺少可核对的报道依据。', 'The final running order lacked verifiable evidence.'),
    'reviewer-rejected': t('独立审稿未通过。', 'The independent review did not pass.'),
    'reviewer-duplicate-sourced-event': t('独立审稿发现同一事件重复入选。', 'The independent review found the same event listed twice.'),
    'reviewer-response-invalid': t('无法读取独立审稿的结果。', 'The independent review response could not be read.'),
    'planner-unverified': t('原文证据不足，无法完成编排。', 'Available evidence was insufficient for the running order.'),
    'visual-coverage-unmet': t('关键画面仍缺少可用素材或说明。', 'A key visual still needs suitable material or an explanation.'),
    'rundown-repair-invalid': t('无法核对修订后的串联单。', 'The revised running order could not be validated.'),
    'video-task-timeout': t('视频服务排队超时，可重试继续恢复等待（不会重复建单）。', 'Video generation timed out while queued. Retry to resume without recharging.'),
    'video-task-unknown': t('建单结果未知，请先在服务商后台核对。', 'Submission status is unknown. Check the provider console before retrying.'),
    'host-shot-failed': t('主播镜头生成失败，可单独重做该段。', 'Host shot generation failed. Retry this segment.'),
    'animation-revisions-exhausted': t('示意动画代码经修订后仍无法渲染。', 'Animation code failed to render after revision.'),
    'shot-mux-failed': t('画面与旁白合成失败。', 'Failed to mux visuals and voice track.'),
    'remote-http-error': t('上游服务返回 HTTP 错误。', 'An upstream service returned an HTTP error.'),
    'remote-unreachable': t('上游服务连接失败或超时。', 'Could not reach an upstream service.'),
  }
  return reasons[code] ?? t('错误代码：' + code, 'Error code: ' + code)
}

export function topicError(activity) {
  const reason = diagnosticReason(activity?.diagnostic?.code)
  const stage = diagnosticPhaseLabel(activity?.diagnostic?.phase)
  if (activity?.code === 'planning-failed' && reason) {
    return stage ? t(`${stage}失败：${reason}`, `${stage} failed: ${reason}`) : reason
  }
  const errors = {
    'no-results': t('本次没有找到符合条件的报道。', 'No reports match these criteria.'),
    unverified: t('暂未找到可靠原文证实该主题的关键内容。', 'Reliable original sources did not verify the key claims.'),
    'search-failed': t('搜索服务暂时不可用，请重试。', 'The search service is unavailable. Try again.'),
    'planning-failed': t('暂时无法生成串联单，请重试。', 'The running order could not be prepared. Try again.'),
    'invalid-input': t('请检查主题和日期范围。', 'Check the topic and date range.'),
  }
  return errors[activity?.code]
}

export function statusLabel(status) {
  return {
    collecting: t('正在采集', 'Collecting'),
    ready: t('草稿就绪', 'Draft ready'),
    failed: t('任务失败', 'Failed'),
    interrupted: t('任务中断', 'Interrupted'),
    generating: t('正在制作', 'Producing'),
    complete: t('成片就绪', 'Video ready'),
  }[status] ?? t('节目草稿', 'Episode draft')
}

/** 草稿显示异常阶段、具体原因和保留结果，以运行编号关联后台记录。 */
export function renderDraftDiagnostic(activity, interrupted, { draftPage, running }) {
  const panel = get('draft-diagnostic-panel')
  const target = get('draft-diagnostic')
  const diagnostic = activity?.diagnostic
  const partial = diagnostic?.outcome === 'partial'
  const active = Boolean(running && diagnostic?.runId)
  if (!draftPage || ((!activity?.error && !interrupted && !partial && !active) || !diagnostic?.runId)) {
    panel.hidden = true
    panel.open = false
    return
  }
  const checked = diagnostic.checked
  const retained = diagnostic.retained
  const number = value => Number.isSafeInteger(value) && value > 0
  const stage = diagnosticPhaseLabel(diagnostic.phase)
  const reason = diagnosticReason(diagnostic.code)
  const failed = !active && !partial
  if (panel.dataset.run !== diagnostic.runId || panel.dataset.state !== (active ? 'active' : partial ? 'partial' : 'failure')) {
    // 失败或中断时默认展开诊断细节，直接说明卡在哪个阶段与具体原因。
    panel.open = failed
  }
  panel.dataset.run = diagnostic.runId
  panel.dataset.state = active ? 'active' : partial ? 'partial' : 'failure'
  get('draft-diagnostic-label').textContent = active ? t('查看运行详情', 'Run details')
    : partial ? t('部分步骤未完成', 'Some steps did not complete')
      : interrupted ? t('上次任务已中断', 'Previous run interrupted') : t('任务未完成', 'Run could not finish')
  get('draft-diagnostic-more').textContent = active ? '' : t('查看详情', 'View details')
  target.textContent = [
    stage && !partial && t('阶段：' + stage, 'Step: ' + stage),
    reason && t('原因：' + reason, 'Reason: ' + reason),
    diagnostic.field && t('字段：' + diagnostic.field, 'Field: ' + diagnostic.field),
    number(checked) && t('已核验原文 ' + checked + ' 篇', checked + ' original sources verified'),
    number(retained) && t('已保留镜头 ' + retained + ' 段', retained + ' shots retained'),
    t('运行编号 ', 'Run ID ') + diagnostic.runId,
  ].filter(Boolean).join(' · ')
  panel.hidden = false
}

/** 进度只从服务端报告的阶段推导，阶段未知时保留等待状态。 */
export function renderDraftProgress(activity, collecting) {
  const container = get('draft-activity')
  const list = get('draft-progress')
  container.hidden = !collecting
  if (!collecting) return
  const phase = activity?.diagnostic?.phase ?? activity?.phase
  const phases = [
    ['analysis', 'topic-analysis', 'search'],
    ['source'],
    ['story-selection', 'source-inspection', 'visual-needs', 'candidate-assessment', 'visual-gap-actions', 'linked-excerpt', 'media-request',
      'material-preparation', 'planning', 'final-rundown', 'visual-review', 'rundown-repair', 'independent-review', 'save'],
  ]
  const current = phases.findIndex(group => group.includes(phase))
  if (list.dataset.current === String(current)) return
  list.dataset.current = current
  const steps = [t('发现新闻', 'Find news'), t('核对原文', 'Verify sources'), t('编排节目', 'Prepare running order')]
  list.replaceChildren(...steps.map((label, index) => {
    const item = document.createElement('li')
    const mark = document.createElement('span')
    mark.className = 'draft-progress-mark'
    mark.setAttribute('aria-hidden', 'true')
    const name = document.createElement('span')
    name.textContent = label
    item.append(mark, name)
    if (current === index) {
      item.setAttribute('aria-current', 'step')
      const state = document.createElement('span')
      state.textContent = t('进行中', 'In progress')
      item.append(state)
    } else if (index < current) {
      item.dataset.state = 'complete'
      mark.textContent = '✓'
      const state = document.createElement('span')
      state.className = 'visually-hidden'
      state.textContent = t('已进入下一阶段', 'Moved to the next step')
      item.append(state)
    }
    return item
  }))
}
