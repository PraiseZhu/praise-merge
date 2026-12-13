// #80：main 任一作业失败即判红、叫醒 BUILD、nightly 只通知、main-fix 放行、群文案、回放命令
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classifyBranchCi, readLatestNightlyRun, readRunAttemptJobs } from '../src/ci-watch.mjs'
import { toBuildNotifyConfig, toAppConfig } from '../src/policy.mjs'
import { toGroupBroadcast } from '../src/group-notice.mjs'
import { toBuildNotifyMessage } from '../scripts/cindy-tick.mjs'
import { runTick } from '../src/tick.mjs'
import { createFacts } from '../src/facts.mjs'
import { makePrivateKey, makeTempDir } from './helpers/fake-github.mjs'
import {
  MIVO, MIVO_MAIN, MIVO_HEAD, MIVO_CHECKS,
  greenBranchChecks, failedBranchChecks, pushWorkflowRun,
  labeledEvent, makeMivoEnv, makeMivoWorld, seedMivoItem,
} from './helpers/fake-mivo.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const loadFixture = (name) => JSON.parse(readFileSync(join(root, 'tests', 'fixtures', 'main-red', name), 'utf8'))
const ONE_FAILED = loadFixture('in-progress-one-failed.json')
const NO_FAILED = loadFixture('in-progress-no-failed.json')

const BUILD_SESSION = 'dev1::11111111-2222-4333-8444-555555555555'
const PARTNER_SESSION = 'partner-session-1'
const GROUP_CFG = { group_id: '22222222-2222-4333-8444-555555555555', name: 'Mivo插件开发', mentions: { alice: '33333333-2222-4333-8444-555555555555' } }
const GREEN_PARENT = '1'.repeat(40)
const mergedPull = (number, login, mergeSha, base = 'main') => ({ number, user: { login }, base: { ref: base }, merged_at: '2026-12-10T07:40:00Z', merge_commit_sha: mergeSha })

const ofType = (events, type) => events.filter((e) => e.type === type)
const merges = (env) => env.fake.calls.filter((c) => c.method === 'PUT' && c.path.endsWith('/merge'))

function makeConfigDir({ build_notify, cindy_group, feishu, keyPath = '/tmp/unused.pem', policy } = {}) {
  const dir = makeTempDir()
  writeFileSync(join(dir, 'app.json'), JSON.stringify({
    app_id: 5642127,
    key_path: keyPath,
    installations: { xindong: 179246286, praisezhu: 179246104 },
    shadow: true,
    ...(cindy_group ? { cindy_group } : {}),
    ...(feishu ? { feishu } : {}),
    ...(build_notify !== undefined ? { build_notify } : {}),
  }))
  writeFileSync(join(dir, 'policy.json'), JSON.stringify(policy ?? {
    repos: {
      [MIVO]: {
        lane: 'mivo',
        mivo_ci_workflow: 'checks.yml',
        required_checks: MIVO_CHECKS,
        checks_integration_id: 15368,
      },
    },
  }))
  return dir
}

// 扮演 Cindy script/1 宿主：捕获全部 sessions.dispatch 调用（区分 BUILD 与伙伴），可按目标控制成功/报错
function runCindyTick({ args = [], events = [], stateDir = makeTempDir(), configDir, extraEnv = {}, failTarget = null } = {}) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      CINDY_SCRIPT_PROTOCOL: '1',
      PRAISE_MERGE_STATE: stateDir,
      PRAISE_MERGE_CONFIG: configDir,
      PRAISE_MERGE_PARTNER_SESSION: PARTNER_SESSION,
      ...(args.length ? {} : { PRAISE_MERGE_TICK_CMD: JSON.stringify([process.execPath, '-e', `console.log(JSON.stringify(${JSON.stringify({ shadow: false, events })}))`]) }),
      ...extraEnv,
    }
    const child = spawn(process.execPath, [join(root, 'scripts', 'cindy-tick.mjs'), ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const dispatches = []
    let complete = null
    let stderr = ''
    child.stderr.on('data', (d) => { stderr += d })
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      if (!line.trim()) return
      const frame = JSON.parse(line)
      if (frame.type === 'call' && frame.method === 'sessions.dispatch') {
        dispatches.push(frame.params)
        const target = frame.params.target_session_id
        if (failTarget && target === failTarget) {
          child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: frame.id, ok: false, error: { code: 'DISPATCH_FAIL', message: 'simulated dispatch failure' } })}\n`)
        } else {
          child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: frame.id, ok: true, result: { target_session_id: target } })}\n`)
        }
      } else if (frame.type === 'complete') {
        complete = JSON.parse(frame.resultText)
        child.stdin.end()
      }
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, dispatches, complete, stderr, stateDir }))
    child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'start', context: { targetSessionId: PARTNER_SESSION } })}\n`)
  })
}

// 配置校验

test('#80 build_notify 配置解析：省略返回 null；合法写法全部解析；配了 main_fix_label 缺 main_fix_actors 或字段类型不对都报错', () => {
  assert.equal(toBuildNotifyConfig(undefined), null)
  assert.equal(toBuildNotifyConfig(null), null)
  const parsed = toBuildNotifyConfig({
    session: BUILD_SESSION,
    nightly_workflow: 'plugin-nightly.yml',
    main_fix_label: 'main-fix',
    main_fix_actors: ['praisebuild[bot]'],
  })
  assert.deepEqual(parsed, {
    session: BUILD_SESSION,
    nightlyWorkflow: 'plugin-nightly.yml',
    mainFixLabel: 'main-fix',
    mainFixActors: ['praisebuild[bot]'],
  })
  assert.deepEqual(toBuildNotifyConfig({ session: BUILD_SESSION }), {
    session: BUILD_SESSION,
    nightlyWorkflow: null,
    mainFixLabel: null,
    mainFixActors: [],
  })
  assert.throws(() => toBuildNotifyConfig('bad'), /build_notify 应为对象/)
  assert.throws(() => toBuildNotifyConfig({ session: '' }), /build_notify\.session/)
  assert.throws(() => toBuildNotifyConfig({ nightly_workflow: 'not-yaml.txt' }), /build_notify\.nightly_workflow/)
  assert.throws(() => toBuildNotifyConfig({ main_fix_label: 'main-fix' }), /build_notify\.main_fix_actors/)
  assert.throws(() => toBuildNotifyConfig({ main_fix_label: 'main-fix', main_fix_actors: [] }), /build_notify\.main_fix_actors/)

  const example = JSON.parse(readFileSync(join(root, 'config', 'app.example.json'), 'utf8'))
  const app = toAppConfig(example)
  assert.equal(app.buildNotify.nightlyWorkflow, 'plugin-nightly.yml')
  assert.equal(app.buildNotify.mainFixLabel, 'main-fix')
  assert.deepEqual(app.buildNotify.mainFixActors, ['praisebuild[bot]'])
})

// SC1：提前判红

test('#80 SC1 classifyBranchCi：in_progress 已有失败作业（failure/timed_out/startup_failure）即判红；无失败作业仍 pending', () => {
  const red = classifyBranchCi(ONE_FAILED.run, null, ONE_FAILED.jobs)
  assert.equal(red.state, 'red')
  assert.equal(red.runId, 48498875583)
  assert.equal(red.runAttempt, 1)
  assert.deepEqual(red.failedJobs, ['install-and-lint'])
  assert.equal(red.workflowName, 'Mivo checks')

  for (const conclusion of ['timed_out', 'startup_failure']) {
    const jobs = [{ id: 1, name: 'job-a', status: 'completed', conclusion }]
    const r = classifyBranchCi(ONE_FAILED.run, null, jobs)
    assert.equal(r.state, 'red', conclusion)
    assert.deepEqual(r.failedJobs, ['job-a'])
  }

  const pending = classifyBranchCi(NO_FAILED.run, null, NO_FAILED.jobs)
  assert.equal(pending.state, 'pending')
})

test('#80 readRunAttemptJobs：超过 10 页读不全且已读页无失败作业时抛错，已读页有失败作业时仍返回失败结果', async () => {
  const fullPages = (failedOnPage1) => ({
    request: async (_m, path) => {
      const page = Number(new URL(`https://api.github.com${path}`).searchParams.get('page'))
      const jobs = Array.from({ length: 100 }, (_, i) => ({
        id: (page - 1) * 100 + i + 1,
        name: `job-${page}-${i}`,
        status: 'completed',
        conclusion: failedOnPage1 && page === 1 && i === 0 ? 'failure' : 'success',
      }))
      return { total_count: 1050, jobs }
    },
  })
  await assert.rejects(
    readRunAttemptJobs({ client: fullPages(false), repo: MIVO, runId: 1, attempt: 1 }),
    /jobs 读不全：共 1050 个，只读到 1000 个/,
  )
  const partialWithFailure = await readRunAttemptJobs({ client: fullPages(true), repo: MIVO, runId: 1, attempt: 1 })
  assert.equal(partialWithFailure.length, 1000)
  assert.equal(classifyBranchCi(ONE_FAILED.run, null, partialWithFailure).state, 'red')
})

test('#80 SC1 Mivo 车道：用仿 12-10 夹具 in_progress + 1 个失败作业本轮即产出 main_ci_red 并暂停；同提交同尝试第二轮不重复；无失败作业不产出 main_ci_red', async () => {
  const head = ONE_FAILED.run.head_sha
  const world = makeMivoWorld({ mergeQueue: null, mainSha: head })
  world.mainRuns[head] = { ...ONE_FAILED.run }
  world.runAttemptJobs = { '48498875583:1': ONE_FAILED.jobs }
  world.commits[head] = { parents: [{ sha: GREEN_PARENT }], author: { login: 'alice' } }
  world.commitPulls[head] = [mergedPull(120, 'alice', head)]
  world.mainRuns[GREEN_PARENT] = { status: 'completed', conclusion: 'success' }
  world.branchChecks[GREEN_PARENT] = greenBranchChecks()
  world.workflowRuns[GREEN_PARENT] = [pushWorkflowRun()]

  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 1)

  // 第 1 轮：in_progress 但有失败作业 -> 立即判红并暂停
  const r1 = await runTick({ ...env, now: Date.now() })
  const reds1 = ofType(r1.events, 'main_ci_red')
  assert.equal(reds1.length, 1)
  assert.equal(reds1[0].runId, 48498875583)
  assert.equal(reds1[0].runAttempt, 1)
  assert.deepEqual(reds1[0].failedJobs, ['install-and-lint'])
  assert.equal(reds1[0].workflowName, 'Mivo checks')
  assert.equal(reds1[0].lastGreenSha, GREEN_PARENT)
  assert.deepEqual(reds1[0].mergedPrs, [120])
  assert.equal(ofType(r1.events, 'lane_paused').length, 1)
  assert.equal(merges(env).length, 0)

  // 第 2 轮：同一提交同一尝试仍在跑 -> 不重复产出 main_ci_red
  const r2 = await runTick({ ...env, now: Date.now() + 60_000 })
  assert.deepEqual(ofType(r2.events, 'main_ci_red'), [])

  // 第 3 轮：同一尝试跑完变成 completed/failure -> 仍不重复产出
  world.mainRuns[head] = { ...ONE_FAILED.run, status: 'completed', conclusion: 'failure' }
  world.branchChecks[head] = failedBranchChecks()
  world.workflowRuns[head] = [pushWorkflowRun()]
  const r3 = await runTick({ ...env, now: Date.now() + 120_000 })
  assert.deepEqual(ofType(r3.events, 'main_ci_red'), [])

  // 第 4 轮：重跑第 2 次尝试又失败 -> 再次产出 main_ci_red（runAttempt=2）
  world.mainRuns[head] = { ...ONE_FAILED.run, run_attempt: 2 }
  world.runAttemptJobs['48498875583:2'] = ONE_FAILED.jobs
  const r4 = await runTick({ ...env, now: Date.now() + 180_000 })
  const reds4 = ofType(r4.events, 'main_ci_red')
  assert.equal(reds4.length, 1)
  assert.equal(reds4[0].runAttempt, 2)

  // 对比：in_progress 且没有失败作业 -> 只暂停，不产出 main_ci_red
  const worldNoFail = makeMivoWorld({ mergeQueue: null, mainSha: head })
  worldNoFail.mainRuns[head] = { ...NO_FAILED.run }
  worldNoFail.runAttemptJobs = { '48498875583:1': NO_FAILED.jobs }
  const envNoFail = await makeMivoEnv({ world: worldNoFail })
  seedMivoItem(envNoFail.store, 1)
  const rNoFail = await runTick({ ...envNoFail, now: Date.now() })
  assert.equal(ofType(rNoFail.events, 'lane_paused').length, 1)
  assert.deepEqual(ofType(rNoFail.events, 'main_ci_red'), [])

  // 回归 P1-1：completed/failure 的运行里存在未在 branchChecks 出现的失败作业 -> 仍判红、暂停、不合并，且第二轮不重报
  const worldUncovered = makeMivoWorld({ mergeQueue: null, mainSha: head })
  worldUncovered.mainRuns[head] = { ...ONE_FAILED.run, status: 'completed', conclusion: 'failure' }
  worldUncovered.runAttemptJobs = { '48498875583:1': [{ id: 99, name: 'non-required-failing-job', status: 'completed', conclusion: 'failure' }] }
  worldUncovered.branchChecks[head] = greenBranchChecks()
  worldUncovered.workflowRuns[head] = [pushWorkflowRun()]
  const envUncovered = await makeMivoEnv({ world: worldUncovered })
  seedMivoItem(envUncovered.store, 1)
  const rUncov1 = await runTick({ ...envUncovered, now: Date.now() })
  assert.equal(merges(envUncovered).length, 0, '未覆盖的失败作业绝不能放行合并')
  assert.equal(ofType(rUncov1.events, 'lane_paused').length, 1)
  assert.deepEqual(ofType(rUncov1.events, 'main_ci_red').map((e) => e.failedJobs), [['non-required-failing-job']])
  const rUncov2 = await runTick({ ...envUncovered, now: Date.now() + 60_000 })
  assert.equal(merges(envUncovered).length, 0)
  assert.deepEqual(ofType(rUncov2.events, 'main_ci_red'), [], '同一提交同一尝试不重复产出')

  // 兼容 #57：completed/failure 运行的失败作业若已被同提交更新的绿色 check run 覆盖（重跑通过）-> 照常放行合并
  const worldSuperseded = makeMivoWorld({ mergeQueue: null, mainSha: head })
  worldSuperseded.mainRuns[head] = { ...ONE_FAILED.run, status: 'completed', conclusion: 'failure' }
  worldSuperseded.runAttemptJobs = { '48498875583:1': [{ id: 901, name: 'Analyze (python)', status: 'completed', conclusion: 'failure' }] }
  worldSuperseded.branchChecks[head] = greenBranchChecks()
  worldSuperseded.workflowRuns[head] = [pushWorkflowRun()]
  const envSuperseded = await makeMivoEnv({ world: worldSuperseded })
  seedMivoItem(envSuperseded.store, 1)
  const rSup = await runTick({ ...envSuperseded, now: Date.now() })
  assert.equal(merges(envSuperseded).length, 1)
  assert.deepEqual(ofType(rSup.events, 'main_ci_red'), [])
})

test('#80 Mivo 车道：completed/failure 且 check run 全绿时，读作业列表报错（500 或分页读不全）必须暂停、记 ci_watch_failed 且绝不合并', async () => {
  const head = ONE_FAILED.run.head_sha

  // 1) jobs 端点返回 500
  const world500 = makeMivoWorld({ mergeQueue: null, mainSha: head })
  world500.mainRuns[head] = { ...ONE_FAILED.run, status: 'completed', conclusion: 'failure' }
  world500.runAttemptJobsFail = { '48498875583:1': 500 }
  world500.branchChecks[head] = greenBranchChecks()
  world500.workflowRuns[head] = [pushWorkflowRun()]
  const env500 = await makeMivoEnv({ world: world500 })
  seedMivoItem(env500.store, 1)
  const r500 = await runTick({ ...env500, now: Date.now() })
  assert.equal(merges(env500).length, 0, '读作业列表返回 500 时绝不能放行合并')
  const paused500 = ofType(r500.events, 'lane_paused')
  assert.equal(paused500.length, 1)
  assert.match(paused500[0].reason, /^main_checks_not_green: .*main 读取作业列表失败/)
  assert.equal(ofType(r500.events, 'ci_watch_failed').length, 1)
  assert.deepEqual(ofType(r500.events, 'main_ci_red'), [])

  // 2) jobs 超过 10 页读不全（1050 个 job，前 10 页均为 success）
  const worldTrunc = makeMivoWorld({ mergeQueue: null, mainSha: head })
  worldTrunc.mainRuns[head] = { ...ONE_FAILED.run, status: 'completed', conclusion: 'failure' }
  worldTrunc.runAttemptJobs = {
    '48498875583:1': Array.from({ length: 1050 }, (_, i) => ({
      id: i + 1,
      name: `job-${i + 1}`,
      status: 'completed',
      conclusion: 'success',
    })),
  }
  worldTrunc.branchChecks[head] = greenBranchChecks()
  worldTrunc.workflowRuns[head] = [pushWorkflowRun()]
  const envTrunc = await makeMivoEnv({ world: worldTrunc })
  seedMivoItem(envTrunc.store, 1)
  const rTrunc = await runTick({ ...envTrunc, now: Date.now() })
  assert.equal(merges(envTrunc).length, 0, '作业列表超过 10 页读不全时绝不能放行合并')
  const pausedTrunc = ofType(rTrunc.events, 'lane_paused')
  assert.equal(pausedTrunc.length, 1)
  assert.match(pausedTrunc[0].reason, /jobs 读不全/)
  assert.equal(ofType(rTrunc.events, 'ci_watch_failed').length, 1)
  assert.deepEqual(ofType(rTrunc.events, 'main_ci_red'), [])
})

// SC2：叫醒 BUILD（main 变红 / 转绿 / 去重 / 没配不报错 / 抛错不影响伙伴）

test('#80 SC2 cindy-tick：main_ci_red 与带 alerted 的 lane_resumed 按约定格式叫醒 BUILD，同运行号+尝试号只发一次，没配不发，BUILD 抛错不影响伙伴', async () => {
  const head = ONE_FAILED.run.head_sha
  const redEv = {
    type: 'main_ci_red',
    repo: MIVO,
    branch: 'main',
    head,
    reason: `main ${head.slice(0, 8)} install-and-lint=failure`,
    runId: 48498875583,
    runAttempt: 1,
    runUrl: ONE_FAILED.run.html_url,
    workflowName: 'Mivo checks',
    failedJobs: ['install-and-lint'],
    lastGreenSha: GREEN_PARENT,
    mergedPrs: [118, 120],
    cause: { sha: head, pr: 120, author: 'alice', certain: true },
  }
  const resumedEv = {
    type: 'lane_resumed',
    repo: MIVO,
    head,
    reason: `main_ci_not_success: ${head.slice(0, 8)} in_progress/null`,
    since: '2026-12-10T07:48:12.000Z',
    alerted: true,
    runId: 48498875583,
    runAttempt: 2,
  }

  const configDir = makeConfigDir({ build_notify: { session: BUILD_SESSION }, cindy_group: GROUP_CFG })
  const stateDir = makeTempDir()

  // 1) main_ci_red：BUILD 与伙伴各自 1 次 dispatch
  const res1 = await runCindyTick({ events: [redEv], stateDir, configDir })
  assert.equal(res1.code, 0, res1.stderr)
  const buildCalls1 = res1.dispatches.filter((d) => d.target_session_id === BUILD_SESSION)
  const partnerCalls1 = res1.dispatches.filter((d) => d.target_session_id === PARTNER_SESSION)
  assert.equal(buildCalls1.length, 1)
  assert.equal(partnerCalls1.length, 1)
  const lines = buildCalls1[0].message.split('\n')
  assert.equal(lines[0], '[事故] Mivo main 变红 fdb209bc')
  assert.ok(lines[1].includes(ONE_FAILED.run.html_url))
  assert.ok(lines[1].includes('Mivo checks'))
  assert.ok(lines[1].includes('失败作业：install-and-lint'))
  assert.equal(lines[2], '运行号：48498875583 尝试：1')
  assert.equal(lines[3], '最后一次绿：11111111；之间合入：#118, #120')
  assert.equal(lines[4], '来源：合并伙伴')

  // 2) 同一运行号 + 尝试号再出现一次：BUILD 不重发
  const res2 = await runCindyTick({ events: [redEv], stateDir, configDir })
  assert.equal(res2.code, 0)
  assert.equal(res2.dispatches.filter((d) => d.target_session_id === BUILD_SESSION).length, 0)

  // 3) 带 alerted 的 main 转绿事件：发首行 [事故] Mivo main 已转绿
  const res3 = await runCindyTick({ events: [resumedEv], stateDir, configDir })
  assert.equal(res3.code, 0)
  const buildCalls3 = res3.dispatches.filter((d) => d.target_session_id === BUILD_SESSION)
  assert.equal(buildCalls3.length, 1)
  assert.deepEqual(buildCalls3[0].message.split('\n'), [
    '[事故] Mivo main 已转绿 fdb209bc',
    '运行号：48498875583 尝试：2',
  ])

  // 4) 没配 build_notify.session：不发 BUILD、不报错，伙伴照常收到
  const noBuildCfg = makeConfigDir({ cindy_group: GROUP_CFG })
  const res4 = await runCindyTick({ events: [redEv], configDir: noBuildCfg })
  assert.equal(res4.code, 0)
  assert.equal(res4.dispatches.filter((d) => d.target_session_id === BUILD_SESSION).length, 0)
  assert.equal(res4.dispatches.filter((d) => d.target_session_id === PARTNER_SESSION).length, 1)

  // 5) BUILD dispatch 抛错：伙伴照常被叫醒，退出码仍为 0；失败事件落盘到 pending-build-notify.json，下一轮空事件时重试送达且之后去重不重发
  const retryStateDir = makeTempDir()
  const res5 = await runCindyTick({ events: [redEv], stateDir: retryStateDir, configDir, failTarget: BUILD_SESSION })
  assert.equal(res5.code, 0)
  assert.equal(res5.dispatches.filter((d) => d.target_session_id === BUILD_SESSION).length, 1)
  assert.equal(res5.dispatches.filter((d) => d.target_session_id === PARTNER_SESSION).length, 1)
  assert.equal(res5.complete.dispatched, true)
  assert.ok(res5.complete.buildNotifyErrors?.length === 1)
  assert.equal(existsSync(join(retryStateDir, 'pending-build-notify.json')), true)

  const res5Retry = await runCindyTick({ events: [], stateDir: retryStateDir, configDir })
  assert.equal(res5Retry.code, 0)
  assert.equal(res5Retry.dispatches.filter((d) => d.target_session_id === BUILD_SESSION).length, 1, '下轮自动补发给 BUILD')
  assert.equal(res5Retry.dispatches.filter((d) => d.target_session_id === PARTNER_SESSION).length, 0, '不重发伙伴')
  assert.equal(existsSync(join(retryStateDir, 'pending-build-notify.json')), false, '送达后清掉待重发文件')

  const res5Dedup = await runCindyTick({ events: [redEv], stateDir: retryStateDir, configDir })
  assert.equal(res5Dedup.code, 0)
  assert.equal(res5Dedup.dispatches.filter((d) => d.target_session_id === BUILD_SESSION).length, 0, '送达后同一运行号+尝试号不再重发')
})

// SC3：nightly 变红只通知 BUILD，不暂停车道

test('#80 SC3 nightly 失败产出 main_nightly_red 且不暂停车道，同轮 PR 照常合并；cindy-tick 只叫醒 BUILD 不叫醒伙伴', async () => {
  const world = makeMivoWorld({ mergeQueue: null })
  const nightlyRun = {
    id: 5550001,
    name: 'Plugin Nightly',
    head_sha: MIVO_MAIN,
    status: 'completed',
    conclusion: 'failure',
    run_attempt: 1,
    html_url: 'https://github.com/example-org/example-plugin/actions/runs/5550001',
  }
  const prevGreenNightly = {
    id: 5540001,
    name: 'Plugin Nightly',
    head_sha: GREEN_PARENT,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
  }
  world.nightlyRuns = { 'plugin-nightly.yml': [nightlyRun, prevGreenNightly] }
  world.runAttemptJobs = { '5550001:1': [{ id: 1, name: 'nightly-e2e', status: 'completed', conclusion: 'failure' }] }
  world.commits[MIVO_MAIN] = { parents: [{ sha: GREEN_PARENT }], author: { login: 'PraiseZhu' } }
  world.commitPulls[MIVO_MAIN] = [mergedPull(88, 'PraiseZhu', MIVO_MAIN)]

  const env = await makeMivoEnv({ world, buildNotify: { nightlyWorkflow: 'plugin-nightly.yml' } })
  // readLatestNightlyRun 辅助函数可直接读取最新一轮 nightly
  const latestNightly = await readLatestNightlyRun({ client: env.client, repo: MIVO, workflow: 'plugin-nightly.yml' })
  assert.equal(latestNightly.id, 5550001)

  seedMivoItem(env.store, 1)
  const r1 = await runTick({ ...env, now: Date.now() })
  const nightlies = ofType(r1.events, 'main_nightly_red')
  assert.equal(nightlies.length, 1)
  assert.equal(nightlies[0].runId, 5550001)
  assert.equal(nightlies[0].runAttempt, 1)
  assert.deepEqual(nightlies[0].failedJobs, ['nightly-e2e'])
  assert.equal(nightlies[0].lastGreenSha, GREEN_PARENT)
  assert.deepEqual(nightlies[0].mergedPrs, [88])
  assert.equal(ofType(r1.events, 'lane_paused').length, 0, 'nightly 红不暂停车道')
  assert.equal(merges(env).length, 1, '同轮满足条件的 PR 照常合并')

  // 同一轮次再次 tick 不重复产出 main_nightly_red
  const r2 = await runTick({ ...env, now: Date.now() + 60_000 })
  assert.deepEqual(ofType(r2.events, 'main_nightly_red'), [])

  // cindy-tick：只叫醒 BUILD，首行为 [事故] Mivo nightly 变红，不叫醒伙伴
  const configDir = makeConfigDir({ build_notify: { session: BUILD_SESSION, nightly_workflow: 'plugin-nightly.yml' }, cindy_group: GROUP_CFG })
  const tickRes = await runCindyTick({ events: nightlies, configDir })
  assert.equal(tickRes.code, 0)
  assert.equal(tickRes.dispatches.length, 1)
  assert.equal(tickRes.dispatches[0].target_session_id, BUILD_SESSION)
  assert.equal(tickRes.dispatches[0].message.split('\n')[0], `[事故] Mivo nightly 变红 ${MIVO_MAIN.slice(0, 8)}`)
  assert.equal(tickRes.complete.wake, 0, 'nightly 不叫醒合并伙伴')
})

// SC4：main-fix 放行

test('#80 SC4 main 红暂停时：praisebuild[bot] 打的 main-fix PR 放行并走完其余门禁可合并；名单外操作者或无标签 PR 不处理；main_not_checked 与其他暂停原因不放行', async () => {
  const head = ONE_FAILED.run.head_sha
  const buildNotify = { mainFixLabel: 'main-fix', mainFixActors: ['praisebuild[bot]'] }

  // 1) main 因作业失败变红：PR #1 无标签、PR #2 名单外账号打 main-fix、PR #3 praisebuild[bot] 打 main-fix -> 仅 #3 合并
  const world = makeMivoWorld({ mergeQueue: null, mainSha: head })
  world.mainRuns[head] = { ...ONE_FAILED.run }
  world.runAttemptJobs = { '48498875583:1': ONE_FAILED.jobs }
  world.prs[1].rest.labels = []
  world.prs[2].rest.labels = [{ name: 'main-fix' }]
  world.prs[2].events = [labeledEvent('main-fix', 'random-colleague', 2001)]
  world.prs[3] = {
    rest: { number: 3, state: 'open', merged: false, draft: false, user: { login: 'PraiseZhu' }, base: { ref: 'main' }, head: { sha: MIVO_HEAD }, labels: [{ name: 'main-fix' }] },
    gql: { id: 'PR_3', mergeStateStatus: 'CLEAN', mergeQueueEntry: null },
    events: [labeledEvent('main-fix', 'praisebuild[bot]', 3001)],
  }
  const env = await makeMivoEnv({ world, buildNotify })
  seedMivoItem(env.store, 1)
  seedMivoItem(env.store, 2)
  seedMivoItem(env.store, 3)

  const r1 = await runTick({ ...env, now: Date.now() })
  assert.equal(ofType(r1.events, 'lane_paused').length, 1)
  assert.equal(ofType(r1.events, 'main_ci_red').length, 1)
  assert.deepEqual(merges(env).map((c) => c.path), [`/repos/${MIVO}/pulls/3/merge`])
  const items = env.store.loadQueue().items
  assert.equal(items.find((it) => it.number === 1).lastCheckedAt, undefined, '无 main-fix 标签的 PR 不处理')
  assert.equal(items.find((it) => it.number === 2).lastCheckedAt, undefined, '名单外操作者打的 main-fix PR 不处理')
  assert.equal(items.find((it) => it.number === 3).status, 'merged')

  // 2) 其余门禁照旧：带合法 main-fix 但有未解决讨论 -> 仍不合并
  const worldBlocked = makeMivoWorld({ mergeQueue: null, mainSha: head, threads: [{ isResolved: false }] })
  worldBlocked.mainRuns[head] = { ...ONE_FAILED.run }
  worldBlocked.runAttemptJobs = { '48498875583:1': ONE_FAILED.jobs }
  worldBlocked.prs[1].rest.labels = [{ name: 'main-fix' }]
  worldBlocked.prs[1].events = [labeledEvent('main-fix', 'praisebuild[bot]', 4001)]
  const envBlocked = await makeMivoEnv({ world: worldBlocked, buildNotify })
  seedMivoItem(envBlocked.store, 1)
  await runTick({ ...envBlocked, now: Date.now() })
  assert.equal(merges(envBlocked).length, 0)
  assert.match(envBlocked.store.loadQueue().items[0].reason, /threads_resolved/)

  // 3) 写前复核：检查通过后 main-fix 被摘掉 -> 拒绝写入
  const worldRemoved = makeMivoWorld({ mergeQueue: null, mainSha: head })
  worldRemoved.mainRuns[head] = { ...ONE_FAILED.run }
  worldRemoved.runAttemptJobs = { '48498875583:1': ONE_FAILED.jobs }
  worldRemoved.prs[1].rest.labels = [{ name: 'main-fix' }]
  worldRemoved.prs[1].events = [labeledEvent('main-fix', 'praisebuild[bot]', 5001)]
  // 第 1 次在 beforeItems 读，第 2 次在 process 读，第 3 次在 readPrChangeBeforeWrite 读：写前标签被摘
  let pullReads = 0
  const envRemoved = await makeMivoEnv({ world: worldRemoved, buildNotify })
  const origFetch = envRemoved.fake.fetchImpl
  const wrappedClient = {
    ...envRemoved.client,
    request: async (method, path, body, opts) => {
      const res = await envRemoved.client.request(method, path, body, opts)
      if (method === 'GET' && path === `/repos/${MIVO}/pulls/1`) {
        pullReads += 1
        if (pullReads >= 3) return { ...res, labels: [] }
      }
      return res
    },
  }
  assert.ok(origFetch)
  seedMivoItem(envRemoved.store, 1)
  await runTick({ ...envRemoved, clientFor: () => wrappedClient, now: Date.now() })
  assert.equal(merges(envRemoved).length, 0)
  assert.match(envRemoved.store.loadQueue().items[0].reason, /main_fix_label_missing/)

  // 4) 非 main 红暂停（in_progress 无失败作业）下 main-fix 不放行
  const worldPending = makeMivoWorld({ mergeQueue: null, mainSha: head })
  worldPending.mainRuns[head] = { ...NO_FAILED.run }
  worldPending.runAttemptJobs = { '48498875583:1': NO_FAILED.jobs }
  worldPending.prs[1].rest.labels = [{ name: 'main-fix' }]
  worldPending.prs[1].events = [labeledEvent('main-fix', 'praisebuild[bot]', 6001)]
  const envPending = await makeMivoEnv({ world: worldPending, buildNotify })
  seedMivoItem(envPending.store, 1)
  await runTick({ ...envPending, now: Date.now() })
  assert.equal(merges(envPending).length, 0)

  // 5) main_not_checked 路径（直接调用 mivo.process 且无 checkedMainSha）下 main-fix 不放行
  const worldUnchecked = makeMivoWorld({ mergeQueue: null })
  worldUnchecked.prs[1].rest.labels = [{ name: 'main-fix' }]
  worldUnchecked.prs[1].events = [labeledEvent('main-fix', 'praisebuild[bot]', 7001)]
  const envUnchecked = await makeMivoEnv({ world: worldUnchecked, buildNotify })
  seedMivoItem(envUnchecked.store, 1)
  const item = envUnchecked.store.loadQueue().items[0]
  const mivoLane = envUnchecked.lanes.get('mivo')
  const direct = await mivoLane.process({
    item,
    repoPolicy: envUnchecked.policy.repos[MIVO],
    laneState: {},
    client: envUnchecked.client,
    clientFor: envUnchecked.clientFor,
    facts: createFacts({ client: envUnchecked.client, repo: MIVO, number: 1 }),
    shadow: false,
  })
  assert.equal(direct.stopLane, true)
  assert.match(direct.reason, /^main_not_checked:/)
  assert.equal(merges(envUnchecked).length, 0)
})

// SC5：群播报正文

test('#80 SC5 main_ci_red 群播报正文含请大家先别手动合并 PR 与原因稍后在这条下面补上两句', () => {
  const b = toGroupBroadcast({
    type: 'main_ci_red',
    repo: MIVO,
    branch: 'main',
    head: ONE_FAILED.run.head_sha,
    reason: 'main fdb209bc install-and-lint=failure',
    cause: { sha: ONE_FAILED.run.head_sha, pr: 120, author: 'alice', certain: true },
  }, { groupId: GROUP_CFG.group_id, name: GROUP_CFG.name, mentions: GROUP_CFG.mentions })
  assert.ok(b.text.includes('请大家先别手动合并 PR'))
  assert.ok(b.text.includes('原因稍后在这条下面补上'))
  assert.deepEqual(b.mentionActorIds, [GROUP_CFG.mentions.alice])
})

// SC6：回放命令

test('#80 SC6 --replay-red <运行号> --attempt 1 在假 GitHub 下只叫醒 BUILD 1 次，不发群不发飞书，车道状态文件逐字节相同', async () => {
  const head = ONE_FAILED.run.head_sha
  const feishuCalls = []
  const ghRequests = []

  // 本地假飞书服务器（验证回放期间 0 次请求）
  const feishuServer = createServer((req, res) => {
    feishuCalls.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ code: 0 }))
  })
  await new Promise((resolve) => feishuServer.listen(0, '127.0.0.1', resolve))
  const feishuApi = `http://127.0.0.1:${feishuServer.address().port}`

  // 本地假 GitHub 服务器
  const ghServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    ghRequests.push(`${req.method} ${url.pathname}`)
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'POST' && url.pathname.endsWith('/access_tokens')) {
      return send(201, { token: 'fake-replay-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() })
    }
    if (url.pathname === `/repos/${MIVO}/actions/runs/48498875583/attempts/1`) {
      return send(200, { ...ONE_FAILED.run, status: 'completed', conclusion: 'failure' })
    }
    if (url.pathname === `/repos/${MIVO}/actions/runs/48498875583/attempts/1/jobs`) {
      return send(200, { total_count: ONE_FAILED.jobs.length, jobs: ONE_FAILED.jobs })
    }
    if (url.pathname === `/repos/${MIVO}/commits/${head}`) {
      return send(200, { parents: [{ sha: GREEN_PARENT }], author: { login: 'alice' } })
    }
    if (url.pathname === `/repos/${MIVO}/actions/workflows/checks.yml/runs` && url.searchParams.get('head_sha') === GREEN_PARENT) {
      return send(200, { workflow_runs: [{ id: 48490000001, status: 'completed', conclusion: 'success' }] })
    }
    if (url.pathname === `/repos/${MIVO}/commits/${head}/pulls`) {
      return send(200, [mergedPull(120, 'alice', head)])
    }
    return send(404, { message: `unexpected ${req.method} ${url.pathname}` })
  })
  await new Promise((resolve) => ghServer.listen(0, '127.0.0.1', resolve))
  const ghApi = `http://127.0.0.1:${ghServer.address().port}`

  try {
    const keyPath = join(makeTempDir(), 'test-app.pem')
    writeFileSync(keyPath, makePrivateKey(), { mode: 0o600 })
    const configDir = makeConfigDir({
      keyPath,
      cindy_group: GROUP_CFG,
      feishu: { app_id: 'cli_test', keychain_service: 'svc', keychain_account: 'acc', to_email: 'u@example.invalid' },
      build_notify: { session: BUILD_SESSION, nightly_workflow: 'plugin-nightly.yml', main_fix_label: 'main-fix', main_fix_actors: ['praisebuild[bot]'] },
    })
    const stateDir = makeTempDir()
    const lanesFile = join(stateDir, 'lanes.json')
    const initialLanes = Buffer.from(JSON.stringify({ [MIVO]: { checkedMainSha: GREEN_PARENT } }, null, 2) + '\n')
    writeFileSync(lanesFile, initialLanes)

    const res = await runCindyTick({
      args: ['--replay-red', '48498875583', '--attempt', '1'],
      stateDir,
      configDir,
      extraEnv: {
        PRAISE_MERGE_GITHUB_API: ghApi,
        PRAISE_MERGE_FEISHU_API: feishuApi,
        PRAISE_MERGE_FEISHU_SECRET_CMD: JSON.stringify([process.execPath, '-e', 'console.log("fake-secret")']),
      },
    })
    assert.equal(res.code, 0, res.stderr)
    assert.equal(res.dispatches.length, 1, '只调 1 次 sessions.dispatch')
    assert.equal(res.dispatches[0].target_session_id, BUILD_SESSION)
    assert.equal(res.dispatches[0].message.split('\n')[0], '[事故] Mivo main 变红 fdb209bc')
    assert.ok(res.dispatches[0].message.includes('失败作业：install-and-lint'))
    assert.ok(res.dispatches[0].message.includes('运行号：48498875583 尝试：1'))
    assert.ok(res.dispatches[0].message.includes('最后一次绿：11111111；之间合入：#120'))
    assert.ok(res.dispatches[0].message.includes('来源：合并伙伴'))
    assert.equal(feishuCalls.length, 0, '回放不发飞书')
    assert.equal(res.complete.replay, true)
    assert.equal(Buffer.compare(readFileSync(lanesFile), initialLanes), 0, '车道状态文件前后逐字节相同')
    assert.ok(ghRequests.every((r) => r.startsWith('GET ') || r.endsWith('/access_tokens')), '回放不发任何 GitHub 写请求')
  } finally {
    await new Promise((resolve) => feishuServer.close(resolve))
    await new Promise((resolve) => ghServer.close(resolve))
  }
})

// 文档核对

test('#80 文档：docs/operations.md 写明提前判红、叫醒 BUILD、nightly 只通知、main-fix 放行和回放命令', () => {
  const ops = readFileSync(join(root, 'docs', 'operations.md'), 'utf8')
  for (const phrase of [
    '提前判红',
    'GET /repos/{repo}/actions/runs/{id}/attempts/{n}/jobs',
    'build_notify',
    'main_nightly_red',
    'nightly 只通知、不暂停',
    '`main-fix` 放行',
    'main_not_checked',
    '--replay-red',
    '请大家先别手动合并 PR',
  ]) {
    assert.ok(ops.includes(phrase), `docs/operations.md 缺少：${phrase}`)
  }
  // 格式化无 PR 时输出「无」
  const msg = toBuildNotifyMessage({ type: 'main_ci_red', repo: MIVO, head: MIVO_MAIN, runId: 1, runAttempt: 1, failedJobs: ['lint'] })
  assert.ok(msg.includes('之间合入：无'))
})
