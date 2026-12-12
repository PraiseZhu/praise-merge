import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { enqueueRequest } from '../src/enqueue.mjs'
import { createClient } from '../src/github.mjs'
import { createStore } from '../src/queue.mjs'
import { toEventLines } from '../src/events.mjs'
import { toPauseReminderText } from '../src/feishu.mjs'
import { PAUSE_REMIND_MS, PAUSE_REMINDER_TYPE } from '../src/pause-notice.mjs'
import { selectRepoPolicy, toPolicy } from '../src/policy.mjs'
import { SCHEMA } from '../src/request.mjs'
import { runTick } from '../src/tick.mjs'
import { loadLanes } from '../src/lanes/index.mjs'
import { makeTempDir } from './helpers/fake-github.mjs'
import { ACTIONS_APP, createFakeMivo, greenBranchChecks, labeledEvent, makeIntegrationWorld, makeMivoWorld, MIVO, MIVO_MAIN, MIVO_HEAD, MIVO_INT, MIVO_INT_SHA, PUSH_SUITE } from './helpers/fake-mivo.mjs'

const NEW_REPO = 'xindong/cindy-mivo-plugin'
const READY = 'mivo-review:merge-ready'
const APPROVAL = 'review:merge-ready'
const ACTIONS_BOT = 'github-actions[bot]'
const PRAISE_BUILD = 'praisebuild[bot]'
const PUSHED_AT = '2026-11-07T00:00:05Z'
const MEMBER = 'huangkexin-commits'
const CHECKS = ['mivo-policy', 'mivo-verify', 'review-pr']
const EXAMPLE = JSON.parse(readFileSync(new URL('../config/policy.example.json', import.meta.url), 'utf8'))
// 新仓示例名单只有 PraiseZhu（2026-12-08 用户定，同事以后再加）。非 admin 门禁的用例模拟「以后把同事加进新仓名单」。
const withNewRepoAuthors = (authors) => toPolicy({ ...EXAMPLE, repos: { ...EXAMPLE.repos, [NEW_REPO]: { ...EXAMPLE.repos[NEW_REPO], auto_intake: { ...EXAMPLE.repos[NEW_REPO].auto_intake, authors } } } })

async function fixture({ legacy = makeIntegrationWorld(), next = makeMivoWorld({ mergeQueue: null }) } = {}) {
  next.rules = [{ type: 'required_status_checks', parameters: { required_status_checks: CHECKS.map((context) => ({ context, integration_id: 15368 })) } }]
  next.checks = CHECKS.slice(1).map((name, index) => ({ id: index + 20, name, status: 'completed', conclusion: 'success', app: { id: 15368 }, head_sha: MIVO_HEAD }))
  next.statuses[MIVO_HEAD] = [{ id: 50, context: 'mivo-policy', state: 'success', creator: { login: ACTIONS_BOT } }]
  next.permissions = { PraiseZhu: { permission: 'admin', role_name: 'admin' }, [MEMBER]: { permission: 'write', role_name: 'write' } }
  next.activity = [{ after: MIVO_HEAD, timestamp: PUSHED_AT }]
  next.reviews = { 1: [{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: MIVO_HEAD, submitted_at: '2026-11-07T00:00:08Z' }] }
  const oldFake = createFakeMivo(legacy)
  const newFake = createFakeMivo(next, { repo: NEW_REPO, workflow: 'checks.yml' })
  const clients = new Map([[MIVO, oldFake], [NEW_REPO, newFake]].map(([repo, fake]) => [repo, createClient({ getToken: async () => 'test-installation-token', fetchImpl: fake.fetchImpl, shadow: false })]))
  return { legacy, next, oldFake, newFake, clientFor: (repo) => clients.get(repo), store: createStore(makeTempDir()), policy: toPolicy(EXAMPLE), lanes: await loadLanes() }
}

function request(env, pairs, extra = {}) {
  return enqueueRequest({ ...env, request: {
    schema: SCHEMA, session_id: 's1', authorized_at: new Date(env.now ?? Date.now()).toISOString(), authorization_text: '合并',
    ...extra,
    prs: pairs.map(([repo, number]) => ({ repo, number, head_sha_at_auth: MIVO_HEAD })),
  } })
}

test('#60 SC5 示例配置能通过校验且新老规则分开', () => {
  const { repos } = toPolicy(EXAMPLE)
  assert.deepEqual(repos[NEW_REPO].requiredChecks, CHECKS)
  assert.deepEqual(repos[NEW_REPO].autoIntake.authors, ['PraiseZhu'])
  assert.deepEqual(repos[MIVO].autoIntake.authors, ['praise-qa[bot]', 'PraiseZhu', MEMBER, 'shaoshenze-rgb', 'zhanxinyi-lab'])
  assert.equal(repos[NEW_REPO].autoIntake.label, READY)
  assert.deepEqual(repos[NEW_REPO].autoIntake.labelActors, [PRAISE_BUILD])
  assert.equal(repos[NEW_REPO].mivoRequireNonAdminApproval, true)
  assert.equal(repos[MIVO].mivoRequireNonAdminApproval, false)
  assert.deepEqual(repos[MIVO].autoIntake.labelActors, ['praisebuild[bot]', 'PraiseZhu'])
  assert.equal(repos[MIVO].mivoIntegration, true)
  assert.equal(repos[MIVO].mivoCiWorkflow, 'ci.yml')
  assert.equal(repos[NEW_REPO].mivoIntegration, true)
  assert.equal(repos[NEW_REPO].mivoIntegrationId, null)
  assert.equal(repos[NEW_REPO].mivoIntegrationMergeMethod, 'squash')
  assert.equal(repos[NEW_REPO].statusCreators.get('review-pr (integration)'), ACTIONS_BOT)
  assert.equal(repos[NEW_REPO].mivoCiWorkflow, 'checks.yml')
  assert.equal(repos[NEW_REPO].statusCreators.get('mivo-policy'), ACTIONS_BOT)
  for (const [overrides, error] of [
    [{ mivo_integration: null }, /mivo_integration/],
    [{ mivo_ci_workflow: '../checks.yml' }, /mivo_ci_workflow/],
    [{ mivo_require_non_admin_approval: 'false' }, /mivo_require_non_admin_approval/],
    [{ checks_status_creators: { unlisted: ACTIONS_BOT } }, /checks_status_creators.unlisted/],
    [{ auto_intake: { ...EXAMPLE.repos[NEW_REPO].auto_intake, base: ['main', 'integration/a/b'] } }, /auto_intake.base 应为 main 或 integration\/\*/,],
  ]) assert.throws(() => toPolicy({ repos: { [NEW_REPO]: { ...EXAMPLE.repos[NEW_REPO], ...overrides } } }), error)
})

test('#60 SC2-SC3、SC6 两仓同时接单、按各自检查和当前主分支 workflow 合并', async () => {
  const env = await fixture()
  env.next.prs[2].rest.base.ref = MIVO_INT
  const result = await request(env, [[MIVO, 1], [MIVO, 2], [NEW_REPO, 1], [NEW_REPO, 2]])
  assert.deepEqual(result.accepted, [`${MIVO}#1`, `${MIVO}#2`, `${NEW_REPO}#1`, `${NEW_REPO}#2`])
  assert.deepEqual(result.rejected, [])
  await runTick(env)
  assert.deepEqual(env.oldFake.writes().map((call) => [call.path, call.body.merge_method]), [[`/repos/${MIVO}/pulls/1/merge`, 'merge']])
  assert.deepEqual(env.newFake.writes().map((call) => [call.path, call.body.merge_method]), [[`/repos/${NEW_REPO}/pulls/1/merge`, 'squash']])
  assert.deepEqual(env.newFake.calls.filter((call) => call.path.includes('/actions/workflows/')).map(({ path, query }) => [path, query]), [
    [`/repos/${NEW_REPO}/actions/workflows/checks.yml/runs`, { branch: 'integration/x', event: 'push', head_sha: MIVO_INT_SHA, per_page: '1' }],
    [`/repos/${NEW_REPO}/actions/workflows/checks.yml/runs`, { branch: 'main', event: 'push', head_sha: MIVO_MAIN, per_page: '1' }],
  ])
  assert.ok(env.oldFake.calls.some((call) => call.path.endsWith('/ci.yml/runs') && call.query.branch === 'main' && call.query.head_sha === MIVO_MAIN && call.query.event === 'push'))
})

test('#76 新仓标明同步 main 的 PR 进入 integration/* 时用 merge commit，main 阶段 PR 仍用 squash', async () => {
  const env = await fixture()
  env.next.prs[1].rest.base = { ref: MIVO_INT }
  env.next.checks = env.next.checks.map((check) => check.name === 'review-pr' ? { ...check, name: 'review-pr (integration)' } : check)
  env.next.branchChecks[MIVO_HEAD] = env.next.checks
  env.next.statuses[MIVO_HEAD].push({ id: 61, context: 'review-pr (integration)', state: 'success', creator: { login: ACTIONS_BOT } })
  env.next.integrationRules = [{ type: 'required_status_checks', parameters: { required_status_checks: CHECKS.map((context) => ({ context: context === 'review-pr' ? 'review-pr (integration)' : context, integration_id: null })) } }]
  const requestWithMarker = {
    schema: SCHEMA,
    session_id: 's1',
    authorized_at: new Date().toISOString(),
    authorization_text: '同步 main 后合并',
    prs: [{ repo: NEW_REPO, number: 1, head_sha_at_auth: MIVO_HEAD, sync_main: true }],
  }
  const accepted = await enqueueRequest({ ...env, request: requestWithMarker })
  assert.deepEqual(accepted.accepted, [`${NEW_REPO}#1`])
  await runTick(env)
  assert.deepEqual(env.newFake.writes().map(({ body }) => body), [{ sha: MIVO_HEAD, merge_method: 'merge' }], env.store.loadQueue().items[0]?.reason)
})

test('#76 新仓 integration/* 子 PR 按 integration-protect 检查且不要求非管理员批准', async () => {
  const env = await fixture()
  const integrationHead = 'e'.repeat(40)
  env.next.prs[2].rest.base = { ref: MIVO_INT }
  env.next.prs[2].rest.head.sha = integrationHead
  env.next.branchChecks[integrationHead] = env.next.checks.map((check) => ({
    ...check,
    name: check.name === 'review-pr' ? 'review-pr (integration)' : check.name,
    head_sha: integrationHead,
  })).filter((check) => check.name !== 'review-pr (integration)')
  env.next.statuses[integrationHead] = [
    { id: 60, context: 'mivo-policy', state: 'success', creator: { login: ACTIONS_BOT } },
    { id: 61, context: 'review-pr (integration)', state: 'success', creator: { login: ACTIONS_BOT } },
  ]
  env.next.integrationRules = [{ type: 'required_status_checks', parameters: { required_status_checks: CHECKS.map((context) => ({ context: context === 'review-pr' ? 'review-pr (integration)' : context, integration_id: null })) } }]
  const accepted = await request(env, [[NEW_REPO, 2]])
  assert.deepEqual(accepted.accepted, [`${NEW_REPO}#2`])
  await runTick(env)
  assert.equal(env.store.loadQueue().items[0].status, 'merged', env.store.loadQueue().items[0].reason)
  assert.deepEqual(env.newFake.writes().map(({ body }) => body), [{ sha: integrationHead, merge_method: 'squash' }])
  assert.ok(env.newFake.calls.every(({ path }) => !path.includes('/collaborators/')))
})

test('#76 新仓 integration/* 没有分支头 push CI 时仍按 PR 检查合并', async () => {
  const env = await fixture()
  env.next.integration[MIVO_INT].runs = {}
  env.next.branchChecks[MIVO_INT_SHA] = []
  env.next.workflowRuns[MIVO_INT_SHA] = []
  env.next.integrationRules = [{ type: 'required_status_checks', parameters: { required_status_checks: CHECKS.map((context) => ({ context: context === 'review-pr' ? 'review-pr (integration)' : context, integration_id: null })) } }]
  env.next.checks = CHECKS.slice(0, 2).map((name, index) => ({ id: index + 20, name: name === 'review-pr' ? 'review-pr (integration)' : name, status: 'completed', conclusion: 'success', app: { id: 15368 }, head_sha: MIVO_HEAD }))
  env.next.statuses[MIVO_HEAD] = [{ id: 50, context: 'mivo-policy', state: 'success', creator: { login: ACTIONS_BOT } }, { id: 61, context: 'review-pr (integration)', state: 'success', creator: { login: ACTIONS_BOT } }]
  env.next.prs[2].rest.base = { ref: MIVO_INT }
  const accepted = await request(env, [[NEW_REPO, 2]])
  assert.deepEqual(accepted.accepted, [`${NEW_REPO}#2`])
  await runTick(env)
  assert.equal(env.store.loadQueue().items[0].status, 'merged', env.store.loadQueue().items[0].reason)
})

test('#60 SC2 旧仓缺自己的必需检查会冻结；新仓没有当前 main 的 push run 也不合', async () => {
  const env = await fixture()
  env.legacy.rules[0].parameters.required_status_checks.pop()
  env.next.mainRuns = { [MIVO_HEAD]: { status: 'completed', conclusion: 'success' } }
  await request(env, [[MIVO, 1], [NEW_REPO, 1]])
  await runTick(env)
  const lanes = env.store.loadLanes()
  assert.match(lanes[MIVO].frozen.reason, /缺少 review-pr/)
  assert.match(lanes[NEW_REPO].paused, /^main_ci_not_success: aaaaaaaa no_run$/)
  assert.deepEqual(env.oldFake.writes(), [])
  assert.deepEqual(env.newFake.writes(), [])
})

for (const [name, change, reason] of [
  ['同名检查运行不能替代提交状态', (next) => {
    next.checks.push({ ...next.checks[0], name: 'mivo-policy' })
    next.statuses[MIVO_HEAD] = []
  }, /mivo-policy=missing/],
  ['提交状态由不受信任的账号写入', (next) => { next.statuses[MIVO_HEAD][0].creator.login = 'someone' }, /mivo-policy: 提交状态写入方不是 github-actions\[bot\]/],
  ['审查检查由错误的 App 写入', (next) => { next.checks[1].app.id = 999 }, /review-pr: 写入方不是 integration 15368/],
]) test(`#60 SC2 新仓拒绝：${name}`, async () => {
  const env = await fixture()
  change(env.next)
  await request(env, [[NEW_REPO, 1]])
  await runTick(env)
  assert.match(env.store.loadQueue().items[0].reason, reason)
  assert.deepEqual(env.newFake.writes(), [])
})

test('#60 SC3、SC8 新仓自动接 main 和 integration/* 上由 PraiseBuild 打标签的 PR', async () => {
  const env = await fixture()
  for (const [number, base, labelActor] of [[1, 'main', PRAISE_BUILD], [2, MIVO_INT, PRAISE_BUILD], [3, 'main', ACTIONS_BOT], [4, 'main', 'PraiseZhu']]) {
    env.next.prs[number] ??= structuredClone(env.next.prs[1])
    const pr = env.next.prs[number]
    Object.assign(pr.rest, { number, base: { ref: base }, body: '合并顺序：无', labels: [{ name: READY }] })
    pr.events = [labeledEvent(READY, labelActor, number + 20)]
  }
  env.next.prs[1].gql.mergeStateStatus = 'BLOCKED'
  await runTick(env)
  assert.deepEqual(env.store.loadQueue().items.map(({ id, status }) => [id, status]), [[`${NEW_REPO}#1`, 'merged'], [`${NEW_REPO}#2`, 'queued']])
  assert.deepEqual(env.newFake.writes().map(({ body }) => body), [{ sha: MIVO_HEAD, merge_method: 'squash' }])
  assert.ok(env.newFake.calls.some(({ path }) => path === '/repos/' + NEW_REPO + '/collaborators/PraiseZhu/permission'))
  assert.ok(env.oldFake.calls.every(({ path }) => !path.includes('/collaborators/')))
  assert.ok(env.newFake.calls.some((call) => call.path.includes('integration%2F')))
  const list = env.newFake.calls.filter((call) => call.path.endsWith('/pulls'))
  assert.equal(list.length, 1)
  assert.equal(list[0].query.base, undefined)
})

function withReadyLabels(env, { login = MEMBER, approvalActor = ACTIONS_BOT, approvalEventId = 10, intakeEventId = 20 } = {}) {
  if (login !== 'PraiseZhu') env.policy = withNewRepoAuthors(['PraiseZhu', login])
  const pr = env.next.prs[1]
  Object.assign(pr.rest, { user: { login }, body: '合并顺序：无', head: { sha: MIVO_HEAD, ref: 'feature/test', repo: { full_name: NEW_REPO } }, labels: [{ name: READY }] })
  pr.events = [labeledEvent(READY, PRAISE_BUILD, intakeEventId)]
  if (approvalActor) {
    pr.rest.labels.push({ name: APPROVAL })
    pr.events.push(labeledEvent(APPROVAL, approvalActor, approvalEventId))
  }
  return pr
}

test('新仓按示例配置只自动接 PraiseZhu 的 PR：同事的 PR 标签齐全也不自动入队', async () => {
  const env = await fixture()
  withReadyLabels(env)
  env.policy = toPolicy(EXAMPLE)
  await runTick(env)
  assert.deepEqual(env.store.loadQueue().items, [])
  assert.deepEqual(env.newFake.writes(), [])
  env.next.prs[1].rest.user = { login: 'PraiseZhu' }
  await runTick(env)
  assert.equal(env.store.loadQueue().items[0].status, 'merged')
})

for (const [role, login, approvalActor] of [['admin', 'PraiseZhu', null], ['非 admin', MEMBER, ACTIONS_BOT]]) {
  test('#60 SC8 接单标签过时：' + role + ' 不入队，刷新后才合', async () => {
    const env = await fixture()
    const pr = withReadyLabels(env, { login, approvalActor, intakeEventId: 4 })
    const rejected = await runTick(env)
    assert.deepEqual(env.store.loadQueue().items, [])
    assert.deepEqual(env.newFake.writes(), [])
    assert.ok(rejected.events.some(({ type, reason }) => type === 'auto_intake_skipped' && /mivo-review:merge-ready.*未晚于当前提交/.test(reason)))
    pr.events.push(labeledEvent(READY, PRAISE_BUILD, 25))
    await runTick(env)
    assert.equal(env.store.loadQueue().items[0].status, 'merged')
  })

  test('#60 SC8 接单标签过时：' + role + ' 写入前重读推送活动并拦截', async () => {
    const env = await fixture()
    const pr = withReadyLabels(env, { login, approvalActor, approvalEventId: 30 })
    env.next.reviews[1][0].submitted_at = '2026-11-07T00:00:27Z'
    env.next.activity = () => [{ after: MIVO_HEAD, timestamp: pr.reads > 1 ? '2026-11-07T00:00:25Z' : PUSHED_AT }]
    await runTick(env)
    const [item] = env.store.loadQueue().items
    assert.match(item.reason, /pr_changed_before_write:.*mivo-review:merge-ready.*未晚于当前提交/)
    assert.deepEqual(env.newFake.writes(), [])
  })
}

test('#60 SC8 接单标签过时：已入队条目遇到新提交也不能沿用旧标签', async () => {
  const env = await fixture()
  withReadyLabels(env, { login: 'PraiseZhu', approvalActor: null, intakeEventId: 20 })
  await runTick({ ...env, shadow: true })
  const nextHead = 'e'.repeat(40)
  env.next.prs[1].rest.head.sha = nextHead
  env.next.statuses[nextHead] = env.next.statuses[MIVO_HEAD]
  env.next.checks.forEach((check) => { check.head_sha = nextHead })
  env.next.activity = [{ after: nextHead, timestamp: '2026-11-07T00:00:25Z' }]
  await runTick(env)
  assert.match(env.store.loadQueue().items[0].reason, /^auto_intake_label_head:.*未晚于当前提交/)
  assert.deepEqual(env.newFake.writes(), [])
})

test('#60 SC8 接单标签过时：查不到推送时间不接单并报告原因', async () => {
  const env = await fixture()
  withReadyLabels(env, { login: 'PraiseZhu', approvalActor: null })
  env.next.activity = []
  const result = await runTick(env)
  assert.deepEqual(env.store.loadQueue().items, [])
  assert.deepEqual(env.newFake.writes(), [])
  assert.ok(toEventLines(result.events).some((line) => /auto_intake_failed.*读不到.*推送时间/.test(line)))
})

for (const [label, options, reason] of [
  ['当前提交获批', {}, null],
  ['没批准', { approvalActor: null }, /缺少 review:merge-ready/],
  ['旧提交上的批准标签', { approvalEventId: 4 }, /未晚于当前提交/],
  ['同一秒不能证明在提交之后', { approvalEventId: 5 }, /未晚于当前提交/],
  ['批准标签来源不对', { approvalActor: PRAISE_BUILD }, /期望 github-actions\[bot\]/],
]) test('#60 SC8 非 admin：' + label, async () => {
  const env = await fixture()
  withReadyLabels(env, options)
  await runTick(env)
  const [item] = env.store.loadQueue().items
  if (reason) {
    assert.match(item.reason, reason)
    assert.deepEqual(env.newFake.writes(), [])
  } else {
    assert.equal(item.status, 'merged')
    assert.equal(env.newFake.writes().length, 1)
  }
})

test('#60 SC8 手动接单不绕过批准，写入前撤销批准也不合', async () => {
  const env = await fixture()
  const pr = withReadyLabels(env)
  await request(env, [[NEW_REPO, 1]])
  pr.reads = 0
  pr.restOnReread = { labels: [{ name: READY }] }
  await runTick(env)
  assert.match(env.store.loadQueue().items[0].reason, /缺少 review:merge-ready/)
  assert.deepEqual(env.newFake.writes(), [])
})

test('#60 SC8 只有新仓标签但批准属于旧提交，仍然不能合', async () => {
  const env = await fixture()
  withReadyLabels(env)
  env.next.reviews[1][0].commit_id = MIVO_MAIN
  await runTick(env)
  assert.match(env.store.loadQueue().items[0].reason, /没有对应的当前提交批准/)
  assert.deepEqual(env.newFake.writes(), [])
})

test('#60 SC8 admin 仍要三项检查通过且没有未解决讨论', async () => {
  const env = await fixture()
  const pr = withReadyLabels(env, { login: 'PraiseZhu', approvalActor: null })
  pr.gql.mergeStateStatus = 'BLOCKED'
  env.next.checks[0].conclusion = 'failure'
  env.next.threads = [{ isResolved: false }]
  await runTick(env)
  assert.match(env.store.loadQueue().items[0].reason, /required_checks: mivo-verify=failure.*threads_resolved/)
  assert.deepEqual(env.newFake.writes(), [])
})

for (const permission of [403, 404, { permission: 'unknown', role_name: 'admin' }]) test('#60 SC10 权限未知时不免批准：' + JSON.stringify(permission), async () => {
  const env = await fixture()
  withReadyLabels(env, { login: 'PraiseZhu', approvalActor: null })
  env.next.permissions.PraiseZhu = permission
  const first = await runTick(env)
  assert.match(env.store.loadQueue().items[0].reason, /读不到.*按非 admin.*缺少 review:merge-ready/)
  assert.ok(toEventLines(first.events).some((line) => line.includes('读不到') && line.includes('按非 admin')))
  assert.deepEqual(env.newFake.writes(), [])
  withReadyLabels(env, { login: 'PraiseZhu' })
  const second = await runTick(env)
  assert.equal(env.store.loadQueue().items[0].status, 'merged')
  assert.ok(!toEventLines(second.events).some((line) => line.includes('按非 admin')))
})

for (const [status, message] of [
  [405, 'Review threads must be resolved'],
  [422, 'Code quality warnings must be resolved'],
  [403, 'CodeQL alerts are blocking this pull request'],
  [200, 'Required approving review is missing'],
]) test('#60 SC9 拒绝后记下原因为阻塞，同一提交不重试：' + message, async () => {
  const env = await fixture()
  const pr = withReadyLabels(env, { login: 'PraiseZhu', approvalActor: null })
  env.next.mergeResponse = status
  env.next.mergeError = status === 403 ? { message: 'Resource blocked', errors: [{ message }] } : { message }
  if (status === 200) env.next.mergeResult = { merged: false, message }
  const first = await runTick(env)
  assert.ok(toEventLines(first.events).some((line) => line.includes('merge_blocked') && line.includes(message)))
  assert.equal(env.store.loadQueue().items[0].status, 'merge_blocked')
  assert.match(env.store.loadQueue().items[0].reason, /merge_blocked/)
  const second = await runTick(env)
  assert.equal(env.newFake.writes().length, 1)
  assert.ok(!toEventLines(second.events).some((line) => line.includes('merge_blocked')))
  const nextHead = 'e'.repeat(40)
  pr.rest.head.sha = nextHead
  env.next.activity = [{ after: nextHead, timestamp: '2026-11-07T00:00:25Z' }]
  pr.events.push(labeledEvent(READY, PRAISE_BUILD, 30))
  env.next.statuses[nextHead] = env.next.statuses[MIVO_HEAD]
  env.next.checks.forEach((check) => { check.head_sha = nextHead })
  env.next.mergeResponse = 200
  delete env.next.mergeResult
  await runTick(env)
  assert.deepEqual(env.newFake.writes().map(({ body }) => body.sha), [MIVO_HEAD, nextHead])
  assert.equal(env.store.loadQueue().items[0].status, 'merged')
})

test('#60 SC9 并发 head 变化的 409 不是规则拒绝', async () => {
  const env = await fixture()
  withReadyLabels(env, { login: 'PraiseZhu', approvalActor: null })
  env.next.mergeResponse = 409
  const result = await runTick(env)
  assert.ok(toEventLines(result.events).some((line) => line.includes('merge_refused')))
  assert.equal(env.store.loadQueue().items[0].mergeBlocked, undefined)
  env.next.mergeResponse = 200
  await runTick(env)
  assert.equal(env.store.loadQueue().items[0].status, 'merged')
})

test('#60 SC9 授权过期也不会自动重试同一被拒提交', async () => {
  const env = await fixture()
  withReadyLabels(env, { login: 'PraiseZhu', approvalActor: null })
  env.next.mergeResponse = 405
  await runTick(env)
  const expiredAt = Date.now() + 8 * 86400_000
  await runTick({ ...env, now: expiredAt })
  assert.equal(env.store.loadQueue().items[0].status, 'expired')
  await runTick({ ...env, now: expiredAt + 1000 })
  assert.equal(env.newFake.writes().length, 1)
  env.next.mergeResponse = 200
  await request(env, [[NEW_REPO, 1]])
  await runTick(env)
  assert.equal(env.store.loadQueue().items[0].status, 'merged')
})

test('#60 SC3 接单后被改到集成分支的 PR 不用旧仓规则继续处理', async () => {
  const env = await fixture()
  await request(env, [[NEW_REPO, 1]])
  env.next.prs[1].rest.base.ref = MIVO_INT
  await runTick(env)
  assert.equal(env.store.loadQueue().items[0].reason, 'base: 期望 main，实际 integration/x')
  assert.deepEqual(env.newFake.writes(), [])
})

for (const repoOfNotice of [NEW_REPO, MIVO]) test(`#60 SC4 维护者放行仅接受当前仓证据：通知来自 ${repoOfNotice}`, async () => {
  const env = await fixture()
  const oldFixture = JSON.parse(readFileSync(new URL('./fixtures/maintainer-bypass/2403.json', import.meta.url), 'utf8'))
  const pr = env.next.prs[1]
  pr.rest.body = '合并顺序：无'
  pr.comments = JSON.parse(JSON.stringify(oldFixture.comments).replaceAll(MIVO, repoOfNotice).replaceAll('/pull/2403', '/pull/1'))
  env.next.checks[1].output = oldFixture.checks[0].output
  const result = await runTick(env)
  if (repoOfNotice === NEW_REPO) {
    assert.equal(env.store.loadQueue().items[0]?.autoIntakeBypassHead, MIVO_HEAD)
    assert.equal(env.newFake.writes().filter((call) => call.path.endsWith('/merge')).length, 1)
  } else {
    assert.deepEqual(env.store.loadQueue().items, [])
    assert.deepEqual(env.newFake.writes(), [])
    assert.ok(result.events.some((event) => event.repo === NEW_REPO && event.reason?.includes('没有审查机的受保护路径维护者自动放行通知')))
  }
})

const newOnlyPolicy = () => toPolicy({ repos: { [NEW_REPO]: EXAMPLE.repos[NEW_REPO] } })

test('#60 切仓移出老仓后：老仓 PR 手动进队失败并报 repo_not_in_policy', async () => {
  const env = await fixture()
  env.policy = newOnlyPolicy()
  assert.equal(selectRepoPolicy(env.policy, MIVO), null)
  const result = await request(env, [[MIVO, 1]])
  assert.equal(result.ok, true)
  assert.deepEqual(result.accepted, [])
  assert.deepEqual(result.rejected, [{ id: `${MIVO}#1`, reason: 'repo_not_in_policy' }])
  assert.deepEqual(env.store.loadQueue().items, [])
  assert.deepEqual(env.oldFake.calls, [])
})

test('#60 切仓移出老仓后：队列里已有的老仓条目在下一轮 tick 被拒绝且不合并', async () => {
  const env = await fixture()
  const enqueued = await request(env, [[MIVO, 1]])
  assert.deepEqual(enqueued.accepted, [`${MIVO}#1`])
  const callsBeforeCutover = env.oldFake.calls.length
  env.policy = newOnlyPolicy()
  const tick = await runTick(env)
  assert.equal(env.store.loadQueue().items[0].status, 'rejected')
  assert.equal(env.store.loadQueue().items[0].reason, 'repo_not_in_policy')
  assert.ok(tick.events.some((ev) => ev.type === 'rejected' && ev.repo === MIVO && ev.pr === 1 && ev.reason === 'repo_not_in_policy'))
  assert.deepEqual(env.oldFake.writes(), [])
  assert.equal(env.oldFake.calls.length, callsBeforeCutover)
})

test('#60 #64 新仓正常进队，暂停超 30 分钟触发 lane_pause_reminder，脏 check run 按结论放行', async () => {
  const t0 = Date.UTC(2026, 11, 7, 12, 0, 0)
  const leadSession = 'dev::lead-new-repo'
  const env = await fixture()
  env.policy = newOnlyPolicy()
  const enqueued = await request({ ...env, now: t0 }, [[NEW_REPO, 1]], { notify_session: leadSession })
  assert.deepEqual(enqueued.accepted, [`${NEW_REPO}#1`])
  assert.deepEqual(enqueued.rejected, [])
  assert.equal(env.store.loadQueue().items[0].notifySession, leadSession)

  env.next.branchChecks[MIVO_MAIN] = [
    ...greenBranchChecks(),
    { id: 950, name: 'mivo-verify', status: 'in_progress', conclusion: null, completed_at: null, app: ACTIONS_APP, check_suite: { id: PUSH_SUITE } },
  ]
  const wakeEvents = (events) => events.filter((ev) => ev.type !== 'auto_intake_skipped')
  const r0 = await runTick({ ...env, now: t0 })
  assert.deepEqual(wakeEvents(r0.events).map((ev) => ev.type), ['lane_paused'])
  assert.equal(wakeEvents(r0.events)[0].repo, NEW_REPO)
  assert.deepEqual(env.newFake.writes(), [])

  assert.deepEqual(wakeEvents((await runTick({ ...env, now: t0 + PAUSE_REMIND_MS })).events), [])

  const r31 = await runTick({ ...env, now: t0 + PAUSE_REMIND_MS + 1000 })
  const r31Wake = wakeEvents(r31.events)
  assert.deepEqual(r31Wake, [{
    type: PAUSE_REMINDER_TYPE,
    repo: NEW_REPO,
    reason: 'main_checks_not_green: aaaaaaaa mivo-verify=in_progress',
    since: new Date(t0).toISOString(),
    prs: [1],
    notifySessions: [{ session: leadSession, prs: [1] }],
  }])
  const lines = toEventLines(r31.events)
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).repo, NEW_REPO)
  assert.match(toPauseReminderText(r31Wake[0]), new RegExp(`合并车道暂停超时：${NEW_REPO}`))

  // 脏 check run（status=in_progress 但有 conclusion=success 与有效 completed_at）对新仓 main 与 PR 必需检查均生效
  env.next.branchChecks[MIVO_MAIN] = [
    ...greenBranchChecks(),
    { id: 950, name: 'mivo-verify', status: 'in_progress', conclusion: 'success', completed_at: '2026-12-07T12:31:30Z', app: ACTIONS_APP, check_suite: { id: PUSH_SUITE } },
  ]
  env.next.checks[0] = { ...env.next.checks[0], status: 'in_progress', conclusion: 'success', completed_at: '2026-12-07T12:31:30Z' }
  const resumed = await runTick({ ...env, now: t0 + PAUSE_REMIND_MS + 60_000 })
  assert.ok(resumed.events.some((ev) => ev.type === 'lane_resumed' && ev.repo === NEW_REPO))
  assert.equal(env.store.loadQueue().items[0].status, 'merged')
  assert.deepEqual(env.newFake.writes().map((call) => [call.path, call.body.merge_method]), [[`/repos/${NEW_REPO}/pulls/1/merge`, 'squash']])
})
