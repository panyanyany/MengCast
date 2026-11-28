import type { EditorialPlan, EditorialShot } from './editorial-plan.ts'
import type { EditorialSourcingTrace } from './editorial-visual-sourcing.ts'

export type VisualCoverageIssue = { shotIndex: number; reason: string; needId?: string; field?: string }
type Need = EditorialSourcingTrace['needs'][number]

/** 校验关键画面由实际采用的素材或明确的口播理由交代，并把关新闻联播的主播出镜节奏与可读性。 */
export function visualCoverageIssues(plan: EditorialPlan, traces: readonly EditorialSourcingTrace[]): VisualCoverageIssue[] {
  const tasks = new Map(traces.flatMap(trace => trace.needs.flatMap(need => need.id ? [[need.id, { trace, need }] as const] : [])))
  const covered = new Set<string>()
  const issues: VisualCoverageIssue[] = []
  const issue = (shotIndex: number, reason: string, needId?: string, field?: string) => issues.push({ shotIndex, reason, needId, field })
  for (const [shotIndex, shot] of plan.shots.entries()) {
    const visuals = shot.visuals ?? [shot]
    const assigned = new Set<string>()
    for (const needId of shot.visualTaskIds ?? []) {
      const task = tasks.get(needId)
      if (!task || !canCoverTask(shot, task.trace)) {
        issue(shotIndex, '画面任务与本段引用的来源不符。', needId, `shots[${shotIndex}].visualTaskIds`)
        continue
      }
      if (taskCoverage(shot, task.need) !== 'unused') {
        covered.add(needId)
        assigned.add(needId)
      } else {
        issue(shotIndex, '本段未采用可直接完成任务的画面，也没有符合条件的口播替代。', needId, `shots[${shotIndex}].visualTaskIds`)
      }
    }
    if (visuals.some(visual => visual.kind === 'animation' && (!visual.animationTaskId || !assigned.has(visual.animationTaskId)))) {
      issue(shotIndex, '示意动画必须关联已核实任务并使用该任务的制作说明。', undefined, `shots[${shotIndex}].animationTaskId`)
    }
    if (shot.visualFallbackReason && (shot.kind !== 'anchor' || !assigned.size)) {
      issue(shotIndex, '口播替代需要对应尚无可用画面的已登记任务。', undefined, `shots[${shotIndex}].visualFallbackReason`)
    }
  }
  const selectedSources = new Set(plan.stories.map(story => story.source))
  for (const [needId, { trace, need }] of tasks) {
    if (!need.critical || !selectedSources.has(trace.source) || covered.has(needId) || issues.some(item => item.needId === needId)) continue
    const applicable = plan.shots.map((shot, index) => ({ shot, index })).filter(({ shot }) => canCoverTask(shot, trace))
    const best = applicable.find(({ shot }) => (shot.visuals ?? [shot]).some(visual => visual.media && need.candidateIds.includes(visual.media.id))) ??
      applicable.find(({ shot }) => shot.kind === 'anchor' && !shot.visualTaskIds?.length) ?? applicable[0]
    const shotIndex = best?.index ?? 0
    issue(shotIndex, '串联单漏掉了这个关键画面任务。', needId, `shots[${shotIndex}].visualTaskIds`)
  }
  for (const pacing of broadcastPacingIssues(plan, tasks)) {
    if (!issues.some(existing => existing.shotIndex === pacing.shotIndex && existing.reason === pacing.reason)) {
      issues.push(pacing)
    }
  }
  return issues
}

/** 校验电视新闻联播的基本编排节奏与屏幕可读性：双主播出镜交接、避免连续静图堆叠。 */
function broadcastPacingIssues(
  plan: EditorialPlan,
  tasks: ReadonlyMap<string, { trace: EditorialSourcingTrace; need: Need }>,
): VisualCoverageIssue[] {
  const issues: VisualCoverageIssue[] = []
  const byStory = new Map<string, { shot: EditorialShot; index: number }[]>()
  for (const [index, shot] of plan.shots.entries()) {
    const group = byStory.get(shot.story.source) ?? []
    group.push({ shot, index })
    byStory.set(shot.story.source, group)
  }

  // 单条新闻包含多段时，至少安排一段主播演播室出镜（优先在开场导语/切题位置）。
  const existingAnchorSpeakers = new Set(plan.shots.filter(shot => shot.kind === 'anchor').map(shot => shot.speaker))
  const missingAnchorGroups = new Set<string>()
  for (const [source, group] of byStory) {
    if (group.length < 2 || group.some(({ shot }) => shot.kind === 'anchor')) continue
    missingAnchorGroups.add(source)
    const first = group[0]
    const displaced = (first.shot.visualTaskIds ?? []).filter(id => tasks.get(id)?.need.critical)
    const alternateSpeaker = byStory.size >= 2 && existingAnchorSpeakers.size === 1
      ? ([...existingAnchorSpeakers][0] === 'cat' ? 'dog' : 'cat')
      : undefined
    issues.push({
      shotIndex: first.index,
      field: `shots[${first.index}].kind`,
      reason: alternateSpeaker
        ? `本条新闻包含多段但全程缺少主播演播室出镜，请将本段改为由 ${alternateSpeaker} 主播口播开场或切题交接，完成双主播交替。`
        : '本条新闻包含多段但全程缺少主播演播室出镜，请将本段改为由主播口播开场或切题交接。',
    })
    // 首段若原绑定了关键画面任务，顺带把本组下一段加入修订目标以便承接画面任务，避免改主播后丢失覆盖。
    if (displaced.length && group[1]) {
      for (const needId of displaced) {
        issues.push({
          shotIndex: group[1].index,
          needId,
          field: `shots[${group[1].index}].visualTaskIds`,
          reason: '请承接首段改为主播开场后移交的关键画面任务，必要时在 visuals 中顺序安排至多两个画面。',
        })
      }
    }
  }

  // 双新闻多段联播中，猫主播和狗主播应各自至少出镜一次，完成话题交接。
  if (byStory.size >= 2 && plan.shots.length >= 3) {
    const anchorSpeakers = new Set(plan.shots.filter(shot => shot.kind === 'anchor').map(shot => shot.speaker))
    if (anchorSpeakers.size === 1) {
      const [onlySpeaker] = anchorSpeakers
      const secondGroup = [...byStory.values()][1]
      const secondAnchor = secondGroup?.find(({ shot }) => shot.kind === 'anchor')
      if (secondAnchor && secondAnchor.shot.speaker === onlySpeaker) {
        const expected = onlySpeaker === 'cat' ? 'dog' : 'cat'
        issues.push({
          shotIndex: secondAnchor.index,
          field: `shots[${secondAnchor.index}].speaker`,
          reason: `两则新闻的联播应由双主播交替出镜，请将本段切换为 ${expected} 主播演播室出镜交接。`,
        })
      }
    }
  }

  // 避免连续 3 段及以上全是静态图片，保持演播室与多形态画面的视觉节奏。
  const isStillImageShot = (shot: EditorialShot) =>
    shot.kind !== 'anchor' && (shot.visuals ?? [shot]).every(visual => visual.kind === 'image')
  let stillRun: number[] = []
  const flushStillRun = () => {
    if (stillRun.length >= 3) {
      const nonCriticalIndex = stillRun.find(index => {
        const shot = plan.shots[index]
        return !(shot.visualTaskIds ?? []).some(id => tasks.get(id)?.need.critical)
      })
      const targetIndex = nonCriticalIndex ?? stillRun[stillRun.length - 1]
      const source = plan.shots[targetIndex]?.story.source
      const hasAnimationOption = Boolean(source && [...tasks.values()].some(({ trace, need }) =>
        trace.source === source && Boolean(need.animationBrief)))
      // 仅当存在非关键静图段或该新闻具备已批准的 2D 动画方案时才强制修订，避免所有段锁定静图候选时陷入无解死锁。
      if ((!source || !missingAnchorGroups.has(source)) && (nonCriticalIndex !== undefined || hasAnimationOption)) {
        issues.push({
          shotIndex: targetIndex,
          field: `shots[${targetIndex}].visuals`,
          reason: '连续三段及以上均为静态图片，节目节奏过于单调，请穿插已核实的 2D 示意动画或视频片段，打破连续静态画面。',
        })
      }
    }
    stillRun = []
  }
  for (const [index, shot] of plan.shots.entries()) {
    if (isStillImageShot(shot)) stillRun.push(index)
    else flushStillRun()
  }
  flushStillRun()

  // 单段 8~10 秒内连续堆叠 3 张纯静态图片会导致观众无法读完，限制为最多 2 张。
  for (const [index, shot] of plan.shots.entries()) {
    if (shot.visuals && shot.visuals.length > 2 && shot.visuals.every(visual => visual.kind === 'image')) {
      issues.push({
        shotIndex: index,
        field: `shots[${index}].visuals`,
        reason: '单段内连续放置三张静态图片停留时间过短无法读完，请精简为 1 至 2 个核心画面。',
      })
    }
  }

  return issues
}

/** 将实际播出安排写回任务，以便核对混合段落中使用的画面和口播理由。 */
export function attachVisualCoverage(trace: EditorialSourcingTrace, shots: readonly EditorialShot[]): EditorialSourcingTrace {
  return { ...trace, needs: trace.needs.map(need => {
    const matching = shots.filter(shot => canCoverTask(shot, trace) && need.id && shot.visualTaskIds?.includes(need.id))
    for (const shot of matching) {
      const coverage = taskCoverage(shot, need)
      if (coverage !== 'unused') return { ...need, coverage,
        ...(coverage === 'anchor' && { coverageReason: shot.visualFallbackReason }) }
    }
    return { ...need, coverage: 'unused' }
  }) }
}

/** 一个任务可以被多个镜头解释。背景素材只作上下文。 */
function taskCoverage(shot: EditorialShot, need: Need): NonNullable<Need['coverage']> {
  const visuals = shot.visuals ?? [shot]
  if (visuals.some(visual => visual.media && need.candidateIds.includes(visual.media.id))) return 'direct'
  if (visuals.some(visual => visual.kind === 'animation' && visual.animationTaskId === need.id &&
      visual.animationBrief === need.animationBrief)) return 'illustration'
  if (shot.kind === 'anchor' && shot.visualFallbackReason && !need.candidateIds.length && !need.animationBrief) return 'anchor'
  return 'unused'
}

/** 主新闻或正式引用负责其证据的画面任务。 */
function canCoverTask(shot: EditorialShot, trace: EditorialSourcingTrace) {
  return shot.story.source === trace.source || shot.sourceIds.includes(trace.sourceId)
}
