// PR 正文里的「合并顺序：」一行（#38，用户 2026-11-08 定）：写 PR 的会话把依赖写进正文，伙伴按它排队，不盲合。
// 写法：`合并顺序：无`（或 `无依赖`）表示没有依赖；否则这一行里出现的每个 `#号` / `owner/repo#号` 都是依赖，
// 例如 `合并顺序：等 #12、xindong/mivo-canvas-plugin#13 合入后`。`#号` 指本仓。
// HTML 注释里的内容不算（模板说明里可能出现示例）。
import { toPrId } from './request.mjs'

const LINE_RE = /^\s*(?:[-*]\s*)?合并顺序\s*[：:]\s*(.*?)\s*$/
const REF_RE = /(?:([\w.-]+\/[\w.-]+))?#(\d+)/g
const NONE_RE = /^(无|无依赖|none)(?:[\s，,。.（(].*)?$/i
const SELF_CHECK_RE = /^(.*?)\s*[（(]\s*自检\s+([0-9a-f]{40})\s*[）)]\s*$/i
const TASK_ISSUE_LINE_RE = /^\s*(?:[-*]\s*)?任务 issue\s*[：:]\s*(.*?)\s*$/
const TASK_ISSUE_REF_RE = /^([\w.-]+\/[\w.-]+)#(\d+)$/
const EVENT_MARK_RE = /<!-- approve-exec:event v1 (\{.*?\}) -->/s
const HEAD_EVENT_TYPES = new Set(['verdict_pass', 'prereview'])

const stripComments = (text) => String(text ?? '').replace(/<!--[\s\S]*?-->/g, '')

// 返回 { ok: true, after: [id] } 或 { ok: false, reason }；id 写法与队列一致（小写 owner/repo#号）
export function toMergeOrder(body, repo, number) {
  const lines = stripComments(body).split(/\r?\n/).map((l) => l.match(LINE_RE)).filter(Boolean)
  if (lines.length === 0) return { ok: false, reason: 'PR 正文缺少「合并顺序：」一行' }
  if (lines.length > 1) return { ok: false, reason: `PR 正文有 ${lines.length} 行「合并顺序：」，只能有一行` }
  const rawValue = lines[0][1]
  const selfCheck = rawValue.match(SELF_CHECK_RE)
  const value = selfCheck ? selfCheck[1].trim() : rawValue
  const selfCheckHead = selfCheck ? selfCheck[2].toLowerCase() : null
  const refs = [...value.matchAll(REF_RE)].map((m) => toPrId(m[1] ?? repo, Number(m[2])))
  if (refs.length === 0) {
    if (NONE_RE.test(value)) return { ok: true, after: [], ...(selfCheckHead ? { selfCheckHead } : {}) }
    return { ok: false, reason: `「合并顺序：${value}」看不懂：没有依赖写「无」，有依赖写 #号 或 owner/repo#号` }
  }
  const self = toPrId(repo, number)
  if (refs.includes(self)) return { ok: false, reason: `「合并顺序」里依赖了自己（${self}）` }
  return { ok: true, after: [...new Set(refs)], ...(selfCheckHead ? { selfCheckHead } : {}) }
}

// 整篇正文按行找「任务 issue：owner/repo#号」（规则同「合并顺序：」，忽略 HTML 注释）：
// 唯一或同值多行时取用，缺失、格式无效或多行指向不同 issue 时返回 null。
export function toTaskIssueRef(body) {
  const lines = stripComments(body).split(/\r?\n/).map((l) => l.match(TASK_ISSUE_LINE_RE)).filter(Boolean)
  if (lines.length === 0) return null
  const refs = []
  for (const line of lines) {
    const match = line[1].match(TASK_ISSUE_REF_RE)
    if (!match) return null
    refs.push({ repo: match[1].toLowerCase(), number: Number(match[2]) })
  }
  const first = refs[0]
  if (refs.some((ref) => ref.repo !== first.repo || ref.number !== first.number)) return null
  return first
}

async function readIssueComments(client, repo, number) {
  const comments = []
  for (let page = 1; page <= 50; page++) {
    const batch = await client.request('GET', `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`)
    if (!Array.isArray(batch)) throw new Error('任务 issue 评论响应无效')
    comments.push(...batch)
    if (batch.length < 100) return comments
  }
  throw new Error(`任务 issue 评论超过 5000 条`)
}

// 开关打开时，正文行里的自检 head 必须有对应任务 issue 判定事件。
// 校验任务 issue 上与当前 PR 和 head 对应的 verdict_pass / prereview 事件。
export async function toOrderLineHeadVerdict({ body, repo, number, head, author, evidenceAuthors = [], clientFor }) {
  const order = toMergeOrder(body, repo, number)
  if (!order.ok) return { ok: false, code: 'merge_order_invalid', reason: order.reason }
  if (!order.selfCheckHead) return { ok: false, code: 'merge_order_head_missing', reason: '「合并顺序」缺少「自检 <40 位 sha>」' }
  if (order.selfCheckHead !== String(head ?? '').toLowerCase()) {
    return { ok: false, code: 'merge_order_head_mismatch', reason: `「合并顺序」自检 head ${order.selfCheckHead.slice(0, 8)} 与当前 head ${String(head ?? '').slice(0, 8)} 不一致` }
  }
  const task = toTaskIssueRef(body)
  if (!task) return { ok: false, code: 'merge_order_evidence_unavailable', reason: 'PR 正文缺少有效的「任务 issue：」引用' }
  let comments
  try {
    comments = await readIssueComments(clientFor(task.repo), task.repo, task.number)
  } catch (err) {
    return { ok: false, code: 'merge_order_evidence_unavailable', reason: `读不到任务 issue 判定记录（${err.message}）` }
  }
  const writers = new Set([author, ...evidenceAuthors].map((login) => String(login ?? '').toLowerCase()).filter(Boolean))
  const found = comments.some((comment) => {
    if (!writers.has(String(comment?.user?.login ?? '').toLowerCase())) return false
    const marked = String(comment.body ?? '').match(EVENT_MARK_RE)
    if (!marked) return false
    try {
      const event = JSON.parse(marked[1])
      return HEAD_EVENT_TYPES.has(event?.type)
        && String(event.ref ?? '').toLowerCase() === `${task.repo}#${task.number}`
        && event.pr === number
        && String(event.head ?? '').toLowerCase() === order.selfCheckHead
    } catch {
      return false
    }
  })
  if (!found) return { ok: false, code: 'merge_order_evidence_unavailable', reason: `任务 issue 没有当前 head ${order.selfCheckHead.slice(0, 8)} 的判定记录` }
  return { ok: true, order }
}

// 按正文自动接单的条目（orderFromBody），每轮处理前重新读正文、按最新的「合并顺序」判断依赖。
// 依赖在队列里已 merged，或 GitHub 上已合入 → 满足；还开着 → 等；关闭未合入、读不到、正文无效 → 不合，要人看。
// 返回 { ready, reason, blocked }：ready 才继续走车道；blocked 表示要叫醒伙伴（由调用方按原因去重）。
// 改 item.after 为正文里的最新依赖
export async function toBodyOrderVerdict({ item, facts, clientFor, byId }) {
  let pr
  try {
    pr = await facts.pr()
  } catch (err) {
    return { ready: false, reason: `merge_order: 读不到 PR 正文（${err.message}）`, blocked: false }
  }
  const order = toMergeOrder(pr.body, item.repo, item.number)
  if (!order.ok) return { ready: false, reason: `merge_order: ${order.reason}`, blocked: true }
  // 用户说「合并」时指定过的依赖（pinnedAfter）一直算数，和正文里的依赖合在一起
  const after = [...new Set([...order.after, ...(item.pinnedAfter ?? [])])]
  item.after = after
  const waiting = []
  for (const id of after) {
    if (byId.get(id)?.status === 'merged') continue
    const [depRepo, num] = id.split('#')
    let dep
    try {
      dep = await clientFor(depRepo).request('GET', `/repos/${depRepo}/pulls/${num}`)
    } catch (err) {
      return { ready: false, reason: `merge_order: 读不到依赖 ${id}（${err.message}）`, blocked: true }
    }
    if (dep.merged) continue
    if (dep.state !== 'open') return { ready: false, reason: `merge_order: 依赖 ${id} 已关闭但没有合入`, blocked: true }
    waiting.push(id)
  }
  if (waiting.length) return { ready: false, reason: `等依赖合入: ${waiting.join(', ')}`, blocked: false }
  return { ready: true }
}
