import { parseEnv } from 'node:util'

/** 仅定位声明和行号；值的引号、换行、注释语义全部交给 Node 解析。 */
function declarations(text: string) {
  const pattern = /^([\t ]*(?:export[\t ]+)?([A-Za-z_][A-Za-z0-9_]*)[\t ]*=[\t ]*)('[^']*'|"[^"]*"|`[^`]*`|[^\r\n#]*)([^\r\n]*)/gm
  return [...text.replace(/^\uFEFF/, ' ').matchAll(pattern)]
}

/** 保留重复声明供同步工具拒绝；诊断不携带文件内容或密钥值。 */
export function parseEnvironmentFile(text: string) {
  const matches = declarations(text)
  const entries = matches.map(match => [match[2], parseEnv(match[0])[match[2]]] as [string, string])
  let remainder = text.replace(/^\uFEFF/, ' ')
  for (const match of [...matches].reverse()) {
    remainder = remainder.slice(0, match.index) + match[0].replace(/[^\r\n]/g, ' ') + remainder.slice(match.index + match[0].length)
  }
  const errors = remainder.split(/\r?\n/).flatMap((line, index) => line.trim() && !line.trimStart().startsWith('#') ? [`第 ${index + 1} 行不是 KEY=VALUE`] : [])
  return { entries, errors }
}

/** 更新单个声明，保留其他内容；不能用追加同名键掩盖已有配置。value 为已序列化的 dotenv 值。 */
export function setEnvironmentValue(text: string, name: string, value: string) {
  // 错误示范：只匹配 ^KEY= 会漏掉 export KEY =，随后追加出重复声明。
  const matches = declarations(text).filter(match => match[2] === name)
  if (matches.length > 1) throw new Error(`${name} 重复出现，请先合并声明`)
  const match = matches[0]
  if (!match) return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${name}=${value}\n`
  const prefix = text.slice(match.index, match.index + match[1].length)
  const trailingSpace = /[\t ]*$/.exec(match[3])![0]
  return text.slice(0, match.index) + prefix + value + trailingSpace + match[4] + text.slice(match.index + match[0].length)
}
