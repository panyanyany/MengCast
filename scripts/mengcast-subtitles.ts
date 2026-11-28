function stamp(seconds: number) {
  return new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace('.', ',')
}

/** 估算中英混排的视觉宽度（ASCII 计 0.55，中文计 1），避免因英文缩写过早断句。 */
function subtitleVisualLength(text: string) {
  let width = 0
  for (const ch of text) width += /[\x20-\x7e]/u.test(ch) ? 0.55 : 1
  return width
}

/** 仅在超长无逗号从句中寻找自然语意边界切分（虚词前或助词后），避免劈开双字词。 */
function splitLongClause(clause: string): string[] {
  if (subtitleVisualLength(clause) <= 23) return [clause]
  const total = subtitleVisualLength(clause)
  const target = total / 2
  const candidates: number[] = []
  const boundary = /(?<=的|了|中|后|前|时|上|下|着|过)|(?=将|可|并|在|为|对|向|以|与|和|或|让|使|把|被|通过|同时|从而|有望)/gu
  for (const match of clause.matchAll(boundary)) {
    const idx = match.index
    if (idx <= 0 || idx >= clause.length) continue
    const left = clause.slice(0, idx).trim()
    const right = clause.slice(idx).trim()
    if (subtitleVisualLength(left) >= 6 && subtitleVisualLength(right) >= 6) candidates.push(idx)
  }
  if (candidates.length) {
    let best = candidates[0]
    let bestDistance = Math.abs(subtitleVisualLength(clause.slice(0, best)) - target)
    for (const idx of candidates.slice(1)) {
      const distance = Math.abs(subtitleVisualLength(clause.slice(0, idx)) - target)
      if (distance < bestDistance) { best = idx; bestDistance = distance }
    }
    return [clause.slice(0, best).trim(), clause.slice(best).trim()].filter(Boolean)
  }
  // 实在找不到自然边界且长度仍在单行可容纳范围内（<=28 视觉字宽），宁可整行展示也不硬拆词。
  if (total <= 28) return [clause]
  const chars = [...clause]
  const half = Math.ceil(chars.length / 2)
  return [chars.slice(0, half).join(''), chars.slice(half).join('')]
}

/** 将单段播报稿按中文标点拆成广播短句，避免底部常驻长段落或拆词换行。 */
export function splitSubtitleText(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return []
  const splitBy = (segment: string, pattern: RegExp) =>
    segment.split(pattern).map(part => part.trim()).filter(Boolean)
  const sentences = splitBy(cleaned, /(?<=[。！？；!?])/u)
  const raw: string[] = []
  for (const sentence of sentences) {
    if (subtitleVisualLength(sentence) <= 23) {
      raw.push(sentence)
      continue
    }
    const clauses = splitBy(sentence, /(?<=[，、：,:])/u)
    for (const clause of clauses) {
      raw.push(...splitLongClause(clause))
    }
  }
  const merged: string[] = []
  for (const part of raw) {
    const previous = merged.at(-1)
    const combinedWidth = previous ? subtitleVisualLength(previous) + subtitleVisualLength(part) : Infinity
    if (previous && (subtitleVisualLength(part) <= 5 || combinedWidth <= 19)) {
      merged[merged.length - 1] = previous + part
    } else {
      merged.push(part)
    }
  }
  return merged.map(part => part.replace(/[，、。；：,:]+$/u, '').trim()).filter(Boolean)
}

/** 按各段时长和短句字数比例生成连续 SRT 字幕，确保每条字幕单行易读且与画面同步。 */
export function buildSubtitleCues(shots: readonly { text: string; duration: number }[]): string {
  const cues: string[] = []
  let offset = 0
  let sequence = 1
  for (const shot of shots) {
    const parts = splitSubtitleText(shot.text)
    const lines = parts.length ? parts : [shot.text.trim()]
    const weights = lines.map(line => Math.max(1, [...line].length) + 2)
    const total = weights.reduce((sum, value) => sum + value, 0)
    let cursor = offset
    for (const [index, line] of lines.entries()) {
      const end = index === lines.length - 1 ? offset + shot.duration : cursor + shot.duration * (weights[index] / total)
      cues.push(`${sequence}\n${stamp(cursor)} --> ${stamp(end)}\n${line}\n`)
      cursor = end
      sequence++
    }
    offset += shot.duration
  }
  return cues.join('\n')
}
