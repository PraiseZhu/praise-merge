// 自动接单（用户 2026-11-08 定：praise-qa bot 的 Mivo PR 满足标准自动合，不用用户说「合并」）。
// policy 条目带 auto_intake 时，每轮处理队列前用 App 令牌只读列一次这个仓 open 的 PR，把符合条件的接进队列。
// 标签必须是 label_actors 里的账号挂的（按 issue events 里这个标签最近一次 labeled 事件的操作者核对）：
// 只有 Triage 权限的人补挂标签不能触发 App 合并。受保护路径维护者自动放行另核对审查机通知和当前 head 检查。
// 接进来的条目照常走车道门禁；处理和写入前重验原标签或维护者放行路径（见 lanes/mivo.mjs）。
// 车道冻结时不列也不接：冻结的车道要人看过再 unfreeze，这期间对这个仓不发任何请求。
// 接单出错（列表请求失败、读不到标签操作者）不中断本轮：照常处理已有队列，本轮最后统一记事件（settleAutoIntakeErrors）。
// 目标分支按 auto_intake.base 匹配（#42）：可以只写 main，也可以写数组带上集成分支；条目记 PR 实际的目标分支，车道按它选门禁。
import { toMaintainerBypassVerdict } from './maintainer-bypass.mjs'
import { FINAL_STATUSES } from './queue.mjs'
import { toPrId } from './request.mjs'
import { createFacts } from './facts.mjs'
import { toMergeOrder, toOrderLineHeadVerdict } from './merge-order.mjs'
import { MIVO_COLLEAGUE_AUTHORS, MIVO_INTEGRATION_WILDCARD, toIntakeBaseMatch } from './policy.mjs'

export const AUTO_INTAKE_SESSION = 'auto-intake'
export const AUTO_INTAKE_TEXT = '2026-11-08 用户定：praise-qa bot 的 Mivo PR 满足标准自动合'
export const ORDER_INTAKE_TEXT = '2026-11-08 用户定：本人 Mivo PR 按正文「合并顺序」自动合'
export const COLLEAGUE_INTAKE_TEXT = '2026-11-10 用户定：同事 huangkexin-commits、shaoshenze-rgb、zhanxinyi-lab 的 Mivo PR 满足标准自动合'
// 合并顺序补写宽限（#84）：同一 PR、同一 head 首次因合并顺序未写好被拦起，默认满 15 分钟才发拒单事件
export const DEFAULT_ORDER_LINE_GRACE_MINUTES = 15
const ORDER_GRACE_CODES = new Set(['merge_order_invalid', 'merge_order_head_missing', 'merge_order_head_mismatch'])
const LEGACY_MISSING_TASK_REASON = 'PR 正文首行缺少有效的「任务 issue：」引用'
const CURRENT_MISSING_TASK_REASON = 'PR 正文缺少有效的「任务 issue：」引用'
// 接单记录的授权说明按作者选：本人按正文顺序、同事、bot 各一句
const toIntakeText = (login, needsOrder) => {
  if (needsOrder) return ORDER_INTAKE_TEXT
  return MIVO_COLLEAGUE_AUTHORS.includes(login) ? COLLEAGUE_INTAKE_TEXT : AUTO_INTAKE_TEXT
}
const PER_PAGE = 100

export const hasLabel = (pr, label) => (pr.labels ?? []).some((l) => l.name === label)

// 标签路径摘标签就不合；维护者放行路径不要求 merge-ready 标签，改为由车道按当前 head 重验放行证据（#70）。
export function toLabelMissing(item, pr) {
  if (item.autoIntakeBypassHead) return null
  if (!item.autoIntakeLabel || hasLabel(pr, item.autoIntakeLabel)) return null
  return `auto_intake_label_missing: 期望标签 ${item.autoIntakeLabel}，PR 上没有`
}

// 标签最近一次 labeled 事件的操作者在不在名单里。读不到（请求失败、分页没读完）、没有 labeled 事件、不在名单都按不满足：
// 返回 { ok: false, reason, readFailed }，readFailed 表示是读失败而不是操作者不对
export async function toLabelActorVerdict({ facts, label, actors, currentPr }) {
  if (!Array.isArray(actors) || actors.length === 0) return { ok: false, reason: 'auto_intake_label_actor: 条目没有记录 label_actors', readFailed: false }
  let latest
  try {
    latest = await facts.labelActor(label)
  } catch (err) {
    return { ok: false, reason: `auto_intake_label_actor: 读不到标签 ${label} 的操作者（${err.message}）`, readFailed: true }
  }
  if (!latest) return { ok: false, reason: `auto_intake_label_actor: 没找到标签 ${label} 的 labeled 事件`, readFailed: false }
  if (!actors.includes(latest.login)) return { ok: false, reason: `auto_intake_label_actor: 标签 ${label} 最近一次由 ${latest.login} 挂上，期望 ${actors.join(' 或 ')}`, readFailed: false }
  if (currentPr) {
    try {
      const pushed = await facts.headPushedAt(currentPr)
      const labeled = Date.parse(latest.at ?? '')
      if (!Number.isFinite(labeled)) return { ok: false, reason: 'auto_intake_label_head: 读不到标签 ' + label + ' 的挂标时间', readFailed: true }
      if (labeled <= pushed) return { ok: false, reason: 'auto_intake_label_head: 标签 ' + label + ' 未晚于当前提交推送，等审查机重新挂标', readFailed: false }
    } catch (error) {
      return { ok: false, reason: 'auto_intake_label_head: 读不到标签 ' + label + ' 对应的当前提交推送时间（' + error.message + '）', readFailed: true }
    }
  }
  return { ok: true, at: latest.at }
}

// 已有条目时还接不接：未完成的、已合并或已关闭的不接；过期的接；被移出队列、被拒（含 merge_blocked）、依赖失败的只在 head 变了时接
export function toIntakeVerdict(prev, head) {
  if (!prev) return true
  if (prev.mergeBlocked?.head === head) return false
  if (prev.status === 'merge_blocked') return !(prev.seenHeads ?? []).includes(head)
  if (!FINAL_STATUSES.has(prev.status)) return false
  if (prev.status === 'merged' || prev.status === 'closed') return false
  if (prev.status === 'expired') return true
  return !(prev.seenHeads ?? []).includes(head)
}

// 改 queue.items（新增或替换条目），返回 { events, errors }。errors 按仓记本轮接单出的错（[{ pr, text }]，列表请求失败时 pr 为 null），
// 每个试过接单的仓都有一项（没出错就是空数组），本轮最后交给 settleAutoIntakeErrors。影子模式照常接单，接单事件记成 would_auto_intake，只进日志
// openPrs：本轮拿到的、没按 base 过滤的开放 PR 列表（按仓），交给车道的 CI 红灯监视复用（#48），一轮仍只发一次列表请求
export async function intakeAutoPrs({ queue, policy, laneStates, clientFor, shadow, now }) {
  const events = []
  const errors = {}
  const openPrs = {}
  for (const [repo, repoPolicy] of Object.entries(policy.repos)) {
    const rule = repoPolicy.autoIntake
    if (!rule || laneStates[repo]?.frozen) continue
    errors[repo] = await intakeRepo({ repo, rule, requireCurrentHead: repoPolicy.mivoRequireNonAdminApproval || repoPolicy.mivoIntegrationCiRequired === false, queue, clientFor, shadow, now, events, openPrs, laneState: (laneStates[repo] ??= {}) })
  }
  return { events, errors, openPrs }
}

// 本轮最后统一判断接单出错要不要叫醒伙伴：本轮接单出的错，加上队列里未完成的自动接单条目上次处理时读不到标签操作者的错
// （车道处理时记在 item.autoIntakeReadError；这一轮没轮到处理的条目保留上次的结果，不当成恢复）。
// 按 PR 号排序后拼成原因，和上一轮的原因比：开始出错或原因变了发 auto_intake_failed（叫醒），同一原因接着失败只记
// auto_intake_still_failing，恢复时发 auto_intake_recovered（叫醒）。车道冻结的仓本轮没接单也没处理，状态原样保留
export function settleAutoIntakeErrors({ queue, laneStates, errors }) {
  const byRepo = new Map(Object.entries(errors).map(([repo, list]) => [repo, [...list]]))
  // 上一轮出过错的仓也要看：policy 去掉 auto_intake 后，只剩已入队条目的错，恢复时也要报
  for (const [repo, state] of Object.entries(laneStates)) if (state.autoIntakeError && !byRepo.has(repo)) byRepo.set(repo, [])
  for (const it of queue.items) {
    if (FINAL_STATUSES.has(it.status) || !it.autoIntakeReadError) continue
    if (!byRepo.has(it.repo)) byRepo.set(it.repo, [])
    byRepo.get(it.repo).push({ pr: it.number, text: `#${it.number} ${it.autoIntakeReadError}` })
  }
  const events = []
  for (const [repo, list] of byRepo) {
    if (laneStates[repo]?.frozen) continue
    const previous = laneStates[repo]?.autoIntakeError
    if (list.length === 0) {
      if (previous) {
        events.push({ type: 'auto_intake_recovered', repo })
        delete laneStates[repo].autoIntakeError
      }
      continue
    }
    // 列表请求失败（pr 为 null）排最前，其余按 PR 号：和列表返回顺序无关
    const reason = list.sort((a, b) => (a.pr ?? -1) - (b.pr ?? -1)).map((e) => e.text).join('；')
    events.push({ type: previous === reason ? 'auto_intake_still_failing' : 'auto_intake_failed', repo, reason })
    ;(laneStates[repo] ??= {}).autoIntakeError = reason
  }
  return events
}

// helpers

// 要保留的用户依赖：上一条是用户说「合并」交来的（不是自动接单）就取它请求里的 after，上一条自动接单的沿用它保留下来的
function pinnedAfter(prev) {
  if (!prev) return []
  if (prev.sessionId !== AUTO_INTAKE_SESSION) return [...(prev.after ?? [])]
  return [...(prev.pinnedAfter ?? [])]
}

// 解析 laneState.orderNotices 的单条记录，兼容升级前的字符串格式（head|原因 或 head|code|原因）
function parseOrderNotice(entry) {
  if (typeof entry === 'string') {
    const sep = entry.indexOf('|')
    const head = sep === -1 ? '' : entry.slice(0, sep)
    const notified = entry.endsWith(`|${LEGACY_MISSING_TASK_REASON}`)
      ? `${entry.slice(0, -LEGACY_MISSING_TASK_REASON.length)}${CURRENT_MISSING_TASK_REASON}`
      : entry
    return { head, firstSeenAt: null, notified }
  }
  if (entry && typeof entry === 'object' && typeof entry.head === 'string') {
    const firstSeenAt = typeof entry.firstSeenAt === 'string' && !Number.isNaN(Date.parse(entry.firstSeenAt))
      ? entry.firstSeenAt
      : null
    const notified = typeof entry.notified === 'string' ? entry.notified : null
    return { head: entry.head, firstSeenAt, notified }
  }
  return null
}

// 同一 PR、同一 head 首次因合并顺序未写好被拦起，保留首次时间；
// 宽限类事件（merge_order_invalid / merge_order_head_missing / merge_order_head_mismatch）满宽限时长才发，
// merge_order_evidence_unavailable 立即发；同一 head 同一原因仍只发一次。
function recordOrderNotice({ prevEntry, head, code, reason, notice, now, stamp, graceMs, events, repo, prNumber }) {
  const prev = parseOrderNotice(prevEntry)
  const sameHead = prev?.head === head
  const firstSeenAt = sameHead && prev.firstSeenAt ? prev.firstSeenAt : stamp
  let notified = sameHead ? prev.notified : null
  const firstSeenMs = Date.parse(firstSeenAt)
  const elapsed = Number.isFinite(firstSeenMs) ? now - firstSeenMs : graceMs
  const readyToNotify = !ORDER_GRACE_CODES.has(code) || elapsed >= graceMs
  if (notified !== notice && readyToNotify) {
    events.push({ type: code, repo, pr: prNumber, reason })
    notified = notice
  }
  return { head, firstSeenAt, ...(notified ? { notified } : {}) }
}

async function intakeRepo({ repo, rule, requireCurrentHead, queue, clientFor, shadow, now, events, openPrs, laneState }) {
  const client = clientFor(repo)
  let list
  try {
    // 一轮只发这一次列表请求，不翻页；按更新时间倒序，刚挂上标签的 PR 排在前面。
    // 只认一个具体分支时让 GitHub 按 base 过滤；有多个分支或 integration/* 时不过滤，下面逐个按目标分支匹配
    const only = rule.bases.length === 1 && rule.bases[0] !== MIVO_INTEGRATION_WILDCARD ? rule.bases[0] : null
    const baseQuery = only ? `&base=${encodeURIComponent(only)}` : ''
    list = await client.request('GET', `/repos/${repo}/pulls?state=open${baseQuery}&sort=updated&direction=desc&per_page=${PER_PAGE}`)
    // 按 base 过滤过的列表不全，不给 CI 红灯监视用
    if (!only) openPrs[repo] = list
  } catch (err) {
    return [{ pr: null, text: `列表请求失败（${err.message}）` }]
  }
  if (list.length >= PER_PAGE) events.push({ type: 'auto_intake_page_full', repo, reason: `open PR 有 ${PER_PAGE} 个以上，只看了最近更新的 ${PER_PAGE} 个` })
  const errors = []
  const stamp = new Date(now).toISOString()
  const graceMs = (rule.orderLineGraceMinutes ?? DEFAULT_ORDER_LINE_GRACE_MINUTES) * 60_000
  // 上一轮记下的「合并顺序未就绪」（PR 号 → { head, firstSeenAt, notified? }，兼容旧字符串）；本轮重新收集，列表里没出现的 PR 自然清掉
  const orderNotices = laneState.orderNotices ?? {}
  const seenNotices = {}
  for (const pr of list) {
    const fits = pr.state === 'open' && !pr.draft && rule.authors.includes(pr.user?.login) && toIntakeBaseMatch(rule.bases, pr.base?.ref)
    if (!fits) continue
    const id = toPrId(repo, pr.number)
    const head = pr.head.sha
    const prev = queue.items.find((it) => it.id === id)
    if (!toIntakeVerdict(prev, head)) continue
    // 普通路径验证标签操作者；缺标签时只认可维护者自动放行证据。
    const facts = createFacts({ client, repo, number: pr.number })
    const bypass = !hasLabel(pr, rule.label)
    const actor = bypass
      ? await toMaintainerBypassVerdict({ facts, pr, repo })
      : await toLabelActorVerdict({ facts, label: rule.label, actors: rule.labelActors, currentPr: requireCurrentHead ? pr : undefined })
    if (!actor.ok) {
      if (actor.readFailed) {
        errors.push({ pr: pr.number, text: `#${pr.number} ${actor.reason}` })
        if (orderNotices[pr.number]) seenNotices[pr.number] = orderNotices[pr.number]
      } else {
        events.push({ type: 'auto_intake_skipped', repo, pr: pr.number, reason: actor.reason })
      }
      continue
    }
    // 本人 PR：正文「合并顺序」无效就不接；宽限类原因同一 head 满宽限时长才发事件，同一 head 同一原因只报一次（记在车道状态里）
    const needsOrder = (rule.orderLineAuthors ?? []).includes(pr.user?.login)
    let order = null
    if (needsOrder) {
      order = toMergeOrder(pr.body, repo, pr.number)
      if (!order.ok) {
        seenNotices[pr.number] = recordOrderNotice({
          prevEntry: orderNotices[pr.number],
          head,
          code: 'merge_order_invalid',
          reason: order.reason,
          notice: `${head}|${order.reason}`,
          now,
          stamp,
          graceMs,
          events,
          repo,
          prNumber: pr.number,
        })
        continue
      }
      if (rule.orderLineHead) {
        const headVerdict = await toOrderLineHeadVerdict({ body: pr.body, repo, number: pr.number, head, author: pr.user?.login, evidenceAuthors: rule.orderLineEvidenceAuthors, clientFor })
        if (!headVerdict.ok) {
          seenNotices[pr.number] = recordOrderNotice({
            prevEntry: orderNotices[pr.number],
            head,
            code: headVerdict.code,
            reason: headVerdict.reason,
            notice: `${head}|${headVerdict.code}|${headVerdict.reason}`,
            now,
            stamp,
            graceMs,
            events,
            repo,
            prNumber: pr.number,
          })
          continue
        }
      }
    }
    const item = {
      id,
      repo,
      number: pr.number,
      base: pr.base.ref,
      status: 'queued',
      reason: 'queued',
      // bot PR 没有正文顺序：重接单替换用户条目时沿用请求里的依赖（照旧要在队列里找到并合入）
      after: order?.after ?? pinnedAfter(prev),
      authorizedAt: stamp,
      authorizationText: toIntakeText(pr.user?.login, needsOrder),
      sessionId: AUTO_INTAKE_SESSION,
      sessionTitle: null,
      headShaAtAuth: head,
      seenHeads: [...new Set([...(prev?.seenHeads ?? []), head])],
      autoIntakeLabel: rule.label,
      ...(requireCurrentHead ? { autoIntakeRequireCurrentHead: true } : {}),
      ...(pr.base?.ref?.startsWith('integration/') && (pr.head?.ref === 'main' || /^sync\/main(?:-|$)/.test(pr.head?.ref ?? '')) ? { syncMain: true } : {}),
      ...(bypass ? { autoIntakeBypassHead: head } : {}),
      autoIntakeLabelActors: [...rule.labelActors],
      ...(needsOrder ? { orderFromBody: true } : {}),
      ...(needsOrder && rule.orderLineHead ? { orderLineHeadRequired: true } : {}),
      // 重接单替换的是用户说「合并」交来的条目时，保留请求里的依赖：正文写「无」也不能清掉用户指定的顺序；
      // 记下来，下次再重接单（上一条已是自动条目）时还能取到
      ...(pinnedAfter(prev).length ? { pinnedAfter: pinnedAfter(prev) } : {}),
      enqueuedAt: prev?.enqueuedAt ?? stamp,
      updatedAt: stamp,
    }
    if (prev) queue.items[queue.items.indexOf(prev)] = item
    else queue.items.push(item)
    events.push({ type: shadow ? 'would_auto_intake' : 'auto_intake', repo, pr: pr.number, head, ...(prev ? { reason: `重新接单（上次 ${prev.status}）` } : {}) })
  }
  if (Object.keys(seenNotices).length) laneState.orderNotices = seenNotices
  else delete laneState.orderNotices
  return errors
}
