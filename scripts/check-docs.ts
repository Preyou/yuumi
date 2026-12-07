import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import process from 'node:process'

interface Plan { id: string, title: string, kind: 'planned' | 'idea' }
interface CodeAssociation { covers: string[], section: string, sources: string[] }
interface Metadata {
  schema_version: number
  document_type: string
  id: string
  title: string
  kind: 'root' | 'module' | 'leaf'
  status: string
  parent: { id: string, path: string } | null
  realizes: string[]
  plans: Plan[]
  implementation: CodeAssociation[]
}
interface DesignNode { file: string, body: string, meta: Metadata }
export interface DesignCheck { errors: string[], gaps: string[], index: string, nodes: number }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0)
}
function prose(body: string): string {
  const lines: string[] = []
  let fence = ''
  for (const line of body.split('\n')) {
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (fence) {
      if (line.trim().length >= fence.length && [...line.trim()].every(char => char === fence[0])) { fence = '' }
    }
    else if (opening) { fence = opening[1] }
    else { lines.push(line) }
  }
  return lines.join('\n')
}
export function anchors(body: string): Set<string> {
  const result = new Set<string>()
  const counts = new Map<string, number>()
  for (const match of prose(body).matchAll(/^#{1,6}[ \t](.*)$/gm)) {
    const slug = match[1].trim().toLowerCase().replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N}_\s-]/gu, '').replace(/\s/g, '-')
    const count = counts.get(slug) ?? 0
    counts.set(slug, count + 1)
    result.add(count ? `${slug}-${count}` : slug)
  }
  for (const match of prose(body).matchAll(/<(?:a|span)\s+id=["']([^"']+)["']/g)) { result.add(match[1]) }
  return result
}
function markdownFiles(directory: string): string[] {
  if (!existsSync(directory)) { return [] }
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = resolve(directory, entry.name)
    return entry.isDirectory() ? markdownFiles(file) : entry.name.endsWith('.md') ? [file] : []
  })
}
function inside(root: string, file: string): boolean {
  const path = relative(root, file)
  return path !== '..' && !path.startsWith(`..${sep}`) && !path.startsWith(sep)
}
function metadata(value: unknown): value is Metadata {
  if (!record(value)) { return false }
  const allowed = ['schema_version', 'document_type', 'id', 'title', 'kind', 'status', 'parent', 'realizes', 'plans', 'implementation']
  if (Object.keys(value).some(key => !allowed.includes(key))) { return false }
  if (value.schema_version !== 2 || value.document_type !== 'design' || typeof value.id !== 'string' || !/^[A-Z][A-Z0-9-]*$/.test(value.id) || typeof value.title !== 'string' || Array.from(value.title.trim()).length < 2 || Array.from(value.title.trim()).length > 12) { return false }
  if (!['root', 'module', 'leaf'].includes(String(value.kind)) || !['草案', '待确认', '已确认'].includes(String(value.status))) { return false }
  if (value.parent !== null && (!record(value.parent) || typeof value.parent.id !== 'string' || typeof value.parent.path !== 'string')) { return false }
  if (!strings(value.realizes) || !Array.isArray(value.plans) || !Array.isArray(value.implementation)) { return false }
  if (!value.plans.every(plan => record(plan) && typeof plan.id === 'string' && /^[A-Z][A-Z0-9-]*$/.test(plan.id) && typeof plan.title === 'string' && plan.title.trim() && ['planned', 'idea'].includes(String(plan.kind)))) { return false }
  return value.implementation.every(item => record(item) && strings(item.covers) && item.covers.length > 0 && typeof item.section === 'string' && item.section.startsWith('#') && strings(item.sources) && item.sources.length > 0)
}

export function checkDesignRepository(repository: string): DesignCheck {
  const root = resolve(repository)
  const directory = resolve(root, 'docs/design')
  const errors: string[] = []
  const gaps: string[] = []
  const nodes: DesignNode[] = []
  const ignored = new Set(['STANDARD.md', 'TEMPLATE.md', 'INDEX.md', 'REVIEW.md'])
  for (const file of markdownFiles(directory).filter(file => !ignored.has(file.split(sep).at(-1)!))) {
    const source = readFileSync(file, 'utf8')
    const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/)
    if (!match) {
      errors.push(`${relative(root, file)}: 缺少节点元数据`)
      continue
    }
    try {
      const value: unknown = Bun.YAML.parse(match[1])
      if (!metadata(value)) {
        errors.push(`${relative(root, file)}: 元数据格式、字段或状态无效`)
        continue
      }
      nodes.push({ body: match[2], file, meta: value })
    }
    catch (error) { errors.push(`${relative(root, file)}: YAML 解析失败 ${String(error)}`) }
  }
  const byId = new Map<string, DesignNode>()
  const byFile = new Map<string, DesignNode>()
  for (const node of nodes) {
    if (byId.has(node.meta.id)) { errors.push(`${node.meta.id}: 节点标识重复`) }
    byId.set(node.meta.id, node)
    byFile.set(node.file, node)
  }
  const roots = nodes.filter(node => node.meta.kind === 'root')
  if (roots.length !== 1) { errors.push(`设计树需要且只能有一个根节点，实际 ${roots.length}`) }
  const children = new Map<string, DesignNode[]>()
  for (const node of nodes) {
    const { body, meta } = node
    const nameLength = Array.from(node.file.split(sep).at(-1)!.replace(/\.md$/, '')).length
    if (nameLength < 2 || nameLength > 12) { errors.push(`${meta.id}: 文档名必须为2～12个字，推荐4～8个字`) }
    if (!prose(body).split('\n').includes(`# ${meta.title}`)) { errors.push(`${meta.id}: 一级标题与元数据不一致`) }
    if (new Set(meta.realizes).size !== meta.realizes.length) { errors.push(`${meta.id}: 承接引用重复`) }
    if (new Set(meta.plans.map(plan => plan.id)).size !== meta.plans.length) { errors.push(`${meta.id}: 任务标识重复`) }
    if (meta.kind === 'root') {
      if (dirname(node.file) !== directory) { errors.push(`${meta.id}: 根文档必须直接位于设计目录`) }
      if (meta.parent !== null || meta.realizes.length || meta.implementation.length) { errors.push(`${meta.id}: 根节点只有设想与规划，不得有父级、承接或实现证据`) }
    }
    else if (!meta.parent) { errors.push(`${meta.id}: 非根节点缺少父级`) }
    else {
      const parent = byId.get(meta.parent.id)
      const target = resolve(dirname(node.file), meta.parent.path)
      if (!inside(directory, target) || !parent || byFile.get(target) !== parent) { errors.push(`${meta.id}: 父级 ID 与路径不匹配`) }
      else {
        if (dirname(node.file) !== parent.file.replace(/\.md$/, '')) { errors.push(`${meta.id}: 目录必须位于父文档的同名子目录，保持物理树与逻辑树一致`) }
        children.set(parent.meta.id, [...children.get(parent.meta.id) ?? [], node])
        if (parent.meta.kind === 'leaf') { errors.push(`${meta.id}: 叶节点不能有子级`) }
      }
      if (!meta.realizes.length) { errors.push(`${meta.id}: 未承接任何父级正式任务`) }
      for (const ref of meta.realizes) {
        const plan = parent?.meta.plans.find(plan => `${parent.meta.id}/${plan.id}` === ref)
        if (!plan || plan.kind !== 'planned') { errors.push(`${meta.id}: 承接必须指向直接父级的正式规划 ${ref}`) }
      }
    }
    if (meta.kind === 'leaf' && meta.plans.length) { errors.push(`${meta.id}: 叶节点不得新增架构或待分解规划`) }
    if (meta.kind === 'module' && meta.implementation.length) { errors.push(`${meta.id}: 中间节点的实现关联必须归属叶子节点`) }
    if (meta.kind === 'module' && meta.realizes.length && !meta.plans.some(plan => plan.kind === 'planned')) { gaps.push(`${meta.id}: 承接了任务，但没有继续分配的正式任务`) }
    for (const item of meta.implementation) {
      if (!anchors(body).has(decodeURIComponent(item.section.slice(1)))) { errors.push(`${meta.id}: 实现关联锚点不存在 ${item.section}`) }
      for (const path of item.sources) {
        const target = resolve(root, path)
        if (!inside(root, target) || !existsSync(target) || !statSync(target).isFile()) { errors.push(`${meta.id}: 实现源文件不存在或越界 ${path}`) }
      }
      for (const ref of item.covers) {
        if (!meta.realizes.includes(ref)) { errors.push(`${meta.id}: 实现关联越出本叶承接范围 ${ref}`) }
      }
    }
    // 代码关联只用于追溯，叶子没有代码关联不构成设计结构缺口。
    // 代码块中的示例链接和标题不是正文引用或实现证据。
    for (const match of prose(body).matchAll(/\]\(([^)\s]+)\)/g)) {
      const link = match[1]
      if (/^(?:[a-z][\w+.-]*:|\/)/i.test(link)) { continue }
      let path: string
      let fragment: string
      try { [path, fragment = ''] = link.split('#').map(part => decodeURIComponent(part)) }
      catch {
        errors.push(`${meta.id}: 无效链接编码 ${link}`)
        continue
      }
      const target = path ? resolve(dirname(node.file), path.split('?')[0]) : node.file
      if (!existsSync(target)) {
        errors.push(`${meta.id}: 链接目标不存在 ${link}`)
        continue
      }
      if (fragment && target.endsWith('.md') && !anchors(readFileSync(target, 'utf8')).has(fragment)) { errors.push(`${meta.id}: Markdown 锚点不存在 ${link}`) }
      if (fragment && !target.endsWith('.md') && /^L\d+(?:-L\d+)?$/.test(fragment)) {
        const [first, last = first] = fragment.slice(1).split('-L').map(Number)
        const source = readFileSync(target, 'utf8')
        const length = source ? source.split('\n').length - Number(source.endsWith('\n')) : 0
        if (first < 1 || last < first || last > length) { errors.push(`${meta.id}: 源码行号越界 ${link}`) }
      }
    }
  }
  for (const node of nodes) {
    const visited = new Set<string>()
    let current: DesignNode | undefined = node
    while (current) {
      if (visited.has(current.meta.id)) {
        errors.push(`${node.meta.id}: 父关系成环`)
        break
      }
      visited.add(current.meta.id)
      current = current.meta.parent ? byId.get(current.meta.parent.id) : undefined
    }
    for (const plan of node.meta.plans.filter(plan => plan.kind === 'planned')) {
      const ref = `${node.meta.id}/${plan.id}`
      const delegated = (children.get(node.meta.id) ?? []).some(child => child.meta.realizes.includes(ref))
      if (!delegated) { gaps.push(`${ref}: 没有直接子节点承接`) }
    }
  }
  const lines = ['# 设计树导航', '', '由 `bun scripts/check-docs.ts --write-index` 生成。状态表示本节点设计确认情况，任务分配结构不代表设计已闭合、代码已实现或验证通过。', '']
  const emitted = new Set<string>()
  const walk = (node: DesignNode, depth: number) => {
    if (emitted.has(node.meta.id)) { return }
    emitted.add(node.meta.id)
    lines.push(`${'  '.repeat(depth)}- [${node.meta.title}](./${relative(directory, node.file).split(sep).join('/')}) · ${node.meta.kind} · ${node.meta.status}`)
    for (const child of [...children.get(node.meta.id) ?? []].sort((a, b) => a.meta.id.localeCompare(b.meta.id))) { walk(child, depth + 1) }
  }
  for (const node of roots) { walk(node, 0) }
  for (const node of nodes.filter(node => !emitted.has(node.meta.id))) { walk(node, 0) }
  const planned = nodes.flatMap(node => node.meta.plans).filter(plan => plan.kind === 'planned').length
  const ideas = nodes.flatMap(node => node.meta.plans).filter(plan => plan.kind === 'idea').length
  lines.push('', `节点 ${nodes.length}，正式任务 ${planned}，设想 ${ideas}，任务分配缺口 ${gaps.length}。`, '', '设计闭合与实际实现、验证结果分别评审。逐级复核行为、契约、组合及时序，见 [治理评审](./REVIEW.md)。', '')
  if (gaps.length) { lines.push('## 结构缺口', '', ...gaps.map(gap => `- ${gap}`), '') }
  return { errors, gaps, index: lines.join('\n'), nodes: nodes.length }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..')
  const result = checkDesignRepository(root)
  const index = resolve(root, 'docs/design/INDEX.md')
  if (Bun.argv.includes('--write-index') && !result.errors.length) { writeFileSync(index, result.index) }
  else if (!existsSync(index) || readFileSync(index, 'utf8') !== result.index) { result.errors.push('设计导航未同步，运行 bun scripts/check-docs.ts --write-index') }
  for (const error of result.errors) { console.error(error) }
  for (const gap of result.gaps) { console.warn(`结构缺口：${gap}`) }
  if (result.errors.length || (Bun.argv.includes('--coverage') && result.gaps.length)) { process.exitCode = 1 }
  else { console.info(`设计树结构检查通过：${result.nodes} 个节点，${result.gaps.length} 项结构缺口。设计完整性须自底向上评审，代码关联可选，实现与验证另行判断。`) }
}
