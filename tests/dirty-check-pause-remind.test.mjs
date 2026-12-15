// #64、#82：脏 check run 按已跑完处理，同一车道同一提交暂停超过 30 分钟提醒一次
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTick } from '../src/tick.mjs'
import { isCheckRunCompleted } from '../src/facts.mjs'
import { toEventLines } from '../src/events.mjs'
import { toPauseReminderText } from '../src/feishu.mjs'
import { PAUSE_REMIND_MS, PAUSE_REMINDER_TYPE, lookupNotifySessions } from '../src/pause-notice.mjs'
import { notifyFeishu } from '../scripts/cindy-tick.mjs'
import { makeTempDir, makeEnv, makeWorld, makePr, seedItem, makePrivateKey, REPO } from './helpers/fake-github.mjs'
import {
  MIVO, MIVO_MAIN, MIVO_HEAD, MIVO_INT, MIVO_INT_SHA, MIVO_CHECKS,
  greenBranchChecks, makeIntegrationWorld, makeMivoEnv, makeMivoWorld, seedMivoItem,
} from './helpers/fake-mivo.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const T0 = Date.UTC(2026, 11, 7, 6, 19, 0)
const MIN = 60_000
const DEV = 'a'.repeat(64)
const LEAD_A = `${DEV}::lead-a`
const LEAD_B = `${DEV}::lead-b`
const EMAIL = 'user@example.invalid'
const SECRET = 'test-pause-secret-value'
const FEISHU = { app_id: 'cli_mivo', keychain_service: 'mivo-feishu-app', keychain_account: 'mivo-review', to_email: EMAIL }

const item = (env, n = 1) => env.store.loadQueue().items.find((it) => it.number === n)
const lane = (env) => env.store.loadLanes()[MIVO]
const types = (events) => events.map((e) => e.type)
const directMerges = (env) => env.fake.calls.filter((c) => /\/pulls\/\d+\/merge$/.test(c.path))
const noQueue = () => makeMivoWorld({ mergeQueue: null })

function writeReqFile(stateDir, name, data, mtimeMs) {
  const dir = join(stateDir, 'requests')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
  const t = new Date(mtimeMs)
  utimesSync(file, t, t)
}

// ---------- SC1：脏 check run（status=in_progress，但 conclusion 与有效 completed_at 都有值）按已跑完处理 ----------

test('#64 SC1 main 上脏 check run（status=in_progress、conclusion=success、有 completed_at）：按已跑完放行并合并', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = [
    ...greenBranchChecks(),
    { id: 146440948285, name: 'verify', status: 'in_progress', conclusion: 'success', completed_at: '2026-12-07T06:19:02Z' },
  ]
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 1)
  const { events } = await runTick({ ...env, now: T0 })
  assert.equal(lane(env)?.paused, undefined, '脏 success 记录不应暂停车道')
  assert.equal(item(env, 1).status, 'merged')
  assert.equal(directMerges(env).length, 1)
  assert.ok(!types(events).includes('lane_paused'))
})

test('#64 SC1 main 上脏 check run（status=in_progress、conclusion=failure、有 completed_at）：按已跑完判红，暂停并报 main_ci_red', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = [
    ...greenBranchChecks(),
    { id: 146440948286, name: 'verify', status: 'in_progress', conclusion: 'failure', completed_at: '2026-12-07T06:19:02Z' },
  ]
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 3146)
  const { events } = await runTick({ ...env, now: T0 })
  assert.match(lane(env).paused, /^main_checks_not_green: aaaaaaaa verify=failure$/)
  assert.ok(events.some((e) => e.type === 'main_ci_red' && e.reason.includes('verify=failure')))
  assert.equal(directMerges(env).length, 0)
})

test('#64 SC1 集成分支上脏 check run：conclusion=success 放行合并，conclusion=failure 拦截并点名 failure', async () => {
  const okWorld = makeIntegrationWorld()
  okWorld.branchChecks[MIVO_INT_SHA] = [
    ...greenBranchChecks(),
    { id: 2001, name: 'verify', status: 'in_progress', conclusion: 'success', completed_at: '2026-12-07T06:19:02Z' },
  ]
  const okEnv = await makeMivoEnv({ world: okWorld })
  seedMivoItem(okEnv.store, 1, { base: MIVO_INT })
  await runTick({ ...okEnv, now: T0 })
  assert.equal(item(okEnv, 1).status, 'merged')

  const badWorld = makeIntegrationWorld()
  badWorld.branchChecks[MIVO_INT_SHA] = [
    ...greenBranchChecks(),
    { id: 2002, name: 'verify', status: 'in_progress', conclusion: 'failure', completed_at: '2026-12-07T06:19:02Z' },
  ]
  const badEnv = await makeMivoEnv({ world: badWorld })
  seedMivoItem(badEnv.store, 1, { base: MIVO_INT })
  await runTick({ ...badEnv, now: T0 })
  assert.equal(item(badEnv, 1).status, 'queued')
  assert.match(item(badEnv, 1).reason, /base_checks_not_green: integration\/x 99999999 verify=failure/)
})

test('#64 SC1 PR head 必需检查上的脏 check run：success 放行，failure 拒绝（facts.checkStates 一致）', async () => {
  const okWorld = noQueue()
  okWorld.checks = MIVO_CHECKS.map((name, i) => (name === 'verify'
    ? { id: i + 1, name, status: 'in_progress', conclusion: 'success', completed_at: '2026-12-07T06:19:02Z', app: { id: 15368 } }
    : { id: i + 1, name, status: 'completed', conclusion: 'success', app: { id: 15368 } }))
  const okEnv = await makeMivoEnv({ world: okWorld })
  seedMivoItem(okEnv.store, 1)
  await runTick({ ...okEnv, now: T0 })
  assert.equal(item(okEnv, 1).status, 'merged')

  const badWorld = noQueue()
  badWorld.checks = MIVO_CHECKS.map((name, i) => (name === 'verify'
    ? { id: i + 1, name, status: 'in_progress', conclusion: 'failure', completed_at: '2026-12-07T06:19:02Z', app: { id: 15368 } }
    : { id: i + 1, name, status: 'completed', conclusion: 'success', app: { id: 15368 } }))
  const badEnv = await makeMivoEnv({ world: badWorld })
  seedMivoItem(badEnv.store, 1)
  await runTick({ ...badEnv, now: T0 })
  assert.equal(item(badEnv, 1).status, 'queued')
  assert.match(item(badEnv, 1).reason, /required_checks: verify=failure/)
})

test('#64 SC1 个人仓车道合并后等 base CI：脏 check run 也按 conclusion 与 completed_at 判完', async () => {
  const world = makeWorld({ prs: { 1: makePr() } })
  const env = await makeEnv({ world, shadow: false, passEvidence: true })
  seedItem(env.store)
  await runTick({ ...env, now: T0 })
  const baseSha = env.store.loadLanes()[REPO].pendingBaseCheck.sha
  world.repos[REPO].checks[baseSha] = [{ id: 1, name: 'ci', status: 'in_progress', conclusion: 'success', completed_at: '2026-12-07T06:19:02Z' }]
  const res = await runTick({ ...env, now: T0 + MIN })
  assert.ok(res.events.some((e) => e.type === 'base_ci_passed'))
})

// ---------- SC2：不放宽既有门禁 ----------

for (const [label, run] of [
  ['真在跑（无 conclusion、无 completed_at）', { id: 999, name: 'verify', status: 'in_progress', conclusion: null, completed_at: null }],
  ['只有 conclusion、缺 completed_at', { id: 999, name: 'verify', status: 'in_progress', conclusion: 'success', completed_at: null }],
  ['只有 completed_at、缺 conclusion', { id: 999, name: 'verify', status: 'in_progress', conclusion: null, completed_at: '2026-12-07T06:19:02Z' }],
  ['conclusion 为空白字符串', { id: 999, name: 'verify', status: 'in_progress', conclusion: '   ', completed_at: '2026-12-07T06:19:02Z' }],
  ['completed_at 不是合法时间', { id: 999, name: 'verify', status: 'in_progress', conclusion: 'success', completed_at: 'not-a-date' }],
]) {
  test(`#64 SC2 门禁不放宽：${label} 仍按未跑完暂停`, async () => {
    assert.equal(isCheckRunCompleted(run), false)
    const world = noQueue()
    world.branchChecks[MIVO_MAIN] = [...greenBranchChecks(), run]
    const env = await makeMivoEnv({ world })
    seedMivoItem(env.store, 1)
    const { events } = await runTick({ ...env, now: T0 })
    assert.match(lane(env).paused, /^main_checks_not_green: aaaaaaaa verify=in_progress$/)
    assert.ok(!types(events).includes('main_ci_red'))
    assert.equal(directMerges(env).length, 0)
  })
}

test('#64 SC2 门禁不放宽：PR 缺少必需检查仍不合并', async () => {
  const world = noQueue()
  world.checks = MIVO_CHECKS.filter((name) => name !== 'verify').map((name, i) => ({ id: i + 1, name, status: 'completed', conclusion: 'success', app: { id: 15368 } }))
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 1)
  await runTick({ ...env, now: T0 })
  assert.equal(item(env, 1).status, 'queued')
  assert.match(item(env, 1).reason, /required_checks: verify=missing/)
})

test('#82 SC1 同一提交 CI 反复排队只通知一次，恢复时保留最新原因', async () => {
  const world = noQueue()
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 1)
  const notices = []
  for (const [i, status] of ['queued', 'in_progress', 'queued', 'in_progress'].entries()) {
    world.mainRuns[MIVO_MAIN] = { status, conclusion: null }
    const { events } = await runTick({ ...env, now: T0 + i * MIN })
    notices.push(types(events))
    assert.equal(lane(env).paused, `main_ci_not_success: aaaaaaaa ${status}/null`)
  }
  assert.deepEqual(notices, [['lane_paused'], [], [], []])
  world.mainRuns[MIVO_MAIN] = { status: 'completed', conclusion: 'success' }
  const { events } = await runTick({ ...env, now: T0 + 4 * MIN })
  assert.equal(events.find(e => e.type === 'lane_resumed')?.reason, 'main_ci_not_success: aaaaaaaa in_progress/null')
})

test('#82 SC2 CI 状态变化时，超时仍从首次暂停算起，提醒只发一次', async () => {
  const world = noQueue()
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 1)
  for (const [minute, status] of [[0, 'queued'], [10, 'in_progress'], [20, 'queued'], [31, 'in_progress'], [40, 'queued'], [80, 'in_progress']]) {
    world.mainRuns[MIVO_MAIN] = { status, conclusion: null }
    const { events } = await runTick({ ...env, now: T0 + minute * MIN })
    const reminders = events.filter(e => e.type === PAUSE_REMINDER_TYPE)
    assert.equal(reminders.length, minute === 31 ? 1 : 0)
    if (minute === 31) {
      assert.equal(reminders[0].since, new Date(T0).toISOString())
      assert.equal(reminders[0].reason, 'main_ci_not_success: aaaaaaaa in_progress/null')
    }
  }
})

test('#82 SC4 暂停中 main 换到另一提交，即使前 8 位相同也重新通知和计时', async () => {
  const world = noQueue()
  world.mainRuns[MIVO_MAIN] = { status: 'queued', conclusion: null }
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 1)
  await runTick({ ...env, now: T0 })
  assert.deepEqual(types((await runTick({ ...env, now: T0 + 31 * MIN })).events), [PAUSE_REMINDER_TYPE])
  world.mainSha = 'aaaaaaaa' + 'b'.repeat(32)
  world.mainRuns[world.mainSha] = { status: 'queued', conclusion: null }
  const changed = T0 + 35 * MIN
  assert.deepEqual(types((await runTick({ ...env, now: changed })).events), ['lane_paused'])
  assert.equal(lane(env).pausedSince, new Date(changed).toISOString())
  assert.deepEqual(types((await runTick({ ...env, now: changed + 29 * MIN })).events), [])
  const { events } = await runTick({ ...env, now: changed + 31 * MIN })
  assert.deepEqual(types(events), [PAUSE_REMINDER_TYPE])
  assert.equal(events[0].since, new Date(changed).toISOString())
})

for (const previous of ['aaaaaaaa', 'bbbbbbbb', 'unknown']) {
  test(`#82 SC5 升级时从旧原因识别提交 ${previous}`, async () => {
    const world = noQueue()
    world.mainRuns[MIVO_MAIN] = { status: 'in_progress', conclusion: null }
    const env = await makeMivoEnv({ world })
    const pausedSince = new Date(T0 - 50 * MIN).toISOString()
    env.store.saveLanes({ [MIVO]: { paused: `main_ci_not_success: ${previous} queued/null`, pausedSince, pauseReminded: true } })
    const { events } = await runTick({ ...env, now: T0 })
    const same = previous === 'aaaaaaaa'
    assert.deepEqual(types(events), same ? [] : ['lane_paused'])
    assert.equal(lane(env).pausedSince, same ? pausedSince : new Date(T0).toISOString())
    assert.equal(lane(env).pauseReminded, same ? true : undefined)
  })
}

test('#64 SC3 同一提交暂停：<=30 分钟不发，超过 30 分钟发一次 lane_pause_reminder（含仓/原因/开始时间/等待 PR/notifySessions），后续不重复发', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = [...greenBranchChecks(), { id: 950, name: 'verify', status: 'in_progress', conclusion: null, completed_at: null }]
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 3147)
  seedMivoItem(env.store, 3146)
  seedMivoItem(env.store, 3148)
  writeReqFile(env.store.dir, '01-req.json', { notify_session: LEAD_A, prs: [{ repo: MIVO, number: 3147 }] }, T0 - 5 * MIN)
  writeReqFile(env.store.dir, '02-notify.json', { schema: 'praise-merge/notify@1', notify_session: LEAD_A, prs: [{ repo: MIVO, number: 3146 }] }, T0 - 4 * MIN)

  // t=0：只发 lane_paused
  const r0 = await runTick({ ...env, now: T0 })
  assert.deepEqual(types(r0.events), ['lane_paused'])
  assert.equal(lane(env).pausedSince, new Date(T0).toISOString())
  assert.equal(lane(env).pauseReminded, undefined)

  // t=29m59s 与 t=30m00s：不发提醒
  assert.deepEqual(types((await runTick({ ...env, now: T0 + PAUSE_REMIND_MS - 1000 })).events), [])
  assert.deepEqual(types((await runTick({ ...env, now: T0 + PAUSE_REMIND_MS })).events), [])

  // t=30m01s：发一次 lane_pause_reminder
  const r31 = await runTick({ ...env, now: T0 + PAUSE_REMIND_MS + 1000 })
  assert.deepEqual(types(r31.events), [PAUSE_REMINDER_TYPE])
  assert.deepEqual(r31.events[0], {
    type: PAUSE_REMINDER_TYPE,
    repo: MIVO,
    reason: 'main_checks_not_green: aaaaaaaa verify=in_progress',
    since: new Date(T0).toISOString(),
    prs: [3146, 3147, 3148],
    notifySessions: [{ session: LEAD_A, prs: [3146, 3147] }],
  })
  assert.equal(lane(env).pauseReminded, true)

  // 后续轮次（35m、60m）不再重复发
  assert.deepEqual(types((await runTick({ ...env, now: T0 + 35 * MIN })).events), [])
  assert.deepEqual(types((await runTick({ ...env, now: T0 + 60 * MIN })).events), [])
})

test('#64 SC3 / #82 SC4 换检查明细保留计时，恢复后再暂停才重新计时', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = [...greenBranchChecks(), { id: 950, name: 'verify', status: 'in_progress', conclusion: null }]
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 1)

  // 第 1 次暂停 + 31m 触发提醒
  await runTick({ ...env, now: T0 })
  const first = await runTick({ ...env, now: T0 + 31 * MIN })
  assert.deepEqual(types(first.events), [PAUSE_REMINDER_TYPE])

  // 换检查明细要通知，但同一提交不重复提醒
  const tChange = T0 + 40 * MIN
  world.branchChecks[MIVO_MAIN] = [...greenBranchChecks(), { id: 951, name: 'lint', status: 'queued', conclusion: null }]
  const changed = await runTick({ ...env, now: tChange })
  assert.deepEqual(types(changed.events), ['lane_paused'])
  assert.equal(lane(env).pausedSince, new Date(T0).toISOString())
  assert.equal(lane(env).pauseReminded, true)
  assert.deepEqual(types((await runTick({ ...env, now: tChange + 20 * MIN })).events), [])
  const second = await runTick({ ...env, now: tChange + 31 * MIN })
  assert.deepEqual(types(second.events), [])
  assert.equal(lane(env).paused, 'main_checks_not_green: aaaaaaaa lint=queued')

  // 恢复后再以同一提交暂停：重新计时
  const tResume = tChange + 40 * MIN
  world.branchChecks[MIVO_MAIN] = greenBranchChecks()
  const resumed = await runTick({ ...env, now: tResume })
  assert.ok(types(resumed.events).includes('lane_resumed'))
  assert.equal(lane(env).paused, undefined)
  assert.equal(lane(env).pausedSince, undefined)
  assert.equal(lane(env).pauseReminded, undefined)

  const tPauseAgain = tResume + 10 * MIN
  seedMivoItem(env.store, 2)
  world.branchChecks[MIVO_MAIN] = [...greenBranchChecks(), { id: 952, name: 'lint', status: 'queued', conclusion: null }]
  assert.deepEqual(types((await runTick({ ...env, now: tPauseAgain })).events), ['lane_paused'])
  assert.deepEqual(types((await runTick({ ...env, now: tPauseAgain + 29 * MIN })).events), [])
  const third = await runTick({ ...env, now: tPauseAgain + 31 * MIN })
  assert.deepEqual(types(third.events), [PAUSE_REMINDER_TYPE])
  assert.equal(third.events[0].since, new Date(tPauseAgain).toISOString())
  assert.deepEqual(third.events[0].prs, [2])
})

test('#64 SC3 升级兼容：旧 lanes.json 只有 paused 字符串没有 pausedSince 时从当前轮起计时，不报错不误报', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = [...greenBranchChecks(), { id: 950, name: 'verify', status: 'in_progress', conclusion: null }]
  const env = await makeMivoEnv({ world })
  env.store.saveLanes({ [MIVO]: { paused: 'main_checks_not_green: aaaaaaaa verify=in_progress' } })

  const r0 = await runTick({ ...env, now: T0 })
  assert.deepEqual(types(r0.events), [])
  assert.equal(lane(env).pausedSince, new Date(T0).toISOString())

  const r31 = await runTick({ ...env, now: T0 + 31 * MIN })
  assert.deepEqual(types(r31.events), [PAUSE_REMINDER_TYPE])
  assert.deepEqual(r31.events[0].prs, [])
})

// ---------- SC4：notify_session 解析去重 + 复用飞书「Mivo」机器人与伙伴通道 ----------

test('#64 SC4 lookupNotifySessions：按最新文件为准、不回退旧地址、同会话去重、忽略坏 JSON、无文件时兜底队列字段', () => {
  const stateDir = makeTempDir()
  writeReqFile(stateDir, '1.json', { notify_session: LEAD_A, prs: [{ repo: MIVO.toUpperCase(), number: 10 }, { repo: MIVO, number: 11 }] }, T0)
  writeReqFile(stateDir, '2.json', { prs: [{ repo: MIVO, number: 11 }] }, T0 + MIN) // 最新文件无 notify_session：不回退 1.json
  writeReqFile(stateDir, '3.json', { schema: 'praise-merge/notify@1', notify_session: LEAD_A, prs: [{ repo: MIVO, number: 12 }] }, T0 + 2 * MIN)
  writeReqFile(stateDir, '4.json', { notify_session: LEAD_B, prs: [{ repo: MIVO, number: 13 }] }, T0 + 3 * MIN)
  writeReqFile(stateDir, '5-corrupt.json', '{bad json', T0 + 4 * MIN)

  const sessions = lookupNotifySessions({
    stateDir,
    repo: MIVO,
    pending: [
      { number: 13 },
      { number: 10 },
      { number: 11, notifySession: LEAD_A }, // 被 2.json 覆盖为空，不应回退
      { number: 12 },
      { number: 14, notifySession: LEAD_B }, // requests/ 里没有：兜底用队列条目里的 notifySession
      { number: 15 }, // 无 notify_session
    ],
  })
  assert.deepEqual(sessions, [
    { session: LEAD_A, prs: [10, 12] },
    { session: LEAD_B, prs: [13, 14] },
  ])
})

test('#64 SC4 toEventLines 透传 lane_pause_reminder 的 since、prs 与 notifySessions；飞书正文包含四要素', () => {
  const ev = {
    type: PAUSE_REMINDER_TYPE,
    repo: MIVO,
    reason: 'main_checks_not_green: 840a527b verify=in_progress',
    since: '2026-12-07T06:19:00.000Z',
    prs: [3146, 3147],
    notifySessions: [{ session: LEAD_A, prs: [3146, 3147] }],
  }
  const lines = toEventLines([ev])
  assert.equal(lines.length, 1)
  assert.deepEqual(JSON.parse(lines[0]), { ...ev, pr: null })

  const text = toPauseReminderText(ev)
  for (const piece of [MIVO, 'main_checks_not_green: 840a527b verify=in_progress', '2026-12-07T06:19:00.000Z', '#3146、#3147']) {
    assert.ok(text.includes(piece), `飞书正文缺少：${piece}`)
  }
  assert.match(text, /同一提交暂停超过 30 分钟仅提醒一次/)
  assert.ok(toPauseReminderText({ ...ev, prs: [] }).includes('等待中的 PR：无'))
})

async function withFeishuServer(fn) {
  const calls = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    calls.push({ path: req.url, body })
    const data = req.url.endsWith('/tenant_access_token/internal') ? { code: 0, tenant_access_token: 'tok' }
      : req.url.includes('/batch_get_id') ? { code: 0, data: { user_list: body.emails.map((email) => ({ email, user_id: `ou_${email.split('@')[0]}` })) } }
        : { code: 0 }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(data))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn({ api: `http://127.0.0.1:${port}`, calls })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

const secretCmd = (value) => JSON.stringify([process.execPath, '-e', value ? `process.stdout.write(${JSON.stringify(value)})` : 'process.exit(44)'])

function writeAppConfig(app) {
  const dir = makeTempDir()
  const keyPath = join(dir, 'key.pem')
  writeFileSync(keyPath, makePrivateKey())
  writeFileSync(join(dir, 'app.json'), JSON.stringify({ app_id: 1, key_path: keyPath, installations: { xindong: 1 }, shadow: true, ...app }))
  return dir
}

async function runCindyTick({ events, extraEnv = {} }) {
  const state = makeTempDir()
  const child = spawn(process.execPath, [join(root, 'scripts', 'cindy-tick.mjs')], {
    env: {
      ...process.env,
      CINDY_SCRIPT_PROTOCOL: '1',
      PRAISE_MERGE_STATE: state,
      PRAISE_MERGE_PARTNER_SESSION: 'dev::partner',
      PRAISE_MERGE_TICK_CMD: JSON.stringify([process.execPath, '-e', `process.stdout.write(${JSON.stringify(JSON.stringify({ shadow: false, events }))})`]),
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const frames = []
  child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'start', context: {} })}\n`)
  for await (const line of createInterface({ input: child.stdout })) {
    const frame = JSON.parse(line)
    frames.push(frame)
    if (frame.type === 'call') child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: frame.id, ok: true, result: { target_session_id: frame.params.target_session_id } })}\n`)
    if (frame.type === 'complete') child.stdin.end()
  }
  await new Promise((resolve) => child.on('close', resolve))
  const dispatch = frames.find((f) => f.type === 'call')
  const complete = frames.find((f) => f.type === 'complete')
  return { message: dispatch?.params?.message ?? '', summary: JSON.parse(complete.resultText) }
}

test('#64 SC4 脚本入口：lane_pause_reminder 复用飞书 Mivo 机器人发给用户，并叫醒伙伴带事件与结果（不含邮箱和密钥）', async () => {
  const ev = {
    type: PAUSE_REMINDER_TYPE,
    repo: MIVO,
    reason: 'main_checks_not_green: 840a527b verify=in_progress',
    since: '2026-12-07T06:19:00.000Z',
    prs: [3146, 3147],
    notifySessions: [{ session: LEAD_A, prs: [3146, 3147] }],
  }
  await withFeishuServer(async ({ api, calls }) => {
    const { message, summary } = await runCindyTick({
      events: [ev],
      extraEnv: { PRAISE_MERGE_CONFIG: writeAppConfig({ feishu: FEISHU }), PRAISE_MERGE_FEISHU_API: api, PRAISE_MERGE_FEISHU_SECRET_CMD: secretCmd(SECRET) },
    })
    const sends = calls.filter((c) => c.path.includes('/im/v1/messages'))
    assert.equal(sends.length, 1)
    assert.equal(sends[0].body.receive_id, 'ou_user')
    const sentText = JSON.parse(sends[0].body.content).text
    for (const piece of [MIVO, 'main_checks_not_green: 840a527b verify=in_progress', '2026-12-07T06:19:00.000Z', '#3146、#3147']) {
      assert.ok(sentText.includes(piece), piece)
    }
    assert.deepEqual(summary.feishu, [{ kind: 'pause_reminder', repo: MIVO, to: null, status: 'sent' }])
    assert.match(message, /"type":"lane_pause_reminder"/)
    assert.match(message, new RegExp(LEAD_A))
    assert.match(message, /飞书（Mivo 机器人）已发给用户：xindong\/mivo-canvas-plugin 车道暂停超时。/)
    for (const text of [message, JSON.stringify(summary)]) assert.ok(![EMAIL, SECRET].some((s) => text.includes(s)))
  })
})

test('#64 SC4 脚本入口：未配 feishu 或读不到密钥时记原因码且不发飞书请求，仍叫醒伙伴', async () => {
  const ev = { type: PAUSE_REMINDER_TYPE, repo: MIVO, reason: 'main_checks_not_green: 840a527b verify=in_progress', since: '2026-12-07T06:19:00.000Z', prs: [3146] }
  await withFeishuServer(async ({ api, calls }) => {
    const none = await runCindyTick({ events: [ev], extraEnv: { PRAISE_MERGE_CONFIG: writeAppConfig({}), PRAISE_MERGE_FEISHU_API: api, PRAISE_MERGE_FEISHU_SECRET_CMD: secretCmd(SECRET) } })
    assert.deepEqual(none.summary.feishu, [{ kind: 'pause_reminder', repo: MIVO, to: null, status: 'failed', code: 'not-configured' }])
    assert.match(none.message, /飞书（Mivo 机器人）没发给用户：xindong\/mivo-canvas-plugin 车道暂停超时，原因码 not-configured。/)

    const noCred = await runCindyTick({ events: [ev], extraEnv: { PRAISE_MERGE_CONFIG: writeAppConfig({ feishu: FEISHU }), PRAISE_MERGE_FEISHU_API: api, PRAISE_MERGE_FEISHU_SECRET_CMD: secretCmd(null) } })
    assert.deepEqual(noCred.summary.feishu, [{ kind: 'pause_reminder', repo: MIVO, to: null, status: 'failed', code: 'no-credential' }])
    assert.equal(calls.length, 0)
  })
})

test('#64 SC4 同轮同时有 integration_ci_red 与 lane_pause_reminder：只读一次钥匙串、只开一次飞书发送器、共用单一总超时预算', async () => {
  const redEv = {
    type: 'integration_ci_red',
    repo: MIVO,
    branch: MIVO_INT,
    head: MIVO_INT_SHA,
    reason: 'integration/x 99999999 verify=failure（在用的 PR：#1）',
    cause: { sha: MIVO_INT_SHA, pr: 77, author: 'alice', certain: true },
    owners: ['alice'],
  }
  const pauseEv = {
    type: PAUSE_REMINDER_TYPE,
    repo: MIVO,
    reason: 'main_checks_not_green: 840a527b verify=in_progress',
    since: '2026-12-07T06:19:00.000Z',
    prs: [3146, 3147],
    notifySessions: [{ session: LEAD_A, prs: [3146, 3147] }],
  }
  const rosterDir = makeTempDir()
  const rosterFile = join(rosterDir, 'README.md')
  writeFileSync(rosterFile, '| [@alice](https://github.com/alice) | Alice | alice@example.invalid | dev |\n')
  const countFile = join(makeTempDir(), 'keychain-count')
  const countingSecretCmd = JSON.stringify([
    process.execPath, '-e',
    `const fs=require('fs'),f=${JSON.stringify(countFile)};fs.writeFileSync(f,String((fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0)+1));process.stdout.write(${JSON.stringify(SECRET)})`,
  ])
  const configDir = writeAppConfig({ feishu: { ...FEISHU, roster_files: [rosterFile] } })

  await withFeishuServer(async ({ api, calls }) => {
    const { message, summary } = await runCindyTick({
      events: [redEv, pauseEv],
      extraEnv: { PRAISE_MERGE_CONFIG: configDir, PRAISE_MERGE_FEISHU_API: api, PRAISE_MERGE_FEISHU_SECRET_CMD: countingSecretCmd },
    })
    assert.equal(Number(readFileSync(countFile, 'utf8')), 1, '钥匙串只读一次')
    assert.equal(calls.filter((c) => c.path.endsWith('/tenant_access_token/internal')).length, 1, 'token 只换一次')
    assert.equal(calls.filter((c) => c.path.includes('/batch_get_id')).length, 1, 'open_id 只查一次')
    const sends = calls.filter((c) => c.path.includes('/im/v1/messages'))
    assert.equal(sends.length, 2)
    assert.deepEqual(sends.map((s) => s.body.receive_id), ['ou_alice', 'ou_user'])
    assert.deepEqual(summary.feishu, [
      { branch: MIVO_INT, to: 'alice', status: 'sent' },
      { kind: 'pause_reminder', repo: MIVO, to: null, status: 'sent' },
    ])
    assert.match(message, /飞书（Mivo 机器人）已发给 @alice：integration\/x CI 变红。/)
    assert.match(message, /飞书（Mivo 机器人）已发给用户：xindong\/mivo-canvas-plugin 车道暂停超时。/)
    for (const text of [message, JSON.stringify(summary)]) assert.ok(![EMAIL, 'alice@example.invalid', SECRET].some((s) => text.includes(s)))
  })

  // 飞书挂起时两类事件在同一个 totalTimeoutMs 内一并记 timeout，不翻倍等待也不重复读钥匙串
  const hangCountFile = join(makeTempDir(), 'hang-count')
  const hangSecretCmd = JSON.stringify([
    process.execPath, '-e',
    `const fs=require('fs'),f=${JSON.stringify(hangCountFile)};fs.writeFileSync(f,String((fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0)+1));process.stdout.write(${JSON.stringify(SECRET)})`,
  ])
  const hangingFetch = (_url, init) => new Promise((_, reject) => {
    const keep = setTimeout(() => {}, 60_000)
    init.signal.addEventListener('abort', () => { clearTimeout(keep); reject(init.signal.reason) })
  })
  const start = Date.now()
  const results = await notifyFeishu({
    env: { PRAISE_MERGE_CONFIG: configDir, PRAISE_MERGE_FEISHU_API: 'https://feishu.test', PRAISE_MERGE_FEISHU_SECRET_CMD: hangSecretCmd },
    red: [redEv],
    reminders: [pauseEv],
    fetchFn: hangingFetch,
    totalTimeoutMs: 60,
  })
  assert.ok(Date.now() - start < 500, '共用单一总超时，不翻倍等待')
  assert.equal(Number(readFileSync(hangCountFile, 'utf8')), 1, '挂起场景下钥匙串也只读一次')
  assert.deepEqual(results, [
    { branch: MIVO_INT, to: null, status: 'failed', code: 'timeout', targets: ['alice'] },
    { kind: 'pause_reminder', repo: MIVO, to: null, status: 'failed', code: 'timeout' },
  ])
})

// ---------- SC5：文档与实现一致 ----------

test('#64 SC5 运维手册、README 与总览同步写明脏 check run 判据和暂停 30 分钟提醒', () => {
  const ops = readFileSync(join(root, 'docs/operations.md'), 'utf8')
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const overview = readFileSync(join(root, 'docs/how-it-works.md'), 'utf8')
  for (const phrase of ['`conclusion` 与有效 `completed_at` 都已有值', '暂停超过 30 分钟', '`lane_pause_reminder`', '`notifySessions`', '`send_to_session`']) {
    assert.ok(ops.includes(phrase), `docs/operations.md 缺少：${phrase}`)
  }
  for (const phrase of ['`conclusion` 与有效 `completed_at` 都已有值', '`lane_pause_reminder`', '暂停超过 30 分钟', '`notify_session`']) {
    assert.ok(readme.includes(phrase), `README.md 缺少：${phrase}`)
  }
  for (const phrase of ['暂停超过 30 分钟', '飞书「Mivo」机器人', '`notify_session`']) {
    assert.ok(overview.includes(phrase), `docs/how-it-works.md 缺少：${phrase}`)
  }
})
