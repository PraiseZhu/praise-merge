import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { enqueueRequest } from '../src/enqueue.mjs'
import { createClient } from '../src/github.mjs'
import { createStore } from '../src/queue.mjs'
import { toPolicy } from '../src/policy.mjs'
import { SCHEMA } from '../src/request.mjs'
import { runTick } from '../src/tick.mjs'
import { loadLanes } from '../src/lanes/index.mjs'
import { makeTempDir } from './helpers/fake-github.mjs'
import { createFakeMivo, labeledEvent, makeIntegrationWorld, makeMivoWorld, MIVO, MIVO_MAIN, MIVO_HEAD, MIVO_INT } from './helpers/fake-mivo.mjs'

const NEW_REPO = 'xindong/cindy-mivo-plugin'
const READY = 'review:merge-ready'
const ACTIONS_BOT = 'github-actions[bot]'
const CHECKS = ['mivo-policy', 'mivo-verify', 'review-pr']
const EXAMPLE = JSON.parse(readFileSync(new URL('../config/policy.example.json', import.meta.url), 'utf8'))

async function fixture({ legacy = makeIntegrationWorld(), next = makeMivoWorld({ mergeQueue: null }) } = {}) {
  next.rules = [{ type: 'required_status_checks', parameters: { required_status_checks: CHECKS.map((context) => ({ context, integration_id: 15368 })) } }]
  next.checks = CHECKS.slice(1).map((name, index) => ({ id: index + 20, name, status: 'completed', conclusion: 'success', app: { id: 15368 }, head_sha: MIVO_HEAD }))
  next.statuses[MIVO_HEAD] = [{ id: 50, context: 'mivo-policy', state: 'success', creator: { login: ACTIONS_BOT } }]
  const oldFake = createFakeMivo(legacy)
  const newFake = createFakeMivo(next, { repo: NEW_REPO, workflow: 'checks.yml' })
  const clients = new Map([[MIVO, oldFake], [NEW_REPO, newFake]].map(([repo, fake]) => [repo, createClient({ getToken: async () => 'test-installation-token', fetchImpl: fake.fetchImpl, shadow: false })]))
  return { legacy, next, oldFake, newFake, clientFor: (repo) => clients.get(repo), store: createStore(makeTempDir()), policy: toPolicy(EXAMPLE), lanes: await loadLanes() }
}

function request(env, pairs) {
  return enqueueRequest({ ...env, request: {
    schema: SCHEMA, session_id: 's1', authorized_at: new Date().toISOString(), authorization_text: '合并',
    prs: pairs.map(([repo, number]) => ({ repo, number, head_sha_at_auth: MIVO_HEAD })),
  } })
}

test('#60 SC5 示例配置能通过校验且新老规则分开', () => {
  const { repos } = toPolicy(EXAMPLE)
  assert.deepEqual(repos[NEW_REPO].requiredChecks, CHECKS)
  assert.deepEqual(repos[NEW_REPO].autoIntake.authors, repos[MIVO].autoIntake.authors)
  assert.equal(repos[NEW_REPO].autoIntake.label, READY)
  assert.deepEqual(repos[NEW_REPO].autoIntake.labelActors, [ACTIONS_BOT])
  assert.deepEqual(repos[MIVO].autoIntake.labelActors, ['praisebuild[bot]', 'PraiseZhu'])
  assert.equal(repos[MIVO].mivoIntegration, true)
  assert.equal(repos[MIVO].mivoCiWorkflow, 'ci.yml')
  assert.equal(repos[NEW_REPO].mivoIntegration, false)
  assert.equal(repos[NEW_REPO].mivoCiWorkflow, 'checks.yml')
  assert.equal(repos[NEW_REPO].statusCreators.get('mivo-policy'), ACTIONS_BOT)
  for (const [overrides, error] of [
    [{ mivo_integration: null }, /mivo_integration/],
    [{ mivo_ci_workflow: '../checks.yml' }, /mivo_ci_workflow/],
    [{ checks_status_creators: { unlisted: ACTIONS_BOT } }, /checks_status_creators.unlisted/],
    [{ auto_intake: { ...EXAMPLE.repos[NEW_REPO].auto_intake, base: ['main', 'integration/*'] } }, /auto_intake.base 应为 main/],
  ]) assert.throws(() => toPolicy({ repos: { [NEW_REPO]: { ...EXAMPLE.repos[NEW_REPO], ...overrides } } }), error)
})

test('#60 SC2-SC3、SC6 两仓同时接单、按各自检查和当前主分支 workflow 合并', async () => {
  const env = await fixture()
  env.next.prs[2].rest.base.ref = MIVO_INT
  const result = await request(env, [[MIVO, 1], [MIVO, 2], [NEW_REPO, 1], [NEW_REPO, 2]])
  assert.deepEqual(result.accepted, [`${MIVO}#1`, `${MIVO}#2`, `${NEW_REPO}#1`])
  assert.deepEqual(result.rejected, [{ id: `${NEW_REPO}#2`, reason: `${NEW_REPO}: base 期望 main，实际 integration/x` }])
  await runTick(env)
  assert.deepEqual(env.oldFake.writes().map((call) => [call.path, call.body.merge_method]), [[`/repos/${MIVO}/pulls/1/merge`, 'merge']])
  assert.deepEqual(env.newFake.writes().map((call) => [call.path, call.body.merge_method]), [[`/repos/${NEW_REPO}/pulls/1/merge`, 'squash']])
  assert.deepEqual(env.newFake.calls.filter((call) => call.path.includes('/actions/workflows/')).map(({ path, query }) => [path, query]), [
    [`/repos/${NEW_REPO}/actions/workflows/checks.yml/runs`, { branch: 'main', event: 'push', head_sha: MIVO_MAIN, per_page: '1' }],
  ])
  assert.ok(env.oldFake.calls.some((call) => call.path.endsWith('/ci.yml/runs') && call.query.branch === 'main' && call.query.head_sha === MIVO_MAIN && call.query.event === 'push'))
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

test('#60 SC3 新仓只自动接 main 上由新仓工作流打标签的 PR，也不巡检集成分支', async () => {
  const env = await fixture()
  for (const [number, base, labelActor] of [[1, 'main', ACTIONS_BOT], [2, MIVO_INT, ACTIONS_BOT], [3, 'main', 'praisebuild[bot]']]) {
    env.next.prs[number] ??= structuredClone(env.next.prs[1])
    const pr = env.next.prs[number]
    Object.assign(pr.rest, { number, base: { ref: base }, user: { login: 'praise-qa[bot]' }, labels: [{ name: READY }] })
    pr.events = [labeledEvent(READY, labelActor, number)]
  }
  await runTick(env)
  assert.deepEqual(env.store.loadQueue().items.map(({ id, status }) => [id, status]), [[`${NEW_REPO}#1`, 'merged']])
  assert.ok(env.newFake.calls.every((call) => !call.path.includes('integration%2F') && !call.path.includes('/issues/2/')))
  const list = env.newFake.calls.filter((call) => call.path.endsWith('/pulls'))
  assert.equal(list.length, 1)
  assert.equal(list[0].query.base, 'main')
})

test('#60 SC3 接单后被改到集成分支的 PR 不用旧仓规则继续处理', async () => {
  const env = await fixture()
  await request(env, [[NEW_REPO, 1]])
  env.next.prs[1].rest.base.ref = MIVO_INT
  await runTick(env)
  assert.equal(env.store.loadQueue().items[0].reason, `${NEW_REPO}: base 期望 main，实际 integration/x`)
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
