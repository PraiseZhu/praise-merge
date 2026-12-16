// #38：本人 Mivo PR 自动接单，按 PR 正文「合并顺序：」排队
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTick } from '../src/tick.mjs'
import { toPolicy } from '../src/policy.mjs'
import { toEventLines } from '../src/events.mjs'
import { toMergeOrder, toTaskIssueRef } from '../src/merge-order.mjs'
import { ORDER_INTAKE_TEXT } from '../src/auto-intake.mjs'
import { makeMivoEnv, makeMivoWorld, labeledEvent, MIVO, MIVO_CHECKS, MIVO_HEAD } from './helpers/fake-mivo.mjs'

const ME = 'PraiseZhu'
const BOT = 'praise-qa[bot]'
const LABEL = 'review:merge-ready'
const RULE = { authors: [BOT, ME], label: LABEL, base: 'main', label_actors: ['praisebuild[bot]', ME], order_line_authors: [ME] }
const HEAD_RULE = { ...RULE, order_line_head: true }
const EVIDENCE_BOT = 'praisebuild[bot]'
const MIN = 60_000
const T0 = Date.UTC(2026, 11, 16, 10, 0, 0)
const id = (n, repo = MIVO) => `${repo}#${n}`
const tick = (env, now = Date.now()) => runTick({ ...env, now })
const item = (env, n) => env.store.loadQueue().items.find((it) => it.number === n)
const merges = (env) => env.fake.calls.filter((c) => /\/pulls\/\d+\/merge$/.test(c.path)).map((c) => Number(c.path.match(/pulls\/(\d+)/)[1]))
const typed = (events, type) => events.filter((e) => e.type === type)

const pr = (number, body, patch = {}) => ({
  rest: { number, state: 'open', merged: false, draft: false, user: { login: ME }, base: { ref: 'main' }, head: { sha: MIVO_HEAD }, labels: [{ name: LABEL }], body, ...patch },
  gql: { id: `PR_${number}`, mergeStateStatus: 'CLEAN', mergeQueueEntry: null },
})
function world(prs) {
  const w = makeMivoWorld({ mergeQueue: null })
  w.prs = prs
  return w
}
const env = (prs, opts = {}) => makeMivoEnv({ world: world(prs), autoIntake: RULE, ...opts })

// SC1 ---------------------------------------------------------------------------------------------
test('#38 SC1 解析：无 / 无依赖 → 没有依赖；#号和 owner/repo#号都是依赖，#号指本仓', () => {
  assert.deepEqual(toMergeOrder('任务 issue：a/b#1\n合并顺序：无\n', MIVO, 5), { ok: true, after: [] })
  assert.deepEqual(toMergeOrder('合并顺序：无依赖（独立改动）', MIVO, 5), { ok: true, after: [] })
  assert.deepEqual(toMergeOrder('- 合并顺序: 等 #12、xindong/Mivo-Canvas-Plugin#13 合入后', MIVO, 5), { ok: true, after: [id(12), id(13)] })
  assert.deepEqual(toMergeOrder('合并顺序：等 PraiseZhu/praise-merge#7 合入', MIVO, 5), { ok: true, after: ['praisezhu/praise-merge#7'] })
  assert.deepEqual(toMergeOrder('<!-- 合并顺序：等 #9 -->\n合并顺序：无', MIVO, 5), { ok: true, after: [] }, 'HTML 注释里的不算')
})

test('#38 SC1 解析：缺行、多行、看不懂、依赖自己都无效，原因可读', () => {
  assert.match(toMergeOrder('任务 issue：a/b#1', MIVO, 5).reason, /缺少「合并顺序：」一行/)
  assert.match(toMergeOrder(null, MIVO, 5).reason, /缺少/)
  assert.match(toMergeOrder('合并顺序：无\n合并顺序：等 #3', MIVO, 5).reason, /有 2 行/)
  assert.match(toMergeOrder('合并顺序：等那个 PR 先合', MIVO, 5).reason, /看不懂/)
  assert.match(toMergeOrder('合并顺序：等 #5', MIVO, 5).reason, /依赖了自己/)
})

test('#78 解析可选自检版本号，旧写法不返回新字段', () => {
  const head = MIVO_HEAD
  assert.deepEqual(toMergeOrder(`合并顺序：无（自检 ${head}）`, MIVO, 5), { ok: true, after: [], selfCheckHead: head })
  assert.deepEqual(toMergeOrder(`合并顺序：等 #12 合入后（自检 ${head}）`, MIVO, 5), { ok: true, after: [id(12)], selfCheckHead: head })
  assert.deepEqual(toMergeOrder('合并顺序：无', MIVO, 5), { ok: true, after: [] })
})

// SC2 ---------------------------------------------------------------------------------------------
test('#38 SC2 policy：order_line_authors 不是 authors 子集时报错，带条目名；合法时解析出来', () => {
  const load = (rule) => toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: rule } } })
  assert.throws(() => load({ ...RULE, authors: [BOT] }), new RegExp(`${MIVO}\\.auto_intake\\.order_line_authors 只能是 authors 里的账号.*实际 PraiseZhu`))
  assert.throws(() => load({ ...RULE, order_line_authors: 'PraiseZhu' }), /order_line_authors 应为数组/)
  assert.deepEqual(load(RULE).repos[MIVO].autoIntake.orderLineAuthors, [ME])
  assert.equal(load(HEAD_RULE).repos[MIVO].autoIntake.orderLineHead, true)
  assert.throws(() => load({ ...RULE, order_line_head: 'yes' }), /order_line_head 应为布尔值/)
  assert.equal(load(HEAD_RULE).repos[MIVO].autoIntake.orderLineEvidenceAuthors, undefined)
  assert.deepEqual(load({ ...HEAD_RULE, order_line_evidence_authors: [EVIDENCE_BOT] }).repos[MIVO].autoIntake.orderLineEvidenceAuthors, [EVIDENCE_BOT])
  assert.throws(() => load({ ...RULE, order_line_evidence_authors: EVIDENCE_BOT }), /order_line_evidence_authors 应为数组/)
  assert.throws(() => load({ ...RULE, order_line_evidence_authors: [''] }), /order_line_evidence_authors 应为数组，且每项是非空字符串/)
})

// SC3 ---------------------------------------------------------------------------------------------
test('#38 SC3 本人 PR 合并顺序有效 → 接单并合并；接单记录写明按正文', async () => {
  const e = await env({ 1: pr(1, '合并顺序：无') })
  await tick(e)
  assert.equal(item(e, 1).status, 'merged')
  assert.equal(item(e, 1).authorizationText, ORDER_INTAKE_TEXT)
  assert.equal(item(e, 1).orderFromBody, true)
})

const markedEvent = (type, prNumber, head) => ({
  id: 1,
  user: { login: ME },
  body: `批准执行${type} x\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type, ref: `${MIVO}#1`, pr: prNumber, head })} -->`,
})
const markedEventWithRef = (ref, type, prNumber, head) => ({
  id: 1,
  user: { login: ME },
  body: `批准执行${type} x\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type, ref, pr: prNumber, head })} -->`,
})

test('#78 开关打开时要求当前 head 的判定记录', async () => {
  const body = (suffix) => `任务 issue：${MIVO}#1\n合并顺序：无${suffix}`
  const missing = await env({ 1: pr(1, body('')) }, { })
  missing.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  const missingEarly = await tick(missing, T0)
  assert.equal(item(missing, 1), undefined)
  assert.equal(typed(missingEarly.events, 'merge_order_head_missing').length, 0)
  const missingResult = await tick(missing, T0 + 15 * MIN)
  assert.equal(item(missing, 1), undefined)
  assert.equal(typed(missingResult.events, 'merge_order_head_missing').length, 1)

  const mismatch = await env({ 1: pr(1, body(`（自检 ${'e'.repeat(40)}）`)) })
  mismatch.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  const mismatchEarly = await tick(mismatch, T0)
  assert.equal(typed(mismatchEarly.events, 'merge_order_head_mismatch').length, 0)
  const mismatchResult = await tick(mismatch, T0 + 15 * MIN)
  assert.equal(typed(mismatchResult.events, 'merge_order_head_mismatch').length, 1)

  const noEvidenceWorld = world({ 1: pr(1, body(`（自检 ${MIVO_HEAD}）`)) })
  const noEvidence = await env(noEvidenceWorld.prs)
  noEvidence.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  const noEvidenceResult = await tick(noEvidence)
  assert.equal(typed(noEvidenceResult.events, 'merge_order_evidence_unavailable').length, 1)

  const readFailureWorld = world({ 1: pr(1, body(`（自检 ${MIVO_HEAD}）`)) })
  readFailureWorld.commentsStatus = 403
  const readFailure = await env(readFailureWorld.prs)
  readFailure.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  const readFailureResult = await tick(readFailure)
  assert.equal(typed(readFailureResult.events, 'merge_order_evidence_unavailable').length, 1)

  const wrongRefWorld = world({ 1: { ...pr(1, body(`（自检 ${MIVO_HEAD}）`)), comments: [markedEventWithRef('xindong/other#1', 'verdict_pass', 1, MIVO_HEAD)] } })
  const wrongRef = await env(wrongRefWorld.prs)
  wrongRef.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  const wrongRefResult = await tick(wrongRef)
  assert.equal(typed(wrongRefResult.events, 'merge_order_evidence_unavailable').length, 1)

  const manyComments = Array.from({ length: 1000 }, (_, i) => ({ ...markedEvent('verdict_pass', 1, MIVO_HEAD), id: i + 1, body: i === 999 ? markedEvent('verdict_pass', 1, MIVO_HEAD).body : 'unrelated' }))
  const manyCommentsWorld = world({ 1: { ...pr(1, body(`（自检 ${MIVO_HEAD}）`)), comments: manyComments } })
  const manyCommentsEnv = await env(manyCommentsWorld.prs)
  manyCommentsEnv.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  await tick(manyCommentsEnv)
  assert.equal(item(manyCommentsEnv, 1).status, 'merged')

  const withEvidenceWorld = world({ 1: { ...pr(1, body(`（自检 ${MIVO_HEAD}）`)), comments: [markedEvent('verdict_pass', 1, MIVO_HEAD)] } })
  const withEvidence = await env(withEvidenceWorld.prs)
  withEvidence.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  await tick(withEvidence)
  assert.equal(item(withEvidence, 1).status, 'merged')
})

test('#78 order_line_evidence_authors 名单里的账号写的判定记录 → 接单；不符合条件的账号写的 → 不接单', async () => {
  const body = `任务 issue：${MIVO}#1\n合并顺序：无（自检 ${MIVO_HEAD}）`
  const by = (login) => ({ ...markedEvent('verdict_pass', 1, MIVO_HEAD), user: { login } })
  const run = async (login) => {
    const w = world({ 1: { ...pr(1, body), comments: [by(login)] } })
    const e = await env(w.prs)
    e.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: { ...HEAD_RULE, order_line_evidence_authors: [EVIDENCE_BOT] } } } })
    return { e, result: await tick(e) }
  }
  const listed = await run(EVIDENCE_BOT)
  assert.equal(item(listed.e, 1).status, 'merged')
  const other = await run('someone-else[bot]')
  assert.equal(item(other.e, 1), undefined)
  assert.equal(typed(other.result.events, 'merge_order_evidence_unavailable').length, 1)
})

test('#38 SC3 本人 PR 没写合并顺序 → 不接单，满宽限发一次 merge_order_invalid（叫醒），下一轮同一原因不再发；补好后接单', async () => {
  const e = await env({ 1: pr(1, '任务 issue：x/y#1') })
  const early = await tick(e, T0)
  assert.equal(item(e, 1), undefined)
  assert.equal(typed(early.events, 'merge_order_invalid').length, 0)
  const first = await tick(e, T0 + 15 * MIN)
  assert.equal(item(e, 1), undefined)
  assert.equal(typed(first.events, 'merge_order_invalid').length, 1)
  assert.equal(toEventLines(first.events).filter((l) => l.includes('merge_order_invalid')).length, 1)
  const second = await tick(e, T0 + 20 * MIN)
  assert.equal(typed(second.events, 'merge_order_invalid').length, 0)
  e.world.prs[1].rest.body = '合并顺序：无'
  await tick(e, T0 + 21 * MIN)
  assert.equal(item(e, 1).status, 'merged')
})

test('#38 SC3 head 变了重新计时满宽限再报一次；bot PR 不要求合并顺序行', async () => {
  const e = await env({ 1: pr(1, ''), 2: pr(2, '', { user: { login: BOT } }) })
  await tick(e, T0)
  assert.equal(item(e, 2).status, 'merged')
  const first = await tick(e, T0 + 15 * MIN)
  assert.deepEqual(typed(first.events, 'merge_order_invalid').map((ev) => ev.pr), [1])
  e.world.prs[1].rest.head = { sha: 'e'.repeat(40) }
  const afterChange = await tick(e, T0 + 16 * MIN)
  assert.deepEqual(typed(afterChange.events, 'merge_order_invalid'), [])
  const again = await tick(e, T0 + 31 * MIN)
  assert.deepEqual(typed(again.events, 'merge_order_invalid').map((ev) => ev.pr), [1])
})

// SC4 ---------------------------------------------------------------------------------------------
test('#38 SC4 依赖还开着：不合，原因写等谁，不叫醒；依赖合入后再合', async () => {
  const e = await env({ 1: pr(1, '合并顺序：等 #2 合入后', { labels: [{ name: LABEL }] }), 2: pr(2, '合并顺序：无', { labels: [] }) })
  const first = await tick(e)
  assert.deepEqual(merges(e), [])
  assert.equal(item(e, 1).reason, `等依赖合入: ${id(2)}`)
  assert.equal(typed(first.events, 'merge_order_blocked').length, 0)
  Object.assign(e.world.prs[2].rest, { merged: true, state: 'closed' })
  await tick(e)
  assert.deepEqual(merges(e), [1])
})

test('#38 SC4 依赖在队列里先合：同一 PR 链按顺序合，后一个等前一个', async () => {
  const e = await env({ 1: pr(1, '合并顺序：等 #2'), 2: pr(2, '合并顺序：无') })
  await tick(e)
  assert.deepEqual(merges(e), [2])
  await tick(e)
  assert.deepEqual(merges(e), [2, 1])
})

test('#38 SC4 依赖关闭未合入：不合，发一次 merge_order_blocked；原因不变不重复报', async () => {
  const e = await env({ 1: pr(1, '合并顺序：等 #2'), 2: pr(2, '合并顺序：无', { state: 'closed', labels: [] }) })
  const first = await tick(e)
  assert.deepEqual(merges(e), [])
  const blocked = typed(first.events, 'merge_order_blocked')
  assert.equal(blocked.length, 1)
  assert.match(blocked[0].reason, /依赖 xindong\/mivo-canvas-plugin#2 已关闭但没有合入/)
  const second = await tick(e)
  assert.equal(typed(second.events, 'merge_order_blocked').length, 0)
})

test('#38 SC4 读不到依赖（不在安装范围）：不合，merge_order_blocked', async () => {
  const e = await env({ 1: pr(1, '合并顺序：等 other/repo#3') })
  const base = e.clientFor
  e.clientFor = (repo) => { if (repo === 'other/repo') throw new Error('app.json 里没有 other 的安装 ID'); return base(repo) }
  const res = await tick(e)
  assert.deepEqual(merges(e), [])
  assert.match(typed(res.events, 'merge_order_blocked')[0].reason, /读不到依赖 other\/repo#3/)
})

test('#38 SC4 接单后正文改了：按最新依赖判断；改成无效也不合', async () => {
  const e = await env({ 1: pr(1, '合并顺序：等 #2'), 2: pr(2, '合并顺序：无', { labels: [] }) })
  await tick(e)
  assert.deepEqual(merges(e), [])
  e.world.prs[1].rest.body = '合并顺序：无'
  await tick(e)
  assert.deepEqual(merges(e), [1])

  const f = await env({ 1: pr(1, '合并顺序：等 #2'), 2: pr(2, '合并顺序：无', { labels: [] }) })
  await tick(f)
  f.world.prs[1].rest.body = '没有这一行了'
  const res = await tick(f)
  assert.deepEqual(merges(f), [])
  assert.match(typed(res.events, 'merge_order_blocked')[0].reason, /缺少「合并顺序：」一行/)
})

// SC5 ---------------------------------------------------------------------------------------------
test('#38 SC5 门禁不放松：标签不是审查机挂的不接；检查没过不合', async () => {
  const p = pr(1, '合并顺序：无')
  p.rest.events = undefined
  const e = await env({ 1: { ...p, events: [labeledEvent(LABEL, 'someone', 50)] } })
  await tick(e)
  assert.equal(item(e, 1), undefined)

  const f = await env({ 1: pr(1, '合并顺序：无') })
  f.world.checks = f.world.checks.map((c, i) => (i === 0 ? { ...c, conclusion: 'failure' } : c))
  await tick(f)
  assert.deepEqual(merges(f), [])
  assert.match(item(f, 1).reason, /required_checks/)
})

// SC6 ---------------------------------------------------------------------------------------------
test('#38 SC6 影子模式：照常接单和判断顺序，写请求 0', async () => {
  const e = await env({ 1: pr(1, '合并顺序：无'), 2: pr(2, '') }, { shadow: true })
  const res = await tick(e, T0)
  assert.equal(e.fake.writes().length, 0)
  assert.ok(res.events.some((ev) => ev.type === 'would_auto_intake' && ev.pr === 1))
  assert.ok(res.events.some((ev) => ev.type === 'would_merge' && ev.pr === 1))
  assert.equal(typed(res.events, 'merge_order_invalid').length, 0)
  const afterGrace = await tick(e, T0 + 15 * MIN)
  assert.equal(e.fake.writes().length, 0)
  assert.equal(typed(afterGrace.events, 'merge_order_invalid').length, 1)
})

// 审查 P2 -----------------------------------------------------------------------------------------
test('#38 审查 P2 用户说「合并」指定的依赖：依赖关闭后 head 变了被自动重接单，正文写「无」也不能清掉，依赖没合入就不合', async () => {
  const { seedMivoItem } = await import('./helpers/fake-mivo.mjs')
  const e = await env({ 1: pr(1, '合并顺序：无'), 2: pr(2, '合并顺序：无', { state: 'closed', labels: [] }) })
  seedMivoItem(e.store, 1, { after: [id(2)] })
  seedMivoItem(e.store, 2, { status: 'closed', reason: 'pr_closed' })
  await tick(e)
  assert.equal(item(e, 1).status, 'blocked_by_dependency')
  e.world.prs[1].rest.head = { sha: 'e'.repeat(40) }
  const res = await tick(e)
  assert.deepEqual(merges(e), [], '用户指定的依赖 #2 没合入，不能合')
  assert.equal(item(e, 1).orderFromBody, true)
  assert.deepEqual(item(e, 1).pinnedAfter, [id(2)])
  assert.match(typed(res.events, 'merge_order_blocked')[0].reason, /依赖 xindong\/mivo-canvas-plugin#2 已关闭但没有合入/)
})

test('#38 审查 r2 P2 bot PR 用户说「合并」指定的依赖：重接单后沿用，依赖关闭照旧不合', async () => {
  const { seedMivoItem } = await import('./helpers/fake-mivo.mjs')
  const e = await env({ 1: pr(1, '', { user: { login: BOT } }), 2: pr(2, '', { state: 'closed', labels: [] }) })
  seedMivoItem(e.store, 1, { after: [id(2)] })
  seedMivoItem(e.store, 2, { status: 'closed', reason: 'pr_closed' })
  await tick(e)
  assert.equal(item(e, 1).status, 'blocked_by_dependency')
  e.world.prs[1].rest.head = { sha: 'e'.repeat(40) }
  await tick(e)
  assert.deepEqual(merges(e), [], '用户指定的依赖 #2 没合入，不能合')
  assert.deepEqual(item(e, 1).after, [id(2)])
  assert.equal(item(e, 1).status, 'blocked_by_dependency')
})

test('#38 审查 r3 P2 连续两次换 head 重接单，用户指定的依赖仍在（bot PR 和本人 PR 都是）', async () => {
  const { seedMivoItem } = await import('./helpers/fake-mivo.mjs')
  for (const [author, body] of [[BOT, ''], [ME, '合并顺序：无']]) {
    const e = await env({ 1: pr(1, body, { user: { login: author } }), 2: pr(2, '', { state: 'closed', labels: [] }) })
    seedMivoItem(e.store, 1, { after: [id(2)] })
    seedMivoItem(e.store, 2, { status: 'closed', reason: 'pr_closed' })
    await tick(e)
    for (const sha of ['e', 'c']) {
      e.world.prs[1].rest.head = { sha: sha.repeat(40) }
      // 本人 PR 的条目被正文依赖挡住不会进终态，手动置成终态模拟它又被退回，才会再次重接单
      const q = e.store.loadQueue()
      const it = q.items.find((x) => x.number === 1)
      if (it.status === 'queued') { it.status = 'blocked_by_dependency'; e.store.saveQueue(q) }
      await tick(e)
      assert.deepEqual(merges(e), [], `${author} 第 ${sha} 次重接单后不能合`)
      assert.deepEqual(item(e, 1).pinnedAfter, [id(2)], `${author} pinnedAfter 一直带着`)
    }
  }
})

// #84 SC7 & SC8：任务 issue 行全文按行查找 ---------------------------------------------------------
test('#84 SC7 「任务 issue：」在第 2 行（如第 1 行是变更范围）或第 1 行都能识别，并完成自检核对', async () => {
  assert.deepEqual(
    toTaskIssueRef('变更范围：canvas\n任务 issue：Owner/Repo#12\n合并顺序：无'),
    { repo: 'owner/repo', number: 12 },
  )
  assert.deepEqual(
    toTaskIssueRef('任务 issue：owner/repo#12\n合并顺序：无'),
    { repo: 'owner/repo', number: 12 },
  )
  assert.deepEqual(
    toTaskIssueRef('<!-- 任务 issue：other/repo#99 -->\n变更范围：canvas\n- 任务 issue: owner/repo#12'),
    { repo: 'owner/repo', number: 12 },
    '忽略 HTML 注释，支持列表前缀与半角冒号',
  )

  const body = `变更范围：canvas\n任务 issue：${MIVO}#1\n合并顺序：无（自检 ${MIVO_HEAD}）`
  const w = world({ 1: { ...pr(1, body), comments: [markedEvent('verdict_pass', 1, MIVO_HEAD)] } })
  const e = await env(w.prs)
  e.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  await tick(e, T0)
  assert.equal(item(e, 1).status, 'merged')
})

test('#84 SC8 两行「任务 issue：」指向不同 issue 返回空并判缺少引用；指向同一 issue 时照常取用', async () => {
  assert.equal(toTaskIssueRef('任务 issue：owner/repo#12\n任务 issue：owner/repo#13'), null)
  assert.equal(toTaskIssueRef('任务 issue：owner/repo#12\n任务 issue：other/repo#12'), null)
  assert.equal(toTaskIssueRef('任务 issue：owner/repo#12\n任务 issue：无'), null)
  assert.deepEqual(
    toTaskIssueRef('变更范围：canvas\n任务 issue：Owner/Repo#12\n正文其他段落\n任务 issue：owner/repo#12'),
    { repo: 'owner/repo', number: 12 },
  )

  // 不同 issue：自检核对按缺少任务 issue 引用拒绝
  const conflictBody = `变更范围：canvas\n任务 issue：${MIVO}#1\n任务 issue：${MIVO}#2\n合并顺序：无（自检 ${MIVO_HEAD}）`
  const conflictWorld = world({ 1: { ...pr(1, conflictBody), comments: [markedEvent('verdict_pass', 1, MIVO_HEAD)] } })
  const conflictEnv = await env(conflictWorld.prs)
  conflictEnv.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  const conflictRes = await tick(conflictEnv, T0)
  assert.equal(item(conflictEnv, 1), undefined)
  const ev = typed(conflictRes.events, 'merge_order_evidence_unavailable')
  assert.equal(ev.length, 1)
  assert.match(ev[0].reason, /缺少有效的「任务 issue：」引用/)

  // 同一 issue 两行：照常取用并合入
  const dupSameBody = `变更范围：canvas\n任务 issue：${MIVO}#1\n任务 issue：${MIVO.toUpperCase()}#1\n合并顺序：无（自检 ${MIVO_HEAD}）`
  const dupSameWorld = world({ 1: { ...pr(1, dupSameBody), comments: [markedEvent('verdict_pass', 1, MIVO_HEAD)] } })
  const dupSameEnv = await env(dupSameWorld.prs)
  dupSameEnv.policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, auto_intake: HEAD_RULE } } })
  await tick(dupSameEnv, T0)
  assert.equal(item(dupSameEnv, 1).status, 'merged')
})
