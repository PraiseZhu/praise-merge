// #4：Mivo 车道
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTick } from '../src/tick.mjs'
import { toEventLines } from '../src/events.mjs'
import { GitHubError } from '../src/github.mjs'
import { isRecoverableMergeRefusal } from '../src/lanes/mivo.mjs'
import { failedBranchChecks, greenBranchChecks, makeMivoEnv, makeMivoWorld, seedMivoItem, MIVO, MIVO_CHECKS, MIVO_HEAD, MIVO_MAIN } from './helpers/fake-mivo.mjs'

const DAY = 24 * 60 * 60 * 1000
const tick = (env, now = Date.now()) => runTick({ ...env, now })
const item = (env, n = 1) => env.store.loadQueue().items.find((it) => it.number === n)
const enqueues = (env) => env.fake.calls.filter((c) => c.path === '/graphql' && c.body.query.includes('enqueuePullRequest'))
const directMerges = (env) => env.fake.calls.filter((c) => /\/pulls\/\d+\/merge$/.test(c.path))
const updateBranches = (env) => env.fake.calls.filter((c) => /\/pulls\/\d+\/update-branch$/.test(c.path))
const noQueue = (overrides = {}) => makeMivoWorld({ mergeQueue: null, ...overrides })
// GitHub 要求先同步：开了 strict 的分支上落后的 PR 是 BEHIND
const asBehind = (world) => {
  world.prs[1].gql.mergeStateStatus = 'BEHIND'
  return world
}

function withPr(n, patch) {
  const world = makeMivoWorld()
  Object.assign(world.prs[n].rest, patch.rest ?? {})
  Object.assign(world.prs[n].gql, patch.gql ?? {})
  return world
}

const cases = [
  ['作者不是 PraiseZhu 也不是 praise-qa[bot]', withPr(1, { rest: { user: { login: 'someone' } } }), /author: 期望 PraiseZhu 或 praise-qa\[bot\] 或 huangkexin-commits 或 shaoshenze-rgb 或 zhanxinyi-lab，实际 someone/],
  ['Draft', withPr(1, { rest: { draft: true } }), /not_draft/],
  ['base 不是 main', withPr(1, { rest: { base: { ref: 'integration/x' } } }), /base: 期望 main，实际 integration\/x/],
  ['必需检查有一项失败', makeMivoWorld({ checks: makeMivoWorld().checks.map((c) => (c.name === 'verify' ? { ...c, conclusion: 'failure' } : c)) }), /verify=failure/],
  ['review-pr 不是 integration 15368 写的', makeMivoWorld({ checks: makeMivoWorld().checks.map((c) => (c.name === 'review-pr' ? { ...c, app: { id: 999 } } : c)) }), /review-pr: 写入方不是 integration 15368/],
  ['有未解决讨论', makeMivoWorld({ threads: [{ isResolved: false }] }), /未解决讨论 1 条/],
  ['App 看到的 mergeStateStatus 不是 CLEAN', withPr(1, { gql: { mergeStateStatus: 'BLOCKED' } }), /merge_state: BLOCKED/],
]
for (const [name, world, reason] of cases) {
  test(`SC1 门禁单项不满足不入队：${name}`, async () => {
    const env = await makeMivoEnv({ world })
    seedMivoItem(env.store)
    await tick(env)
    assert.equal(enqueues(env).length, 0)
    assert.match(item(env).reason, reason)
  })
}

test('SC1 授权过期不入队', async () => {
  const env = await makeMivoEnv()
  seedMivoItem(env.store, 1, { authorizedAt: new Date(Date.now() - 7 * DAY - 60_000).toISOString() })
  await tick(env)
  assert.equal(item(env).status, 'expired')
  assert.equal(enqueues(env).length, 0)
})

for (const [name, world, reason] of [
  ['main 当前 head 的 CI 被取消', noQueue({ mainRuns: { [MIVO_MAIN]: { status: 'completed', conclusion: 'cancelled' } } }), /main_ci_not_success: aaaaaaaa completed\/cancelled/],
  ['main 当前 head 的 CI 还在跑', noQueue({ mainRuns: { [MIVO_MAIN]: { status: 'in_progress', conclusion: null } } }), /main_ci_not_success: aaaaaaaa in_progress\/null/],
  ['main 刚有新提交、还没有 CI run（旧提交的 success 不算）', noQueue({ mainSha: 'b'.repeat(40) }), /main_ci_not_success: bbbbbbbb no_run/],
]) {
  test(`#14 SC4 车道暂停、不合并也不追 main：${name}`, async () => {
    const env = await makeMivoEnv({ world })
    seedMivoItem(env.store)
    const { events } = await tick(env)
    assert.deepEqual(env.fake.writes(), [])
    assert.match(env.store.loadLanes()[MIVO].paused, reason)
    assert.ok(events.some((e) => e.type === 'lane_paused'))
    assert.equal(env.store.loadLanes()[MIVO].frozen, undefined)
  })
}

test('#57 SC1 main 的 CI 整体仍红、各项最新结果全绿：恢复车道并入队', async () => {
  const env = await makeMivoEnv()
  seedMivoItem(env.store)
  env.world.mainRuns[MIVO_MAIN] = { status: 'completed', conclusion: 'failure' }
  env.world.branchChecks[MIVO_MAIN] = failedBranchChecks()
  await tick(env)
  assert.equal(enqueues(env).length, 0)
  env.world.branchChecks[MIVO_MAIN] = greenBranchChecks()
  const { events } = await tick(env)
  assert.equal(enqueues(env).length, 1)
  assert.ok(events.some(({ type }) => type === 'lane_resumed'))
  assert.equal(events.some(({ type }) => type === 'main_ci_red'), false)
})

for (const [status, conclusion, expected] of [
  ['completed', 'failure', 'failure'],
  ['completed', 'cancelled', 'cancelled'],
  ['completed', 'timed_out', 'timed_out'],
  ['in_progress', null, 'in_progress'],
]) {
  test(`#57 SC2 main 的 CI 整体失败、最新检查为 ${expected}：暂停并点名`, async () => {
    const env = await makeMivoEnv()
    seedMivoItem(env.store)
    env.world.mainRuns[MIVO_MAIN] = { status: 'completed', conclusion: 'failure' }
    env.world.branchChecks[MIVO_MAIN].push({ ...greenBranchChecks()[2], id: 906, status, conclusion })
    await tick(env)
    assert.deepEqual(env.fake.writes(), [])
    assert.equal(env.store.loadLanes()[MIVO].paused, `main_checks_not_green: aaaaaaaa Analyze (python)=${expected}`)
  })
}

test('SC2（#14 SC5）main 开着队列、全部满足：只发一次 enqueuePullRequest，expectedHeadOid 等于 head；没有任何直接合并请求', async () => {
  const env = await makeMivoEnv()
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(enqueues(env).length, 1)
  assert.deepEqual(enqueues(env)[0].body.variables, { id: 'PR_1', oid: MIVO_HEAD })
  await tick(env) // 已在队列里：不重复入队
  assert.equal(enqueues(env).length, 1)
  assert.match(item(env).reason, /in_merge_queue: QUEUED/)
  assert.equal(directMerges(env).length, 0)
})

test('SC3 规则集被改松（少了 review-pr）：冻结车道，reason 为 required_checks_weakened，不入队', async () => {
  const world = makeMivoWorld()
  world.rules[0].parameters.required_status_checks = world.rules[0].parameters.required_status_checks.filter((c) => c.context !== 'review-pr')
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  await tick(env)
  assert.match(env.store.loadLanes()[MIVO].frozen.reason, /required_checks_weakened: 缺少 review-pr/)
  assert.equal(enqueues(env).length, 0)
})

test('SC3 必需检查的 integration 被换掉也算改松', async () => {
  const world = makeMivoWorld()
  world.rules[0].parameters.required_status_checks = MIVO_CHECKS.map((context) => ({ context, integration_id: context === 'verify' ? null : 15368 }))
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  await tick(env)
  assert.match(env.store.loadLanes()[MIVO].frozen.reason, /integration 不是 15368: verify/)
})

test('SC4 依赖：A 已入队未合入时 B 不入队；A 合入后下一轮 B 才入队', async () => {
  const env = await makeMivoEnv()
  seedMivoItem(env.store, 1)
  seedMivoItem(env.store, 2, { after: [`${MIVO}#1`] })
  await tick(env)
  assert.deepEqual(enqueues(env).map((c) => c.body.variables.id), ['PR_1'])
  await tick(env)
  assert.equal(enqueues(env).length, 1)

  Object.assign(env.world.prs[1].rest, { merged: true, state: 'closed' })
  await tick(env)
  assert.equal(item(env, 1).status, 'merged')
  await tick(env)
  assert.deepEqual(enqueues(env).map((c) => c.body.variables.id), ['PR_1', 'PR_2'])
})

test('SC4、SC5 A 被移出队列：A 变成 dequeued、不再入队，B 变成 blocked_by_dependency', async () => {
  const env = await makeMivoEnv()
  seedMivoItem(env.store, 1)
  seedMivoItem(env.store, 2, { after: [`${MIVO}#1`] })
  await tick(env)
  env.world.prs[1].gql.mergeQueueEntry = null // 组合 CI 失败，被队列踢出
  const { events } = await tick(env)
  assert.equal(item(env, 1).status, 'dequeued')
  assert.ok(events.some((e) => e.type === 'dequeued'))
  await tick(env)
  assert.equal(item(env, 2).status, 'blocked_by_dependency')
  assert.equal(enqueues(env).length, 1)
})

test('SC6 影子模式：只记录 would_enqueue，写请求（含 GraphQL mutation）数为 0', async () => {
  const env = await makeMivoEnv({ shadow: true })
  seedMivoItem(env.store)
  const { events } = await tick(env)
  assert.deepEqual(events.map((e) => e.type), ['would_enqueue'])
  assert.deepEqual(env.fake.writes(), [])
})

test('SC7 占位实现已删除；车道注册表能加载 mivo 车道', async () => {
  const lanesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lanes')
  assert.equal(existsSync(join(lanesDir, 'mivo-stub.mjs')), false)
  const env = await makeMivoEnv()
  assert.ok(env.lanes.get('mivo').beforeItems)
})

test('#14 SC1 没开队列、门禁全过、不落后 main：只发一次直接合并，sha 锁定 head、squash；没有 enqueue', async () => {
  const env = await makeMivoEnv({ world: noQueue() })
  seedMivoItem(env.store)
  const { events } = await tick(env)
  assert.equal(directMerges(env).length, 1)
  assert.deepEqual(directMerges(env)[0].body, { sha: MIVO_HEAD, merge_method: 'squash' })
  assert.equal(enqueues(env).length, 0)
  assert.equal(item(env).status, 'merged')
  assert.ok(events.some((e) => e.type === 'merged' && e.mergeSha === 'f'.repeat(40)))
})

test('#14 SC1 一轮只合一个：A 合入后本轮车道停下，B 留到下一轮', async () => {
  const env = await makeMivoEnv({ world: noQueue() })
  seedMivoItem(env.store, 1)
  seedMivoItem(env.store, 2)
  await tick(env)
  assert.equal(directMerges(env).length, 1)
  assert.equal(item(env, 2).status, 'queued')
})

test('#26 SC1 落后 main 但 GitHub 判定 CLEAN：直接合并，sha 锁定当前 head；不发 update-branch，也不读落后数', async () => {
  const env = await makeMivoEnv({ world: noQueue({ behindBy: 3 }) })
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(updateBranches(env).length, 0)
  assert.deepEqual(directMerges(env).map((c) => c.body), [{ sha: MIVO_HEAD, merge_method: 'squash' }])
  assert.equal(item(env).status, 'merged')
  assert.equal(env.fake.calls.filter((c) => c.path.includes('/compare/')).length, 0)
  // 合并后兜底照旧：父提交是检查时的 main，不冻结
  assert.equal(env.store.loadLanes()[MIVO]?.frozen, undefined)
})

test('#14 SC2（#26 SC2）BEHIND 且落后 main：不合并，update-branch 锁 expected_head_sha；新 head 检查没重新通过前不合', async () => {
  const env = await makeMivoEnv({ world: asBehind(noQueue({ behindBy: 3 })) })
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(directMerges(env).length, 0)
  assert.equal(updateBranches(env).length, 1)
  assert.deepEqual(updateBranches(env)[0].body, { expected_head_sha: MIVO_HEAD })
  assert.match(item(env).reason, /update_branch_requested \| up_to_date: 落后 main 3 个提交/)

  // 追完 main：head 换了、不再落后，但新 head 上 CI 和审查机还在跑
  const newHead = 'e'.repeat(40)
  env.world.prs[1].rest.head = { sha: newHead }
  env.world.prs[1].gql.mergeStateStatus = 'CLEAN'
  env.world.behindBy = 0
  env.world.checks = env.world.checks.map((c) => (c.name === 'review-pr' || c.name === 'verify' ? { ...c, status: 'in_progress', conclusion: null } : c))
  await tick(env)
  assert.equal(directMerges(env).length, 0)
  assert.match(item(env).reason, /required_checks: verify=.*review-pr=/)

  env.world.checks = makeMivoWorld().checks
  await tick(env)
  assert.equal(directMerges(env).length, 1)
  assert.deepEqual(directMerges(env)[0].body, { sha: newHead, merge_method: 'squash' })
})

for (const status of [405, 409, 422]) {
  test(`#14 SC3 GitHub 拒绝合并（${status}）：记 merge_refused，条目保持待处理，本轮停下`, async () => {
    const env = await makeMivoEnv({ world: noQueue({ mergeResponse: status }) })
    seedMivoItem(env.store, 1)
    seedMivoItem(env.store, 2)
    const { events } = await tick(env)
    assert.ok(events.some((e) => e.type === 'merge_refused'))
    assert.equal(item(env).status, 'queued')
    assert.match(item(env).reason, /merge_refused/)
    assert.equal(directMerges(env).length, 1)
  })
}

for (const [name, world, type] of [
  ['不落后 main → would_merge', noQueue(), 'would_merge'],
  ['落后 main 但 CLEAN → would_merge', noQueue({ behindBy: 2 }), 'would_merge'],
  ['BEHIND 且落后 main → would_update_branch', asBehind(noQueue({ behindBy: 2 })), 'would_update_branch'],
]) {
  test(`#14 SC6 影子模式没开队列：${name}，写请求数为 0`, async () => {
    const env = await makeMivoEnv({ world, shadow: true })
    seedMivoItem(env.store)
    const { events } = await tick(env)
    assert.deepEqual(events.map((e) => e.type), [type])
    assert.deepEqual(env.fake.writes(), [])
  })
}

test('#14 BEHIND 时落后判断对着钉住的 main 提交比，不对着会移动的分支名', async () => {
  const env = await makeMivoEnv({ world: asBehind(noQueue({ behindBy: 1 })) })
  seedMivoItem(env.store)
  await tick(env)
  const compares = env.fake.calls.filter((c) => c.path.includes('/compare/'))
  assert.deepEqual(compares.map((c) => c.path), [`/repos/${MIVO}/compare/${MIVO_MAIN}...${MIVO_HEAD}`])
})

test('#14 检查到合并之间 main 被别人推进：照记 merged，同时冻结车道，下一轮不再合', async () => {
  const env = await makeMivoEnv({ world: noQueue({ mergeParent: 'c'.repeat(40) }) })
  seedMivoItem(env.store, 1)
  seedMivoItem(env.store, 2)
  const { events } = await tick(env)
  assert.equal(item(env, 1).status, 'merged')
  assert.ok(events.some((e) => e.type === 'merged'))
  assert.match(env.store.loadLanes()[MIVO].frozen.reason, /merged_on_moved_main: #1 合并时 main 已不是检查时的 aaaaaaaa（合并提交的父提交 cccccccc）/)
  assert.ok(events.some((e) => e.type === 'lane_frozen'))
  await tick(env)
  assert.equal(directMerges(env).length, 1)
  assert.equal(item(env, 2).status, 'queued')
})

test('#14 合并提交的父提交就是检查时的 main：不冻结', async () => {
  const env = await makeMivoEnv({ world: noQueue() })
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(item(env).status, 'merged')
  assert.equal(env.store.loadLanes()[MIVO]?.frozen, undefined)
})

test('#14 合并成功但读不到合并提交：照记 merged，冻结车道（merge_parent_unverified），不抛错', async () => {
  const env = await makeMivoEnv({ world: noQueue({ commitReadFails: true }) })
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(item(env).status, 'merged')
  assert.match(env.store.loadLanes()[MIVO].frozen.reason, /merge_parent_unverified: #1 已合入 ffffffff/)
})

test('#14 落后判断用 beforeItems 已确认 CI 的 main 提交：一轮只读一次 main', async () => {
  const env = await makeMivoEnv({ world: noQueue() })
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(env.fake.calls.filter((c) => c.path === `/repos/${MIVO}/branches/main`).length, 1)
  assert.equal(directMerges(env).length, 1)
})

test('#14 App 看到 BEHIND 且确实落后：走 update-branch，不当成门禁失败', async () => {
  const world = noQueue({ behindBy: 2 })
  world.prs[1].gql.mergeStateStatus = 'BEHIND'
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(updateBranches(env).length, 1)
  assert.equal(directMerges(env).length, 0)
})

test('#14 App 看到 BEHIND 但对钉住的 main 不落后（main 在本轮检查后又前进）：不合不追，下一轮重判', async () => {
  const world = noQueue()
  world.prs[1].gql.mergeStateStatus = 'BEHIND'
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  await tick(env)
  assert.deepEqual(env.fake.writes(), [])
  assert.match(item(env).reason, /merge_state: BEHIND（main 已越过本轮检查的 aaaaaaaa）/)
})

test('#14 合并请求结果不确定（502）：冻结车道（merge_result_unknown），不抛错，条目保持待处理', async () => {
  const env = await makeMivoEnv({ world: noQueue({ mergeResponse: 502 }) })
  seedMivoItem(env.store)
  const { events } = await tick(env)
  assert.equal(item(env).status, 'queued')
  assert.match(env.store.loadLanes()[MIVO].frozen.reason, /merge_result_unknown: #1/)
  assert.ok(events.some((e) => e.type === 'lane_frozen'))
})

test('#14 队列里的 PR 已被别人合并：记 merged 后本轮停下，不拿旧 main 去合下一个', async () => {
  const env = await makeMivoEnv({ world: noQueue() })
  seedMivoItem(env.store, 1)
  seedMivoItem(env.store, 2)
  Object.assign(env.world.prs[1].rest, { merged: true, state: 'closed' })
  await tick(env)
  assert.equal(item(env, 1).status, 'merged')
  assert.equal(directMerges(env).length, 0)
  assert.equal(item(env, 2).status, 'queued')
})

// #70 SC2 -----------------------------------------------------------------------------------------
test('#70 SC2 isRecoverableMergeRefusal：只把必需检查未提供 / 排队 / 进行中判可恢复，混入其他规则拒绝或失败一律不判可恢复', () => {
  for (const msg of [
    'Required status check "mivo-verify" is expected.',
    'Required status check mivo-verify is expected',
    'Required status check review-pr (integration) is expected',
    'Required status check "ci.yml" is expected.',
    'Required status checks "lint + tsc", "mivo-verify", and "review-pr" are expected.',
    'Required status checks "mivo-verify" and "review-pr" are expected.',
    'Required status check "mivo-verify" is queued.',
    'Required status check "mivo-verify" is in progress.',
    'Required status check "mivo-verify" is in_progress.',
    'Required status check "mivo-verify" is pending.',
    'Required status check "mivo-verify" has not been reported.',
    '2 of 3 required status checks are expected.',
    'Waiting for status to be reported.',
    'Repository rule violations found；Required status check "mivo-verify" is expected.',
    'Repository rule violations found: Required status check "mivo-verify" is expected.',
    'GH006: Protected branch update failed for refs/heads/main.；Required status check "mivo-verify" is queued.',
  ]) assert.equal(isRecoverableMergeRefusal(msg), true, msg)

  for (const msg of [
    '',
    'Pull Request is not mergeable',
    'Review threads must be resolved',
    'Required approving review is missing',
    'Code quality warnings must be resolved',
    'CodeQL alerts are blocking this pull request',
    'Required status check "mivo-verify" is failing.',
    'Required status check "mivo-verify" failed.',
    'Resource not accessible by integration',
    'Repository rule violations found',
    'Repository rule violations found: ',
    'Repository rule violations found；Required status check "mivo-verify" is expected.；Review threads must be resolved',
    'Required status check "mivo-verify" is expected. Review threads must be resolved.',
    'Required status check "ci" failed, "mivo-verify" is expected.',
    'Required status check "ci" is failing and "mivo-verify" is expected.',
    'Required status check "ci" failed, review threads must be resolved, "mivo-verify" is pending.',
    'Required status check "a" failed and required status check "b" has not completed.',
    'Required status check ci failed and mivo-verify is expected.',
  ]) assert.equal(isRecoverableMergeRefusal(msg), false, msg)

  // ReDoS 线性耗时守卫：超长空白/长 token/多引号异常文案不能出现指数或立方级回溯
  for (const adversarial of [
    `Required status check ${' '.repeat(5000)}is failing`,
    `Required status check ${'word '.repeat(5000)}is failing`,
    `Required status checks ${'"a", '.repeat(2000)}is failing`,
  ]) {
    const start = performance.now()
    assert.equal(isRecoverableMergeRefusal(adversarial), false)
    assert.ok(performance.now() - start < 50, 'isRecoverableMergeRefusal 回溯耗时过高')
  }
})

const approvalMivoEnv = async (worldOverrides = {}) => {
  const world = noQueue({ permissions: { PraiseZhu: { permission: 'admin' } }, ...worldOverrides })
  const env = await makeMivoEnv({ world })
  env.policy.repos[MIVO].mivoRequireNonAdminApproval = true
  return env
}

for (const [label, status, mergeError, mergeResult] of [
  ['405 必需检查 expected', 405, { message: 'Required status check "mivo-verify" is expected.' }, null],
  ['405 必需检查无引号 expected', 405, { message: 'Required status check mivo-verify is expected' }, null],
  ['405 检查排队中 queued', 405, { message: 'Required status check "mivo-verify" is queued.' }, null],
  ['422 检查进行中 in progress', 422, { message: 'Repository rule violations found', errors: [{ message: 'Required status check "mivo-verify" is in progress.' }] }, null],
  ['403 规则集包裹 expected', 403, { message: 'Resource blocked', errors: [{ message: 'Required status check "mivo-verify" is expected.' }] }, null],
  ['200 merged=false 检查 pending', 200, null, { merged: false, message: 'Required status check "mivo-verify" is pending.' }],
]) {
  test(`#70 SC2 可恢复拒合（${label}）：不进 merge_blocked、同原因仅首次叫醒，下一轮检查通过后正常合入`, async () => {
    const env = await approvalMivoEnv({ mergeResponse: status, ...(mergeError ? { mergeError } : {}), ...(mergeResult ? { mergeResult } : {}) })
    seedMivoItem(env.store, 1)
    const first = await tick(env)
    assert.equal(item(env).status, 'queued')
    assert.equal(item(env).mergeBlocked, undefined)
    assert.match(item(env).reason, /^merge_retryable: /)
    assert.ok(toEventLines(first.events).some((line) => JSON.parse(line).type === 'merge_retryable'))
    assert.ok(!first.events.some((e) => e.type === 'merge_blocked'))

    // 同一 head 同一原因再次遇到：仍不进 merge_blocked，日志记 merge_retryable_waiting，不重复叫醒伙伴
    const second = await tick(env)
    assert.equal(item(env).status, 'queued')
    assert.equal(item(env).mergeBlocked, undefined)
    assert.ok(second.events.some((e) => e.type === 'merge_retryable_waiting'))
    assert.deepEqual(toEventLines(second.events), [])

    // 下一轮检查就绪、GitHub 允许合并：直接合入
    env.world.mergeResponse = 200
    delete env.world.mergeError
    delete env.world.mergeResult
    const third = await tick(env)
    assert.equal(item(env).status, 'merged')
    assert.equal(item(env).retryableMergeNotice, undefined)
    assert.ok(third.events.some((e) => e.type === 'merged'))
    assert.equal(directMerges(env).length, 3)
  })
}

test('#70 SC2 非可恢复拒合保持改前行为：冲突（405）仍落 merge_blocked，权限错误（403）仍按未知结果冻结车道', async () => {
  const conflict = await approvalMivoEnv({ mergeResponse: 405, mergeError: { message: 'Pull Request is not mergeable' } })
  seedMivoItem(conflict.store, 1)
  const conflictRes = await tick(conflict)
  assert.equal(item(conflict).status, 'merge_blocked')
  assert.equal(item(conflict).mergeBlocked?.head, MIVO_HEAD)
  assert.ok(conflictRes.events.some((e) => e.type === 'merge_blocked'))

  const perm = await approvalMivoEnv({ mergeResponse: 403, mergeError: { message: 'Resource not accessible by integration' } })
  seedMivoItem(perm.store, 1)
  const permRes = await tick(perm)
  assert.equal(item(perm).status, 'queued')
  assert.ok(perm.store.loadLanes()[MIVO].frozen)
  assert.ok(permRes.events.some((e) => e.type === 'lane_frozen'))
})

test('#70 SC2 复合拒绝混入非可恢复原因（expected + 未解决讨论）：不判可恢复，仍落 merge_blocked', async () => {
  const env = await approvalMivoEnv({
    mergeResponse: 422,
    mergeError: {
      message: 'Repository rule violations found',
      errors: [{ message: 'Required status check "mivo-verify" is expected.' }, { message: 'Review threads must be resolved' }],
    },
  })
  seedMivoItem(env.store, 1)
  const res = await tick(env)
  assert.equal(item(env).status, 'merge_blocked')
  assert.equal(item(env).mergeBlocked?.head, MIVO_HEAD)
  assert.ok(res.events.some((e) => e.type === 'merge_blocked'))
})

test('#70 SC2 PR #1 遇可恢复拒合时不饿死同仓后续无依赖 PR #2；有依赖的 PR #3 仍等待', async () => {
  const env = await approvalMivoEnv()
  seedMivoItem(env.store, 1)
  seedMivoItem(env.store, 2)
  const q = env.store.loadQueue()
  q.items.push({ ...q.items[0], id: `${MIVO}#3`, number: 3, after: [`${MIVO}#1`] })
  env.store.saveQueue(q)
  env.world.prs[3] = structuredClone(env.world.prs[1])
  env.world.prs[3].rest.number = 3

  let blockPr1 = true
  const original = env.client.request
  env.client.request = async (...args) => {
    if (blockPr1 && args[0] === 'PUT' && args[1] === `/repos/${MIVO}/pulls/1/merge`) {
      throw new GitHubError('PUT', args[1], 405, 'Required status check "mivo-verify" is expected.')
    }
    return original(...args)
  }

  // 第 1 轮：#1 遇可恢复拒合留在 queued，不挡无依赖的 #2 合入（#2 合入后本轮车道停下）
  const r1 = await tick(env)
  assert.equal(item(env, 1).status, 'queued')
  assert.match(item(env, 1).reason, /^merge_retryable: /)
  assert.equal(item(env, 2).status, 'merged')
  assert.equal(item(env, 3).status, 'queued')
  assert.ok(r1.events.some((e) => e.type === 'merge_retryable' && e.pr === 1))
  assert.ok(r1.events.some((e) => e.type === 'merged' && e.pr === 2))

  // 第 2 轮：#1 仍遇可恢复拒合，只记等待日志；#3 因依赖 #1 仍留在 queued（原因更新为等依赖合入）
  const r2 = await tick(env)
  assert.equal(item(env, 1).status, 'queued')
  assert.equal(item(env, 3).status, 'queued')
  assert.match(item(env, 3).reason, /等依赖合入/)
  assert.ok(r2.events.some((e) => e.type === 'merge_retryable_waiting' && e.pr === 1))

  // 第 3 轮：#1 检查就绪后合入；第 4 轮：依赖已满足，#3 合入
  blockPr1 = false
  await tick(env)
  assert.equal(item(env, 1).status, 'merged')
  assert.equal(item(env, 3).status, 'queued')
  await tick(env)
  assert.equal(item(env, 3).status, 'merged')
})
