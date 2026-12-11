// #36：全绿判断只看这个提交被 push 时跑出来的检查；别的 PR 的审查、定时任务、评论触发的工作流写到 main 头提交上的检查不算
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runTick } from '../src/tick.mjs'
import { createClient } from '../src/github.mjs'
import { WAKE_TYPES, toEventLines } from '../src/events.mjs'
import { makeMivoEnv, makeMivoWorld, makeIntegrationWorld, seedMivoItem, pushWorkflowRun, ACTIONS_APP, MIVO, MIVO_MAIN, MIVO_INT, MIVO_INT_SHA } from './helpers/fake-mivo.mjs'

const tick = (env) => runTick({ ...env, now: Date.now() })
const item = (env, n = 1) => env.store.loadQueue().items.find((it) => it.number === n)
const lane = (env) => env.store.loadLanes()[MIVO]
const directMerges = (env) => env.fake.calls.filter((c) => /\/pulls\/\d+\/merge$/.test(c.path))
const noQueue = () => makeMivoWorld({ mergeQueue: null })

// 和 Mivo main 08b54b5f 上的真实来源一致（2026-11-08 核实）：每个 workflow run 一个 check suite
let nextSuite = 7100
function addSource(world, sha, { event, name }, checks) {
  const suite = nextSuite++
  world.workflowRuns[sha] = [...(world.workflowRuns[sha] ?? []), { id: 9000 + suite, check_suite_id: suite, event, name }]
  world.branchChecks[sha] = [...world.branchChecks[sha], ...checks.map(([id, checkName, status, conclusion = null]) => ({ id, name: checkName, status, conclusion, app: ACTIONS_APP, check_suite: { id: suite } }))]
  return suite
}
const REVIEW = { event: 'workflow_dispatch', name: 'review-pr #2007 7e229618' }
const CODEQL_SCHEDULED = { event: 'dynamic', name: 'Code Quality: Scheduled' }
const CODE_SCANNING_SCHEDULED = { event: 'dynamic', name: 'Scheduled' }
const CODEQL_PUSH = { event: 'dynamic', name: 'Code Quality: Push on main' }
const CODE_SCANNING_PUSH = { event: 'dynamic', name: 'Push on main' }

async function run(world, seed = (env) => seedMivoItem(env.store)) {
  const env = await makeMivoEnv({ world })
  seed(env)
  const { events } = await tick(env)
  return { env, events }
}
function assertMerged({ env, events }) {
  assert.equal(lane(env)?.paused, undefined, lane(env)?.paused)
  assert.ok(!events.some((e) => e.type === 'lane_paused'))
  assert.equal(directMerges(env).length, 1)
  assert.equal(item(env).status, 'merged')
}
function assertPaused({ env, events }, reason) {
  assert.deepEqual(env.fake.writes(), [])
  assert.equal(item(env).status, 'queued')
  assert.match(lane(env).paused, reason)
  assert.ok(events.some((e) => e.type === 'lane_paused'))
}

// SC1

test('#36 SC1 main 提交上只有非 push 触发的检查在跑或失败（审查机审别的 PR、定时 CodeQL、PR gate rerun 等），push 的全绿：不暂停，照常合并', async () => {
  const world = noQueue()
  addSource(world, MIVO_MAIN, REVIEW, [[1001, 'review-pr', 'in_progress']])
  addSource(world, MIVO_MAIN, CODEQL_SCHEDULED, [[1002, 'Analyze (python)', 'completed', 'failure']])
  addSource(world, MIVO_MAIN, { event: 'workflow_run', name: 'PR gate rerun' }, [[1003, 'rerun-failed-gates', 'completed', 'failure']])
  addSource(world, MIVO_MAIN, { event: 'issue_comment', name: 'Windows Control Approval Refresh' }, [[1004, 'refresh', 'queued']])
  addSource(world, MIVO_MAIN, { event: 'issues', name: 'Merge Thanks' }, [[1005, '合并致谢', 'completed', 'cancelled']])
  addSource(world, MIVO_MAIN, { event: 'schedule', name: 'Slack Issue Inbound' }, [[1006, 'Slack 回复同步', 'completed', 'failure']])
  assertMerged(await run(world))
})

for (const [source, check] of [
  [REVIEW, [1001, 'review-pr', 'in_progress']],
  [{ event: 'schedule', name: 'Review Watchdog' }, [1001, '前置审查心跳', 'completed', 'failure']],
  [{ event: 'issue_comment', name: 'Windows Control Approval Refresh' }, [1001, 'refresh', 'in_progress']],
  [{ event: 'workflow_run', name: 'plugin-health' }, [1001, 'plugin health (red -> issue)', 'completed', 'failure']],
  [{ event: 'issues', name: 'Merge Thanks' }, [1001, '确认 issue 播报', 'queued']],
  [{ event: 'dynamic', name: 'npm_and_yarn in /. for minimatch - Update #1683965334' }, [1001, 'Dependabot', 'completed', 'failure']],
]) {
  test(`#36 SC1 只有 ${source.event}（${source.name}）的检查不绿：不算，照常合并`, async () => {
    const world = noQueue()
    addSource(world, MIVO_MAIN, source, [check])
    assertMerged(await run(world))
  })
}

// SC2

test('#36 SC2 push 触发的检查有一项失败：照旧暂停，原因只列 push 触发的检查，不列别的 PR 的审查和定时任务', async () => {
  const world = noQueue()
  addSource(world, MIVO_MAIN, REVIEW, [[1001, 'review-pr', 'in_progress']])
  addSource(world, MIVO_MAIN, CODEQL_SCHEDULED, [[1002, 'Analyze (javascript-typescript)', 'completed', 'failure']])
  world.branchChecks[MIVO_MAIN].push({ id: 1010, name: 'verify', status: 'completed', conclusion: 'failure', app: ACTIONS_APP, check_suite: { id: pushWorkflowRun().check_suite_id } })
  assertPaused(await run(world), /^main_checks_not_green: aaaaaaaa verify=failure$/)
})

test('#36 SC2 push 触发的检查还在跑：暂停', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN].push({ id: 1010, name: 'Windows unit shard (1/4)', status: 'in_progress', conclusion: null, app: ACTIONS_APP, check_suite: { id: pushWorkflowRun().check_suite_id } })
  assertPaused(await run(world), /^main_checks_not_green: aaaaaaaa Windows unit shard \(1\/4\)=in_progress$/)
})

test('#36 SC2 别的 App（不是 GitHub Actions）写的检查照旧都算', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN].push({ id: 1010, name: 'external-ci', status: 'completed', conclusion: 'failure', app: { id: 4242, slug: 'some-ci' }, check_suite: { id: 5555 } })
  assertPaused(await run(world), /^main_checks_not_green: aaaaaaaa external-ci=failure$/)
})

// SC3

test('#36 SC3 读 workflow run 失败（502）：按不绿处理，暂停不合并', async () => {
  const world = noQueue()
  world.workflowRunsFail[MIVO_MAIN] = 502
  assertPaused(await run(world), /^main_checks_not_green: aaaaaaaa 检查读取失败（GET \/repos\/xindong\/mivo-canvas-plugin\/actions\/runs\?head_sha=a{40}&exclude_pull_requests=true&per_page=100&page=1 -> 502 fake: workflow run 读失败）$/)
})

const manyRuns = (n) => Array.from({ length: n }, (_, i) => ({ id: 20000 + i, check_suite_id: 30000 + i, event: 'workflow_run', name: 'PR gate rerun' }))

test('#36 SC3 workflow run 分页读不完（GitHub 只给第 1 页）：按不绿处理，暂停不合并', async () => {
  const world = noQueue()
  world.workflowRuns[MIVO_MAIN] = [...manyRuns(149), pushWorkflowRun()]
  world.workflowRunPageLimit = 1
  assertPaused(await run(world), /^main_checks_not_green: aaaaaaaa workflow run 读不全：共 150 个，只读到 100 个$/)
})

test('#36 SC3 workflow run 超过一页：读完全部分页，第 2 页上的 push run 也认得出来，照常合并', async () => {
  const world = noQueue()
  world.workflowRuns[MIVO_MAIN] = [...manyRuns(149), pushWorkflowRun()]
  assertMerged(await run(world))
})

test('#36 SC3 Actions 的检查找不到所属 workflow run（不知道是不是 push 触发的）：按不绿处理', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN].push({ id: 1010, name: 'mystery', status: 'completed', conclusion: 'success', app: ACTIONS_APP, check_suite: { id: 6666 } })
  assertPaused(await run(world), /^main_checks_not_green: aaaaaaaa mystery=来源未知（check suite 6666 没有对应的 workflow run）$/)
})

// SC4

for (const source of [CODEQL_PUSH, CODE_SCANNING_PUSH]) {
  test(`#36 SC4 CodeQL 默认配置 push 触发（${source.name}）的失败仍会暂停`, async () => {
    const world = noQueue()
    addSource(world, MIVO_MAIN, source, [[1001, 'Analyze (javascript-typescript)', 'completed', 'failure']])
    assertPaused(await run(world), /^main_checks_not_green: aaaaaaaa Analyze \(javascript-typescript\)=failure$/)
  })
}

for (const source of [CODEQL_SCHEDULED, CODE_SCANNING_SCHEDULED]) {
  test(`#36 SC4 CodeQL 默认配置定时触发（${source.name}）的失败不算，照常合并`, async () => {
    const world = noQueue()
    addSource(world, MIVO_MAIN, source, [[1001, 'Analyze (javascript-typescript)', 'completed', 'failure']])
    assertMerged(await run(world))
  })
}

test('#36 SC4 同名 CodeQL：push 那次失败、之后定时重跑成功（id 更大）：仍按 push 那次算，暂停', async () => {
  const world = noQueue()
  addSource(world, MIVO_MAIN, CODEQL_PUSH, [[1001, 'Analyze (python)', 'completed', 'failure']])
  addSource(world, MIVO_MAIN, CODEQL_SCHEDULED, [[1002, 'Analyze (python)', 'completed', 'success']])
  assertPaused(await run(world), /^main_checks_not_green: aaaaaaaa Analyze \(python\)=failure$/)
})

test('#36 SC4 同名 CodeQL：push 那次成功、之后定时重跑失败（id 更大）：不算，照常合并', async () => {
  const world = noQueue()
  addSource(world, MIVO_MAIN, CODEQL_PUSH, [[1001, 'Analyze (python)', 'completed', 'success']])
  addSource(world, MIVO_MAIN, CODEQL_SCHEDULED, [[1002, 'Analyze (python)', 'completed', 'failure']])
  assertMerged(await run(world))
})

// SC5

const seedIntegration = (env) => seedMivoItem(env.store, 1, { base: MIVO_INT })

test('#36 SC5 集成分支同一规则：只有非 push 触发的检查不绿，照常合进集成分支', async () => {
  const world = makeIntegrationWorld()
  addSource(world, MIVO_INT_SHA, REVIEW, [[1001, 'review-pr (integration)', 'in_progress']])
  addSource(world, MIVO_INT_SHA, CODEQL_SCHEDULED, [[1002, 'Analyze (python)', 'completed', 'failure']])
  const { env } = await run(world, seedIntegration)
  assert.equal(item(env).status, 'merged')
  assert.deepEqual(directMerges(env).map((c) => c.body.merge_method), ['merge'])
})

test('#36 SC5 集成分支同一规则：push 触发的检查失败就不合，原因带分支名、只列 push 的检查', async () => {
  const world = makeIntegrationWorld()
  addSource(world, MIVO_INT_SHA, REVIEW, [[1001, 'review-pr (integration)', 'in_progress']])
  world.branchChecks[MIVO_INT_SHA].push({ id: 1010, name: 'verify', status: 'completed', conclusion: 'failure', app: ACTIONS_APP, check_suite: { id: pushWorkflowRun().check_suite_id } })
  const { env } = await run(world, seedIntegration)
  assert.deepEqual(env.fake.writes(), [])
  assert.equal(item(env).reason, `base_checks_not_green: ${MIVO_INT} 99999999 verify=failure`)
})

test('#36 SC5 集成分支同一规则：读 workflow run 失败就不合', async () => {
  const world = makeIntegrationWorld()
  world.workflowRunsFail[MIVO_INT_SHA] = 502
  const { env } = await run(world, seedIntegration)
  assert.deepEqual(env.fake.writes(), [])
  assert.match(item(env).reason, /^base_checks_not_green: integration\/x 99999999 检查读取失败（GET .*\/actions\/runs\?head_sha=9{40}.* -> 502/)
})

// #74：按提交查到的 workflow run 列表找不到所属运行时，从 details_url 取运行编号直接查

const runUrl = (runId, jobId = 1, repo = MIVO) => `https://github.com/${repo}/actions/runs/${runId}/job/${jobId}`

async function runWithDirectRuns(world, directRuns = {}, seed = (env) => seedMivoItem(env.store)) {
  const env = await makeMivoEnv({ world })
  const directCalls = []
  const prefix = `/repos/${MIVO}/actions/runs/`
  const wrappedFetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    const { pathname } = new URL(url)
    if (method === 'GET' && pathname.startsWith(prefix)) {
      const id = pathname.slice(prefix.length)
      if (/^\d+$/.test(id)) {
        directCalls.push(id)
        const spec = Object.hasOwn(directRuns, id) ? directRuns[id] : 404
        if (spec instanceof Error) throw spec
        if (typeof spec === 'number') {
          return new Response(JSON.stringify({ message: spec === 404 ? 'Not Found' : 'fake: direct run failed' }), { status: spec, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify(spec), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    return env.fake.fetchImpl(url, init)
  }
  const client = createClient({ getToken: async () => 'test-installation-token', fetchImpl: wrappedFetch, shadow: false })
  env.client = client
  env.clientFor = () => client
  seed(env)
  const { events } = await tick(env)
  return { env, events, directCalls }
}

function readLoggedEvents(storeDir) {
  const dir = join(storeDir, 'logs')
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  return files.flatMap((f) => readFileSync(join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)))
}

test('#74 SC1 列表找不到所属运行，直接查返回 event=schedule 且 check_suite_id 一致：不算进全绿，车道不暂停，记 check_suite_resolved 日志', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN].push({
    id: 2001,
    name: 'scheduled-sync',
    status: 'in_progress',
    conclusion: null,
    app: ACTIONS_APP,
    check_suite: { id: 131852016402 },
    details_url: runUrl(48774491409, 9001),
  })
  const res = await runWithDirectRuns(world, {
    48774491409: { id: 48774491409, check_suite_id: 131852016402, event: 'schedule', name: 'Periodic Sync' },
  })
  assertMerged(res)
  assert.deepEqual(res.directCalls, ['48774491409'])
  const resolved = res.events.filter((e) => e.type === 'check_suite_resolved')
  assert.equal(resolved.length, 1)
  assert.deepEqual(resolved[0], {
    type: 'check_suite_resolved',
    repo: MIVO,
    sha: MIVO_MAIN.slice(0, 8),
    checkSuiteId: 131852016402,
    runId: 48774491409,
    event: 'schedule',
  })
  const logged = readLoggedEvents(res.env.store.dir).filter((e) => e.type === 'check_suite_resolved')
  assert.equal(logged.length, 1)
  assert.equal(logged[0].runId, 48774491409)
  assert.ok(!toEventLines(res.events).some((line) => line.includes('check_suite_resolved')))
})

test('#74 SC2 列表找不到所属运行，直接查返回 event=push 且检查还在跑：按 in_progress 暂停，不是来源未知', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN].push({
    id: 2002,
    name: 'extra-push-check',
    status: 'in_progress',
    conclusion: null,
    app: ACTIONS_APP,
    check_suite: { id: 131898538782 },
    details_url: runUrl(48791297131, 9002),
  })
  const res = await runWithDirectRuns(world, {
    48791297131: { id: 48791297131, check_suite_id: 131898538782, event: 'push', name: 'Extra Push CI' },
  })
  assertPaused(res, /^main_checks_not_green: aaaaaaaa extra-push-check=in_progress$/)
  assert.ok(!lane(res.env).paused.includes('来源未知'))
  assert.deepEqual(res.directCalls, ['48791297131'])
  const resolved = res.events.filter((e) => e.type === 'check_suite_resolved')
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0].event, 'push')
})

test('#74 SC3 直接查定位不到（无运行编号、返回 404、check_suite_id 不一致、缺少 event）：均按来源未知暂停', async () => {
  // 1) details_url 无运行编号（含非 /actions/runs/ 路径、跨仓 URL、非 https、带端口或 userinfo）
  for (const badUrl of [
    undefined,
    'https://github.com/xindong/mivo-canvas-plugin/runs/12345',
    'https://github.com/other/repo/actions/runs/50001/job/1',
    'http://github.com/xindong/mivo-canvas-plugin/actions/runs/50001/job/1',
    'https://github.com:8443/xindong/mivo-canvas-plugin/actions/runs/50001/job/1',
    'https://user@github.com/xindong/mivo-canvas-plugin/actions/runs/50001/job/1',
    'not-a-url',
  ]) {
    const world = noQueue()
    world.branchChecks[MIVO_MAIN].push({
      id: 2010,
      name: 'no-run-id',
      status: 'completed',
      conclusion: 'success',
      app: ACTIONS_APP,
      check_suite: { id: 6601 },
      details_url: badUrl,
    })
    const res = await runWithDirectRuns(world, {
      50001: { id: 50001, check_suite_id: 6601, event: 'schedule', name: 'Wrong Repo' },
    })
    assertPaused(res, /^main_checks_not_green: aaaaaaaa no-run-id=来源未知（check suite 6601 没有对应的 workflow run）$/)
    assert.deepEqual(res.directCalls, [])
    assert.ok(!res.events.some((e) => e.type === 'check_suite_resolved'))
  }

  // 2) 直接查返回 404
  {
    const world = noQueue()
    world.branchChecks[MIVO_MAIN].push({
      id: 2011,
      name: 'missing-404',
      status: 'completed',
      conclusion: 'success',
      app: ACTIONS_APP,
      check_suite: { id: 6602 },
      details_url: runUrl(50002, 1),
    })
    const res = await runWithDirectRuns(world, { 50002: 404 })
    assertPaused(res, /^main_checks_not_green: aaaaaaaa missing-404=来源未知（check suite 6602 没有对应的 workflow run）$/)
    assert.deepEqual(res.directCalls, ['50002'])
    assert.ok(!res.events.some((e) => e.type === 'check_suite_resolved'))
  }

  // 3) 直接查返回的 check_suite_id 不一致（同 suite 多 check run 也只查 1 次负缓存）
  {
    const world = noQueue()
    for (const [id, name, jobId] of [[2012, 'mismatch-suite-1', 1], [2013, 'mismatch-suite-2', 2]]) {
      world.branchChecks[MIVO_MAIN].push({
        id,
        name,
        status: 'completed',
        conclusion: 'success',
        app: ACTIONS_APP,
        check_suite: { id: 6603 },
        details_url: runUrl(50003, jobId),
      })
    }
    const res = await runWithDirectRuns(world, {
      50003: { id: 50003, check_suite_id: 999999, event: 'schedule', name: 'Mismatched' },
    })
    assertPaused(res, /^main_checks_not_green: aaaaaaaa mismatch-suite-1=来源未知（check suite 6603 没有对应的 workflow run）, mismatch-suite-2=来源未知（check suite 6603 没有对应的 workflow run）$/)
    assert.deepEqual(res.directCalls, ['50003'])
    assert.ok(!res.events.some((e) => e.type === 'check_suite_resolved'))
  }

  // 4) 直接查返回缺少 event 字段或空串：fail-closed 按来源未知暂停，同 suite 负缓存去重
  for (const badEvent of [undefined, '']) {
    const world = noQueue()
    for (const [id, name, jobId] of [[2014, 'no-event-1', 1], [2015, 'no-event-2', 2]]) {
      world.branchChecks[MIVO_MAIN].push({
        id,
        name,
        status: 'in_progress',
        conclusion: null,
        app: ACTIONS_APP,
        check_suite: { id: 6604 },
        details_url: runUrl(50004, jobId),
      })
    }
    const res = await runWithDirectRuns(world, {
      50004: { id: 50004, check_suite_id: 6604, ...(badEvent !== undefined ? { event: badEvent } : {}), name: 'Missing Event' },
    })
    assertPaused(res, /^main_checks_not_green: aaaaaaaa no-event-1=来源未知（check suite 6604 没有对应的 workflow run）, no-event-2=来源未知（check suite 6604 没有对应的 workflow run）$/)
    assert.deepEqual(res.directCalls, ['50004'])
    assert.ok(!res.events.some((e) => e.type === 'check_suite_resolved'))
  }
})

test('#74 直接查返回 event=dynamic（CodeQL）：Scheduled 不挡合并，Push on main 按状态判绿/暂停', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN].push({
    id: 2030,
    name: 'CodeQL-Scheduled',
    status: 'completed',
    conclusion: 'failure',
    app: ACTIONS_APP,
    check_suite: { id: 6801 },
    details_url: runUrl(50201, 1),
  })
  const res = await runWithDirectRuns(world, {
    50201: { id: 50201, check_suite_id: 6801, event: 'dynamic', name: 'Code Quality: Scheduled' },
  })
  assertMerged(res)
  assert.equal(res.events.filter((e) => e.type === 'check_suite_resolved' && e.event === 'dynamic').length, 1)

  const pushWorld = noQueue()
  pushWorld.branchChecks[MIVO_MAIN].push({
    id: 2031,
    name: 'CodeQL-Push',
    status: 'in_progress',
    conclusion: null,
    app: ACTIONS_APP,
    check_suite: { id: 6802 },
    details_url: runUrl(50202, 1),
  })
  const pushRes = await runWithDirectRuns(pushWorld, {
    50202: { id: 50202, check_suite_id: 6802, event: 'dynamic', name: 'Code Quality: Push on main' },
  })
  assertPaused(pushRes, /^main_checks_not_green: aaaaaaaa CodeQL-Push=in_progress$/)
})

test('#74 SC4 直接查返回 500 或网络失败：按读取失败判不绿，暂停原因写明哪次读取失败', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN].push({
    id: 2020,
    name: 'server-err',
    status: 'in_progress',
    conclusion: null,
    app: ACTIONS_APP,
    check_suite: { id: 6701 },
    details_url: runUrl(50101, 1),
  })
  const res = await runWithDirectRuns(world, { 50101: 500 })
  assertPaused(res, /^main_checks_not_green: aaaaaaaa 检查读取失败（GET \/repos\/xindong\/mivo-canvas-plugin\/actions\/runs\/50101 -> 500 fake: direct run failed）$/)
  assert.deepEqual(res.directCalls, ['50101'])

  const netWorld = noQueue()
  netWorld.branchChecks[MIVO_MAIN].push({
    id: 2021,
    name: 'net-err',
    status: 'in_progress',
    conclusion: null,
    app: ACTIONS_APP,
    check_suite: { id: 6702 },
    details_url: runUrl(50102, 1),
  })
  const netRes = await runWithDirectRuns(netWorld, { 50102: new Error('ECONNRESET') })
  assertPaused(netRes, /^main_checks_not_green: aaaaaaaa 检查读取失败（ECONNRESET）$/)
  assert.deepEqual(netRes.directCalls, ['50102'])
})

test('#74 SC5 同一 check suite 多个 check run 只直接查一次（成功和 404 都去重）；11 个不同 suite 只查 10 次，第 11 个按来源未知', async () => {
  // 同一 suite 3 个 check run：只查 1 次，记 1 条 check_suite_resolved
  {
    const world = noQueue()
    for (let i = 1; i <= 3; i++) {
      world.branchChecks[MIVO_MAIN].push({
        id: 2100 + i,
        name: `sched-job-${i}`,
        status: 'in_progress',
        conclusion: null,
        app: ACTIONS_APP,
        check_suite: { id: 88001 },
        details_url: runUrl(58001, i),
      })
    }
    const res = await runWithDirectRuns(world, {
      58001: { id: 58001, check_suite_id: 88001, event: 'schedule', name: 'Multi-job Schedule' },
    })
    assertMerged(res)
    assert.deepEqual(res.directCalls, ['58001'])
    assert.equal(res.events.filter((e) => e.type === 'check_suite_resolved').length, 1)
  }

  // 同一 suite 2 个 check run 且直接查 404：也只查 1 次
  {
    const world = noQueue()
    for (let i = 1; i <= 2; i++) {
      world.branchChecks[MIVO_MAIN].push({
        id: 2110 + i,
        name: `miss-job-${i}`,
        status: 'in_progress',
        conclusion: null,
        app: ACTIONS_APP,
        check_suite: { id: 88002 },
        details_url: runUrl(58002, i),
      })
    }
    const res = await runWithDirectRuns(world, { 58002: 404 })
    assertPaused(res, /^main_checks_not_green: aaaaaaaa miss-job-1=来源未知（check suite 88002 没有对应的 workflow run）, miss-job-2=来源未知（check suite 88002 没有对应的 workflow run）$/)
    assert.deepEqual(res.directCalls, ['58002'])
  }

  // 11 个不同对不上的 suite：只直接查前 10 个，第 11 个按来源未知
  {
    const world = noQueue()
    const directRuns = {}
    for (let i = 1; i <= 11; i++) {
      const suiteId = 89000 + i
      const runId = 59000 + i
      world.branchChecks[MIVO_MAIN].push({
        id: 2200 + i,
        name: `job-${i}`,
        status: 'in_progress',
        conclusion: null,
        app: ACTIONS_APP,
        check_suite: { id: suiteId },
        details_url: runUrl(runId, i),
      })
      directRuns[runId] = { id: runId, check_suite_id: suiteId, event: 'schedule', name: `Sched ${i}` }
    }
    const res = await runWithDirectRuns(world, directRuns)
    assert.equal(res.directCalls.length, 10)
    assert.ok(!res.directCalls.includes('59011'))
    assertPaused(res, /^main_checks_not_green: aaaaaaaa job-11=来源未知（check suite 89011 没有对应的 workflow run）$/)
    assert.equal(res.events.filter((e) => e.type === 'check_suite_resolved').length, 10)
  }
})

test('#74 集成分支同一规则：列表找不到时按运行编号直接查，整轮只查 1 次、不挡合入并记 1 条 check_suite_resolved', async () => {
  const world = makeIntegrationWorld()
  world.branchChecks[MIVO_INT_SHA].push({
    id: 2301,
    name: 'int-scheduled',
    status: 'in_progress',
    conclusion: null,
    app: ACTIONS_APP,
    check_suite: { id: 91001 },
    details_url: runUrl(61001, 1),
  })
  const res = await runWithDirectRuns(
    world,
    { 61001: { id: 61001, check_suite_id: 91001, event: 'schedule', name: 'Periodic' } },
    seedIntegration,
  )
  assert.equal(item(res.env).status, 'merged')
  assert.deepEqual(res.directCalls, ['61001'])
  const resolved = res.events.filter((e) => e.type === 'check_suite_resolved')
  assert.equal(resolved.length, 1)
  assert.deepEqual(resolved[0], {
    type: 'check_suite_resolved',
    repo: MIVO,
    sha: MIVO_INT_SHA.slice(0, 8),
    checkSuiteId: 91001,
    runId: 61001,
    event: 'schedule',
  })
})

test('#74 单轮去重与上限：同集成分支多 PR 等待只查 1 次；只有监视触发也记日志；非 main 达 10 次上限不饿死 main', async () => {
  // 1) 同一集成分支有 2 个排队 PR（PR#1 处于 draft 不挡后续，PR#2 命中同集成分支）：watch + 2 个 process 共用单轮缓存，只查 1 次、记 1 条
  {
    const world = makeIntegrationWorld()
    world.prs[1].rest.draft = true
    world.prs[2].rest.base = { ref: MIVO_INT }
    world.branchChecks[MIVO_INT_SHA].push({
      id: 2310,
      name: 'int-multi-pr',
      status: 'in_progress',
      conclusion: null,
      app: ACTIONS_APP,
      check_suite: { id: 91002 },
      details_url: runUrl(61002, 1),
    })
    const res = await runWithDirectRuns(
      world,
      { 61002: { id: 61002, check_suite_id: 91002, event: 'schedule', name: 'Periodic' } },
      (env) => {
        seedMivoItem(env.store, 1, { base: MIVO_INT })
        seedMivoItem(env.store, 2, { base: MIVO_INT })
      },
    )
    assert.equal(item(res.env, 1).status, 'queued')
    assert.equal(item(res.env, 2).status, 'merged')
    assert.deepEqual(res.directCalls, ['61002'])
    assert.equal(res.events.filter((e) => e.type === 'check_suite_resolved').length, 1)
  }

  // 2) 仅 watchIntegrationBranches 触发直查（无集成分支 PR 在队列里、且 main 自身暂停）：日志仍保留 check_suite_resolved
  {
    const world = makeIntegrationWorld()
    world.branchChecks[MIVO_MAIN].push({
      id: 2320,
      name: 'main-paused',
      status: 'in_progress',
      conclusion: null,
      app: ACTIONS_APP,
      check_suite: { id: pushWorkflowRun().check_suite_id },
    })
    world.branchChecks[MIVO_INT_SHA].push({
      id: 2321,
      name: 'watch-only-sched',
      status: 'in_progress',
      conclusion: null,
      app: ACTIONS_APP,
      check_suite: { id: 91003 },
      details_url: runUrl(61003, 1),
    })
    const res = await runWithDirectRuns(
      world,
      { 61003: { id: 61003, check_suite_id: 91003, event: 'schedule', name: 'Periodic' } },
      (env) => seedMivoItem(env.store, 1, { base: 'main' }),
    )
    assertPaused(res, /^main_checks_not_green: aaaaaaaa main-paused=in_progress$/)
    assert.deepEqual(res.directCalls, ['61003'])
    const resolved = res.events.filter((e) => e.type === 'check_suite_resolved')
    assert.equal(resolved.length, 1)
    assert.equal(resolved[0].runId, 61003)
  }

  // 3) watchIntegrationBranches 有 11 个对不上的 suite（非 main 耗尽 10 次上限）+ main 有 1 个：main 不被饿死且照常合入
  {
    const world = noQueue()
    world.prs[1].rest.base = { ref: MIVO_INT }
    const directRuns = {}
    for (let i = 1; i <= 11; i++) {
      const suiteId = 92000 + i
      const runId = 62000 + i
      world.branchChecks[MIVO_INT_SHA].push({
        id: 2400 + i,
        name: `int-job-${i}`,
        status: 'in_progress',
        conclusion: null,
        app: ACTIONS_APP,
        check_suite: { id: suiteId },
        details_url: runUrl(runId, i),
      })
      directRuns[runId] = { id: runId, check_suite_id: suiteId, event: 'schedule', name: `Int Sched ${i}` }
    }
    world.branchChecks[MIVO_MAIN].push({
      id: 2499,
      name: 'main-sched',
      status: 'in_progress',
      conclusion: null,
      app: ACTIONS_APP,
      check_suite: { id: 93001 },
      details_url: runUrl(63001, 1),
    })
    directRuns[63001] = { id: 63001, check_suite_id: 93001, event: 'schedule', name: 'Main Sched' }

    const res = await runWithDirectRuns(
      world,
      directRuns,
      (env) => seedMivoItem(env.store, 2, { base: 'main' }),
    )
    assert.equal(item(res.env, 2).status, 'merged')
    assert.ok(res.directCalls.includes('63001'), 'main 的直查额度不被集成分支耗尽')
    assert.ok(!res.directCalls.includes('62011'), '非 main 路径最多直查 10 次')
    assert.equal(res.directCalls.length, 11)
    assert.equal(res.events.filter((e) => e.type === 'check_suite_resolved').length, 11)
  }
})

test('#74 SC6 check_suite_resolved 不在 WAKE_TYPES 里，toEventLines 不输出它', () => {
  assert.equal(WAKE_TYPES.has('check_suite_resolved'), false)
  assert.deepEqual(
    toEventLines([{ type: 'check_suite_resolved', repo: MIVO, sha: 'aaaaaaaa', checkSuiteId: 131852016402, runId: 48774491409, event: 'schedule' }]),
    [],
  )
})
