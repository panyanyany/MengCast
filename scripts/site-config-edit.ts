import ts from 'typescript'
import { createHash } from 'node:crypto'

// 只编辑明确定位的字面量区间；错误示范：全局替换会误改注释、正文和其他风格。
export function editor(text: string, file: string, json = false) {
  const prefix = json ? '(' : ''
  const source = ts.createSourceFile(file, `${prefix}${text}${json ? ')' : ''}`, ts.ScriptTarget.Latest, true)
  if ((source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) throw new Error(`${file}: 配置语法错误`)
  const edits: { start: number; end: number; value: string }[] = []
  function property(object: ts.Node | undefined, key: string) {
    if (!object || !ts.isObjectLiteralExpression(object)) throw new Error(`${file}: ${key} 的父级必须是对象`)
    const matches = object.properties.filter((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && (p.name as ts.Identifier).text === key)
    if (matches.length !== 1) throw new Error(`${file}: ${key} 应出现1次，实际${matches.length}次`)
    return matches[0].initializer
  }
  function string(node: ts.Node | undefined) {
    if (!node || !ts.isStringLiteral(node)) throw new Error(`${file}: 目标必须是字符串字面量`)
    return node.text
  }
  function set(node: ts.Node, value: string) {
    string(node)
    edits.push({ start: node.getStart(source) - prefix.length, end: node.end - prefix.length, value: node.getText(source).startsWith("'") ? `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : JSON.stringify(value) })
  }
  function binding(array: ts.Node, key: string, value: string) {
    if (!array || !ts.isArrayLiteralExpression(array)) throw new Error(`${file}: ${key} 绑定列表必须是数组`)
    const matches = array.elements.filter(item => string(property(item, key)) === value)
    if (matches.length !== 1) throw new Error(`${file}: ${value} 绑定应出现1次，实际${matches.length}次`)
    return matches[0]
  }
  function variable(name: string) {
    const found: ts.Expression[] = []
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) found.push(node.initializer!)
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (found.length !== 1) throw new Error(`${file}: ${name} 应定义1次`)
    let node = found[0]
    while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression
    return node
  }
  return { property, string, set, binding, variable,
    root: json ? ((source.statements[0] as ts.ExpressionStatement).expression as ts.ParenthesizedExpression).expression : undefined,
    apply: () => edits.sort((a, b) => b.start - a.start).reduce((result, e) => result.slice(0, e.start) + e.value + result.slice(e.end), text),
  }
}

// 默认风格只修改自身标识与源视频；其他风格、说明和示例保持原样。
export function renameDefaultStyle(text: string, oldId: string, newId: string) {
  const e = editor(text, 'src/config/site.ts')
  const styles = e.property(e.variable('site'), 'styles')
  if (!ts.isArrayLiteralExpression(styles) || !styles.elements.length) throw new Error('site.styles 必须包含默认风格')
  const first = styles.elements[0]
  const id = e.property(first, 'id')
  if (e.string(id) !== oldId) throw new Error('默认风格标识与读取结果不一致')
  e.set(id, newId)
  const sources = e.property(first, 'sources')
  if (!ts.isObjectLiteralExpression(sources) || !sources.properties.length) throw new Error('默认风格缺少 sources')
  for (const p of sources.properties) {
    if (!ts.isPropertyAssignment(p)) throw new Error('默认风格 sources 必须是静态字段')
    const value = e.string(p.initializer)
    if (!value.includes(oldId)) throw new Error('默认风格源视频缺少原风格标识')
    e.set(p.initializer, value.split(oldId).join(newId))
  }
  return e.apply()
}

// 按绑定身份重置资源；排版或字段顺序变化不应绕过重置。
export function configureResources(text: string, name: string, domain: string) {
  const e = editor(text, 'wrangler.backend.jsonc', true)
  const p = e.property
  const oldName = e.string(p(e.root, 'name'))
  const rename = (node: ts.Node) => {
    const value = e.string(node)
    if (value !== oldName && !value.startsWith(`${oldName}-`)) throw new Error('资源名必须使用模板项目前缀')
    e.set(node, name + value.slice(oldName.length))
  }
  e.set(p(e.root, 'name'), name)
  const db = e.binding(p(e.root, 'd1_databases'), 'binding', 'DB')
  rename(p(db, 'database_name')); e.set(p(db, 'database_id'), '00000000-0000-0000-0000-000000000000')
  const kv = e.binding(p(e.root, 'kv_namespaces'), 'binding', 'KV')
  e.set(p(kv, 'id'), '00000000000000000000000000000000')
  rename(p(e.binding(p(e.root, 'r2_buckets'), 'binding', 'MEDIA'), 'bucket_name'))
  const queues = p(e.root, 'queues')
  rename(p(e.binding(p(queues, 'producers'), 'binding', 'VIDEO_QUEUE'), 'queue'))
  const consumers = p(queues, 'consumers')
  const main = e.binding(consumers, 'queue', `${oldName}-jobs`)
  rename(p(main, 'queue')); rename(p(main, 'dead_letter_queue'))
  rename(p(e.binding(consumers, 'queue', `${oldName}-jobs-dlq`), 'queue'))
  e.set(p(p(e.root, 'vars'), 'EMAIL_FROM'), `noreply@${domain}`)
  const limiters = p(e.root, 'ratelimits')
  if (!ts.isArrayLiteralExpression(limiters)) throw new Error('ratelimits 必须是数组')
  // 只派生真实限流配置的标识，不能全局修改同名 namespace_id 字段。
  const base = 1000 + (parseInt(createHash('sha256').update(name).digest('hex').slice(0, 8), 16) % 8000) * 10
  limiters.elements.forEach((item, index) => e.set(p(item, 'namespace_id'), String(base + index + 1)))
  return e.apply()
}


/** 静态 Worker 只重置自身名称；不要全局替换导致后端资源和正文一起改动。 */
export function configureStaticSiteName(text: string, name: string) {
  const e = editor(text, 'wrangler.jsonc', true)
  e.set(e.property(e.root, 'name'), `${name}-site`)
  return e.apply()
}
