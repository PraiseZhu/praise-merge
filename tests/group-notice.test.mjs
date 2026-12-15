// 2026-12-10：所有人都要看的通知（main 变红、暂停超时、main 恢复）改发 Cindy 群「Mivo插件开发」，集成分支变红照旧飞书私聊。
// 脚本只生成「群播报」写进给伙伴的消息，由伙伴调 send_group_message 发；没配 cindy_group 时和以前完全一样。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { toAppConfig, toCindyGroupConfig } from '../src/policy.mjs'
import { toCiRedText, toPauseReminderText } from '../src/feishu.mjs'
import { isMainResume, toGroupBroadcast, toIdempotencyKey } from '../src/group-notice.mjs'
import { sendRedNotices } from '../src/red-notice.mjs'
import { toPartnerMessage } from '../scripts/cindy-tick.mjs'
import { runDoctor } from '../scripts/doctor.mjs'
import { makePrivateKey, makeTempDir } from './helpers/fake-github.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const MIVO = 'xindong/cindy-mivo-plugin'
const GROUP = '11111111-2222-4333-8444-555555555555'
const ALICE_ID = 'aaaaaaaa-2222-4333-8444-555555555555'
const KEY_RE = /^[a-zA-Z0-9_.:-]{8,160}$/
const GROUP_CFG = { group_id: GROUP, name: 'Mivo插件开发', mentions: { Alice: ALICE_ID } }
const MAIN_RED = { type: 'main_ci_red', repo: MIVO, pr: null, branch: 'main', reason: 'main aaaaaaaa CI=failure', head: 'a'.repeat(40), cause: { sha: 'a'.repeat(40), pr: 77, author: 'alice', certain: true } }
const INT_RED = { type: 'integration_ci_red', repo: MIVO, pr: null, branch: 'integration/x', reason: 'integration/x 99999999 smoke=failure（在用的 PR：#1）', head: '9'.repeat(40), owners: ['bob'], cause: { sha: '9'.repeat(40), pr: 5, author: 'bob', certain: true } }
const PAUSE = { type: 'lane_pause_reminder', repo: MIVO, reason: 'main_checks_not_green: aaaaaaaa CI=failure', since: '2026-12-10T01:02:03.000Z', prs: [7, 9] }
const RESUMED = { type: 'lane_resumed', repo: MIVO, reason: 'main_checks_not_green: aaaaaaaa CI=failure', since: '2026-12-10T01:02:03.000Z', alerted: true }
const cfg = toCindyGroupConfig(GROUP_CFG)

// 配置校验

test('cindy_group 配置：合法写法解析成 groupId / name / mentions（账号转小写）；不写是 null；name、mentions 可省', () => {
  assert.deepEqual(cfg, { groupId: GROUP, name: 'Mivo插件开发', mentions: { alice: ALICE_ID } })
  assert.deepEqual(toCindyGroupConfig({ group_id: GROUP }), { groupId: GROUP, name: null, mentions: {} })
  assert.equal(toCindyGroupConfig(undefined), null)
  const app = toAppConfig({ app_id: 1, key_path: '/k', installations: { x: 2 }, cindy_group: GROUP_CFG })
  assert.equal(app.cindyGroup.groupId, GROUP)
  assert.equal(toAppConfig({ app_id: 1, key_path: '/k', installations: { x: 2 } }).cindyGroup, null)
})

test('cindy_group 配置：缺 group_id、group_id 或 mentions 的值不是 UUID、name 或 mentions 类型不对都报错，并写清是哪个键', () => {
  assert.throws(() => toCindyGroupConfig({ name: 'x' }), /cindy_group\.group_id/)
  assert.throws(() => toCindyGroupConfig({ group_id: 'not-a-uuid' }), /cindy_group\.group_id 应为 UUID/)
  assert.throws(() => toCindyGroupConfig({ group_id: GROUP, mentions: { bob: 'xyz' } }), /cindy_group\.mentions\.bob 应为 UUID/)
  assert.throws(() => toCindyGroupConfig({ group_id: GROUP, mentions: [] }), /cindy_group\.mentions 应为对象/)
  assert.throws(() => toCindyGroupConfig({ group_id: GROUP, name: 5 }), /cindy_group\.name/)
  assert.throws(() => toCindyGroupConfig('x'), /cindy_group 应为对象/)
})

test('通知配置非严格模式（主引擎等用）：feishu 或 cindy_group 写坏按没配处理、另一段照常解析；默认严格模式（doctor 用）照样报错', () => {
  const base = { app_id: 1, key_path: '/k', installations: { x: 2 } }
  const badFeishu = { ...base, feishu: { app_id: '' }, cindy_group: GROUP_CFG }
  assert.throws(() => toAppConfig(badFeishu), /app\.json\.feishu\.app_id/)
  const lenient = toAppConfig(badFeishu, { strictNotify: false })
  assert.equal(lenient.feishu, null)
  assert.equal(lenient.cindyGroup.groupId, GROUP)
  const badGroup = toAppConfig({ ...base, cindy_group: { group_id: 'oops' } }, { strictNotify: false })
  assert.equal(badGroup.cindyGroup, null)
})

test('影子报告：feishu、cindy_group 都写坏时照常出报告（它不用这两段）', () => {
  const dir = writeConfig({ cindy_group: { group_id: 'oops' } }, { feishu: { app_id: '' } })
  const res = spawnSync(process.execPath, [join(root, 'scripts', 'shadow-report.mjs'), '--config', dir, '--json'], { env: { ...process.env, PRAISE_MERGE_STATE: makeTempDir() }, encoding: 'utf8', timeout: 20_000 })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(JSON.parse(res.stdout).day, 0)
})

test('红灯送达判定按事件逐条回调：两个仓的 main 一成一败只回调成功那条；通知对象有人没发出去、转兜底也失败时不算送达', async () => {
  const OTHER = 'xindong/mivo-canvas-plugin'
  const failing = new Set()
  const sender = { send: async (email) => (failing.has(email) ? { status: 'failed', code: 'send-99999' } : { status: 'sent' }) }
  const fallbackEmail = 'me@example.invalid'
  const evA = { ...MAIN_RED }
  const evB = { ...MAIN_RED, repo: OTHER, cause: { ...MAIN_RED.cause, author: 'bob' } }
  const plans = [
    { direct: [{ login: 'alice', email: 'alice@example.invalid' }], missed: [], culpritUnknown: false },
    { direct: [{ login: 'bob', email: 'bob@example.invalid' }], missed: [], culpritUnknown: false },
  ]
  failing.add('bob@example.invalid').add(fallbackEmail)
  const delivered = []
  const results = await sendRedNotices({ red: [evA, evB], plans, sender, fallbackEmail, onDelivered: (ev) => delivered.push(ev) })
  assert.deepEqual(delivered, [evA], '只有 A 仓送达；B 仓和兜底都没发出去')
  assert.ok(results.some((r) => r.branch === 'main' && r.status === 'sent'), '结果里确实有一条 main 发出去了（旧判定会因此误判 B 也送达）')

  // 同一条集成分支红灯：alice 发出去、bob 和兜底都失败 → 不算送达；兜底发出去 → 算送达
  const plan = { direct: [{ login: 'alice', email: 'alice@example.invalid' }, { login: 'bob', email: 'bob@example.invalid' }], missed: [], culpritUnknown: false }
  const partial = []
  await sendRedNotices({ red: [INT_RED], plans: [plan], sender, fallbackEmail, onDelivered: (ev) => partial.push(ev) })
  assert.deepEqual(partial, [])
  failing.delete(fallbackEmail)
  await sendRedNotices({ red: [INT_RED], plans: [plan], sender, fallbackEmail, onDelivered: (ev) => partial.push(ev) })
  assert.deepEqual(partial, [INT_RED])
})

// 正文、@、幂等键

test('群播报：main 变红正文首行请大家先别手动合并 PR 并接飞书原因、末尾换群通报；@ 弄红它的 PR 作者，对不上的账号记进 missed，机器人账号跳过；幂等键合规且稳定', () => {
  const b = toGroupBroadcast(MAIN_RED, cfg)
  const feishuLines = toCiRedText(MAIN_RED).split('\n')
  const groupLines = b.text.split('\n')
  assert.equal(groupLines[0], 'main 的检查红了，合并伙伴已暂停自动合并。请大家先别手动合并 PR，原因稍后在这条下面补上，转绿后会再通知。')
  assert.deepEqual(groupLines.slice(1, -1), feishuLines.slice(0, -1))
  assert.equal(groupLines.at(-1), '（合并伙伴自动通报）')
  assert.equal(feishuLines.at(-1), '（合并伙伴自动通知，在这里回复没人收得到）', '飞书那条保持原样')
  assert.equal(b.groupId, GROUP)
  assert.deepEqual(b.mentionActorIds, [ALICE_ID])
  assert.deepEqual(b.missed, [])
  assert.equal(b.idempotencyKey, `pm.main-red.${MIVO.replace('/', '.')}.${'a'.repeat(12)}`)
  assert.match(b.idempotencyKey, KEY_RE)
  assert.equal(toGroupBroadcast(MAIN_RED, cfg).idempotencyKey, b.idempotencyKey, '同一事件键相同')
  assert.notEqual(toGroupBroadcast({ ...MAIN_RED, head: 'b'.repeat(40) }, cfg).idempotencyKey, b.idempotencyKey)
  const stranger = toGroupBroadcast({ ...MAIN_RED, cause: { ...MAIN_RED.cause, author: 'carol' } }, cfg)
  assert.deepEqual([stranger.mentionActorIds, stranger.missed], [[], ['carol']])
  const bot = toGroupBroadcast({ ...MAIN_RED, cause: { ...MAIN_RED.cause, author: 'praise-qa[bot]' } }, cfg)
  assert.deepEqual([bot.mentionActorIds, bot.missed], [[], []])
  assert.deepEqual(toGroupBroadcast({ ...MAIN_RED, cause: null }, cfg).mentionActorIds, [])
})

test('群播报：暂停超时只换末尾说明（保留只提醒一次的意思），不 @ 人；恢复一句话带 actions 链接，不 @ 人；键按暂停开始时间区分', () => {
  const p = toGroupBroadcast(PAUSE, cfg)
  assert.deepEqual(p.text.split('\n').slice(0, -1), toPauseReminderText(PAUSE).split('\n').slice(0, -1))
  assert.equal(p.text.split('\n').at(-1), '（同一提交暂停超过 30 分钟仅提醒一次；合并伙伴自动通报）')
  assert.deepEqual(p.mentionActorIds, [])
  assert.equal(p.idempotencyKey, `pm.pause.${MIVO.replace('/', '.')}.2026-12-10T01:02:03.000Z`)
  assert.match(p.idempotencyKey, KEY_RE)
  const r = toGroupBroadcast(RESUMED, cfg)
  assert.equal(r.text.split('\n')[0], `Mivo main 已转全绿，合并通道恢复：${MIVO}`)
  assert.ok(r.text.includes(`https://github.com/${MIVO}/actions?query=branch%3Amain`))
  assert.deepEqual(r.mentionActorIds, [])
  assert.match(r.idempotencyKey, KEY_RE)
  assert.equal(r.idempotencyKey, toGroupBroadcast(RESUMED, cfg).idempotencyKey)
  assert.notEqual(r.idempotencyKey, toGroupBroadcast({ ...RESUMED, since: '2026-12-10T05:00:00.000Z' }, cfg).idempotencyKey)
})

test('幂等键：不允许的字符换成 .，超长截到 160', () => {
  assert.equal(toIdempotencyKey('a/b', 'c d'), 'pm.a.b.c.d')
  const long = toIdempotencyKey('x'.repeat(300))
  assert.equal(long.length, 160)
  assert.match(long, KEY_RE)
})

test('恢复只在之前因 main 检查没全绿暂停、且这次暂停期间发过告警时才发群', () => {
  assert.equal(isMainResume(RESUMED), true)
  assert.equal(isMainResume({ ...RESUMED, reason: 'main_ci_not_success: aaaaaaaa x' }), true)
  assert.equal(isMainResume({ ...RESUMED, alerted: undefined }), false, '正常合入未发过红灯或超时告警不发')
  assert.equal(isMainResume({ ...RESUMED, reason: 'something_else' }), false)
  assert.equal(isMainResume({ type: 'lane_resumed', repo: MIVO }), false, '没有原因（旧事件）不发')
})

// 给伙伴的消息

test('给伙伴的消息：每条群播报一段，格式固定；没有群播报时和原来逐字一样', () => {
  const lines = [JSON.stringify(MAIN_RED)]
  const head = ['praise-merge 事件（1 条）', '```jsonl', ...lines, '```', '按 praise-merge 仓 docs/operations.md「伙伴怎么处理事件」通知用户。']
  assert.equal(toPartnerMessage(lines, { shadow: false }), head.join('\n'))
  const b = toGroupBroadcast({ ...MAIN_RED, cause: { ...MAIN_RED.cause, author: 'carol' } }, cfg)
  const message = toPartnerMessage(lines, { shadow: false, group: [b], groupName: cfg.name })
  assert.equal(message, [...head,
    '【群播报】发到 Cindy 群「Mivo插件开发」',
    `group_id: ${GROUP}`,
    `idempotency_key: ${b.idempotencyKey}`,
    'mention_actor_ids: []',
    '没 @ 到：@carol（群成员表里没有）',
    '正文：', '~~~text', b.text, '~~~'].join('\n'))
  const withMention = toPartnerMessage(lines, { shadow: false, group: [toGroupBroadcast(MAIN_RED, cfg)], groupName: cfg.name })
  assert.ok(withMention.includes(`mention_actor_ids: ["${ALICE_ID}"]`))
  assert.ok(!withMention.includes('没 @ 到'))
})

// 脚本入口（扮演 Cindy 宿主，飞书用本机假服务器）

// failWhen(text)：返回 true 的消息按飞书报错（code 99999）回，用来模拟部分发送失败；失败的请求也记进 calls
async function withFeishuServer(fn, { failWhen = () => false } = {}) {
  const calls = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      const path = req.url.split('?')[0]
      const parsed = JSON.parse(body || '{}')
      calls.push({ path, body: parsed })
      const failed = path === '/im/v1/messages' && failWhen(JSON.parse(parsed.content).text)
      const data = path.endsWith('/tenant_access_token/internal') ? { code: 0, tenant_access_token: 'tok' }
        : path.endsWith('/batch_get_id') ? { code: 0, data: { user_list: parsed.emails.map((email) => ({ email, user_id: `ou_${email.split('@')[0]}` })) } }
          : failed ? { code: 99999, msg: 'fake failure' } : { code: 0 }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn({ api: `http://127.0.0.1:${server.address().port}`, calls })
  } finally {
    server.close()
  }
}

const FEISHU = { app_id: 'cli_x', keychain_service: 's', keychain_account: 'a', to_email: 'someone@example.invalid' }
function writeConfig(extra, { keyPath = '/k', feishu = FEISHU } = {}) {
  const dir = makeTempDir()
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'app.json'), JSON.stringify({ app_id: 1, key_path: keyPath, installations: { xindong: 2 }, shadow: false, ...(feishu !== undefined ? { feishu } : {}), ...extra }))
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({ repos: { [MIVO]: { lane: 'mivo', merge_method: 'squash', required_checks: ['review-pr'] } } }))
  return dir
}
const secretCmd = JSON.stringify([process.execPath, '-e', 'process.stdout.write("s3cret")'])
const sendsOf = (calls) => calls.filter((c) => c.path === '/im/v1/messages').map((c) => JSON.parse(c.body.content).text)

async function runAsHost({ events = null, stateDir = makeTempDir(), dispatchMode = 'ok', keepStdinOpen = false, extraEnv = {} }) {
  const child = spawn(process.execPath, [join(root, 'scripts', 'cindy-tick.mjs')], {
    env: {
      ...process.env, CINDY_SCRIPT_PROTOCOL: '1', PRAISE_MERGE_STATE: stateDir, PRAISE_MERGE_PARTNER_SESSION: 'dev::partner',
      ...(events !== null ? { PRAISE_MERGE_TICK_CMD: JSON.stringify([process.execPath, '-e', `process.stdout.write(${JSON.stringify(JSON.stringify({ shadow: false, events }))})`]) } : {}),
      PRAISE_MERGE_FEISHU_SECRET_CMD: secretCmd,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d })
  const frames = []
  child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'start', context: {} })}\n`)
  for await (const line of createInterface({ input: child.stdout })) {
    const frame = JSON.parse(line)
    frames.push(frame)
    if (frame.type === 'call') {
      if (dispatchMode === 'ok') {
        child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: frame.id, ok: true, result: { target_session_id: frame.params.target_session_id } })}\n`)
      } else if (dispatchMode === 'error') {
        child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: frame.id, ok: false, error: { code: 'TIMEOUT', message: 'dispatch timed out' } })}\n`)
      } else if (dispatchMode === 'close') {
        child.stdin.end()
      }
    }
    if (frame.type === 'complete' && !keepStdinOpen) child.stdin.end()
  }
  const code = await new Promise((resolve) => child.on('close', resolve))
  const call = frames.find((f) => f.type === 'call')
  const complete = frames.find((f) => f.type === 'complete')
  return { code, stderr, stateDir, message: call?.params.message ?? null, summary: complete ? JSON.parse(complete.resultText) : null }
}

test('脚本入口：配了群时 main 变红、暂停超时、恢复都只进群播报，不调飞书；集成分支变红照旧走飞书', async () => {
  await withFeishuServer(async ({ api, calls }) => {
    const { message, summary } = await runAsHost({
      events: [MAIN_RED, PAUSE, RESUMED],
      extraEnv: { PRAISE_MERGE_CONFIG: writeConfig({ cindy_group: GROUP_CFG }), PRAISE_MERGE_FEISHU_API: api },
    })
    assert.equal(calls.length, 0, '一个飞书请求都没有')
    assert.equal(summary.feishu, undefined)
    assert.equal(summary.group, 3)
    assert.equal((message.match(/【群播报】/g) ?? []).length, 3)
    assert.ok(!message.includes('飞书（Mivo 机器人）'))
    assert.ok(message.includes(`mention_actor_ids: ["${ALICE_ID}"]`))
    assert.ok(message.includes('（合并伙伴自动通报）'))
    assert.ok(!message.includes('在这里回复没人收得到'))
  })
  await withFeishuServer(async ({ api, calls }) => {
    const { message, summary } = await runAsHost({
      events: [MAIN_RED, INT_RED],
      extraEnv: { PRAISE_MERGE_CONFIG: writeConfig({ cindy_group: GROUP_CFG }), PRAISE_MERGE_FEISHU_API: api },
    })
    assert.ok(sendsOf(calls).length >= 1, '集成分支变红照旧发飞书')
    assert.ok(sendsOf(calls).every((t) => !t.includes('Mivo CI 变红：main\n')), '飞书里没有 main 那条')
    assert.equal(summary.group, 1)
    assert.equal((message.match(/【群播报】/g) ?? []).length, 1)
    assert.match(message, /飞书（Mivo 机器人）已发给.*integration\/x CI 变红/)
  })
})

test('脚本入口：没配 cindy_group 时和以前完全一样（飞书发 main 变红和暂停超时，没有群播报，恢复不通报）', async () => {
  await withFeishuServer(async ({ api, calls }) => {
    const { message, summary } = await runAsHost({
      events: [MAIN_RED, PAUSE, RESUMED],
      extraEnv: { PRAISE_MERGE_CONFIG: writeConfig({}), PRAISE_MERGE_FEISHU_API: api },
    })
    const texts = sendsOf(calls)
    assert.ok(texts.some((t) => t.includes('Mivo CI 变红：main')))
    assert.ok(texts.some((t) => t.includes('合并车道暂停超时')))
    assert.ok(texts.every((t) => !t.includes('合并伙伴自动通报')))
    assert.equal(summary.group, undefined)
    assert.ok(!message.includes('【群播报】'))
    assert.ok(!message.includes('群播报没配好'))
  })
})

test('脚本入口：恢复的原因不是 main 检查没全绿时不发群；群配置写坏时变红和暂停超时仍发飞书，并在消息里写原因', async () => {
  await withFeishuServer(async ({ api, calls }) => {
    const odd = await runAsHost({
      events: [{ ...RESUMED, reason: 'something_else' }],
      extraEnv: { PRAISE_MERGE_CONFIG: writeConfig({ cindy_group: GROUP_CFG }), PRAISE_MERGE_FEISHU_API: api },
    })
    assert.equal(odd.summary.group, undefined)
    assert.ok(!odd.message.includes('【群播报】'))
    const bad = await runAsHost({
      events: [MAIN_RED, PAUSE, RESUMED],
      extraEnv: { PRAISE_MERGE_CONFIG: writeConfig({ cindy_group: { group_id: 'oops' } }), PRAISE_MERGE_FEISHU_API: api },
    })
    const texts = sendsOf(calls)
    assert.ok(texts.some((t) => t.includes('Mivo CI 变红：main')), '变红照发飞书')
    assert.ok(texts.some((t) => t.includes('合并车道暂停超时')), '暂停超时照发飞书')
    assert.equal(bad.summary.group, undefined)
    assert.match(bad.message, /Cindy 群播报没配好（app\.json\.cindy_group\.group_id 应为 UUID/)
    assert.ok(!bad.message.includes('【群播报】'))
  })
})

test('脚本入口：这一轮没有要发群的事件时不读群配置，消息不变', async () => {
  const { message, summary } = await runAsHost({
    events: [{ type: 'merged', repo: MIVO, pr: 3, head: 'h' }],
    extraEnv: { PRAISE_MERGE_CONFIG: join(makeTempDir(), 'missing') },
  })
  assert.equal(summary.group, undefined)
  assert.ok(!message.includes('群播报'))
})

test('脚本入口：真实 bin/praise-merge tick 在 cindy_group 写错时不崩溃，main 变红仍退回飞书（doctor 仍报配置错）；feishu 写坏不影响合法群播报', async () => {
  const keyPath = join(makeTempDir(), 'key.pem')
  writeFileSync(keyPath, makePrivateKey(), { mode: 0o600 })
  const badGroupDir = writeConfig({ cindy_group: { group_id: 'oops' } }, { keyPath })
  const docResults = await runDoctor({ configDir: badGroupDir })
  assert.equal(docResults[0].ok, false)
  assert.match(docResults[0].detail, /cindy_group\.group_id/)

  const ghCalls = []
  const ghServer = createServer((req, res) => {
    const pathname = req.url.split('?')[0]
    ghCalls.push(pathname)
    const reply = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (pathname === '/app/installations/2/access_tokens') return reply(201, { token: 'gh-tok', expires_at: new Date(Date.now() + 3600_000).toISOString() })
    if (pathname === `/repos/${MIVO}/pulls`) return reply(200, [])
    if (pathname === `/repos/${MIVO}/rules/branches/main`) return reply(200, [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'review-pr', integration_id: null }] } }])
    if (pathname === `/repos/${MIVO}/branches/main`) return reply(200, { commit: { sha: 'a'.repeat(40) } })
    if (pathname === `/repos/${MIVO}/actions/workflows/ci.yml/runs`) return reply(200, { workflow_runs: [{ id: 1, status: 'completed', conclusion: 'failure' }] })
    if (pathname === `/repos/${MIVO}/actions/runs`) return reply(200, { total_count: 1, workflow_runs: [{ id: 1, check_suite_id: 1, event: 'push' }] })
    if (pathname.endsWith('/check-runs')) return reply(200, { total_count: 1, check_runs: [{ id: 10, name: 'test', status: 'completed', conclusion: 'failure', app: { id: 15368, slug: 'github-actions' }, check_suite: { id: 1 } }] })
    if (pathname.endsWith('/status')) return reply(200, { state: 'pending', statuses: [] })
    if (pathname.endsWith('/commits/' + 'a'.repeat(40))) return reply(200, { sha: 'a'.repeat(40), parents: [] })
    if (pathname.endsWith('/pulls')) return reply(200, [{ number: 77, merge_commit_sha: 'a'.repeat(40), user: { login: 'alice' } }])
    return reply(404, {})
  })
  await new Promise((resolve) => ghServer.listen(0, '127.0.0.1', resolve))
  const preload = join(makeTempDir(), 'gh-preload.mjs')
  const ghBase = `http://127.0.0.1:${ghServer.address().port}`
  writeFileSync(preload, `const f=globalThis.fetch;globalThis.fetch=(u,i)=>f(String(u).startsWith('https://api.github.com')?${JSON.stringify(ghBase)}+String(u).slice(22):u,i)\n`)
  try {
    await withFeishuServer(async ({ api, calls }) => {
      const stateDir = makeTempDir()
      writeFileSync(join(stateDir, 'lanes.json'), JSON.stringify({ [MIVO]: { checkedMainSha: '0'.repeat(40) } }))
      const { code, message, summary } = await runAsHost({
        stateDir,
        extraEnv: {
          PRAISE_MERGE_CONFIG: badGroupDir,
          PRAISE_MERGE_FEISHU_API: api,
          NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        },
      })
      assert.equal(code, 0)
      assert.equal(summary.ok, true)
      assert.ok(ghCalls.some((p) => p.endsWith('/branches/main')), '确实跑了真实 bin/praise-merge tick')
      assert.ok(sendsOf(calls).some((t) => t.includes('Mivo CI 变红：main')), '真实入口下 main 变红照常退回飞书')
      assert.match(message, /Cindy 群播报没配好（app\.json\.cindy_group\.group_id 应为 UUID/)
    })

    // 反过来：feishu 写坏、cindy_group 合法，真实主引擎照常跑完，main 变红进群播报
    await withFeishuServer(async ({ api, calls }) => {
      const stateDir = makeTempDir()
      writeFileSync(join(stateDir, 'lanes.json'), JSON.stringify({ [MIVO]: { checkedMainSha: '0'.repeat(40) } }))
      const { code, stderr, message, summary } = await runAsHost({
        stateDir,
        extraEnv: {
          PRAISE_MERGE_CONFIG: writeConfig({ cindy_group: GROUP_CFG }, { keyPath, feishu: { app_id: '' } }),
          PRAISE_MERGE_FEISHU_API: api,
          NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        },
      })
      assert.equal(code, 0, stderr)
      assert.equal(summary.ok, true)
      assert.equal(summary.group, 1)
      assert.equal(calls.length, 0)
      assert.match(message, /【群播报】[\s\S]*Mivo CI 变红：main/)
      assert.ok(!message.includes('Cindy 群播报没配好'))
    })
  } finally {
    ghServer.close()
  }

  await withFeishuServer(async ({ api, calls }) => {
    const badFeishuDir = writeConfig({ cindy_group: GROUP_CFG }, { feishu: { app_id: '' } })
    const { code, message, summary } = await runAsHost({
      events: [MAIN_RED, PAUSE, RESUMED, INT_RED],
      extraEnv: { PRAISE_MERGE_CONFIG: badFeishuDir, PRAISE_MERGE_FEISHU_API: api },
    })
    assert.equal(code, 0)
    assert.equal(calls.length, 0)
    assert.equal(summary.group, 3)
    assert.ok(!message.includes('Cindy 群播报没配好'), 'feishu 写坏不连累合法 cindy_group')
    assert.match(message, /integration\/x CI 变红，原因码 config-unreadable/)
  })
})

test('脚本入口：sessions.dispatch 失败时 main_ci_red 与暂停超时立即退回飞书，未发事件保留到下一轮重派，心跳记错，stdin 不挂死', async () => {
  await withFeishuServer(async ({ api, calls }) => {
    const stateDir = makeTempDir()
    const cfgDir = writeConfig({ cindy_group: GROUP_CFG })
    const r1 = await runAsHost({
      events: [MAIN_RED, PAUSE, RESUMED, INT_RED],
      stateDir,
      dispatchMode: 'error',
      keepStdinOpen: true,
      extraEnv: { PRAISE_MERGE_CONFIG: cfgDir, PRAISE_MERGE_FEISHU_API: api },
    })
    assert.equal(r1.code, 1)
    assert.equal(r1.summary, null)
    const texts = sendsOf(calls)
    assert.ok(texts.some((t) => t.includes('Mivo CI 变红：main') && t.includes('Cindy 群播报派发失败，改走飞书兜底')))
    assert.ok(texts.some((t) => t.includes('合并车道暂停超时') && t.includes('同一提交暂停超过 30 分钟仅提醒一次；Cindy 群播报派发失败，改走飞书兜底')))
    assert.ok(texts.some((t) => t.includes('Mivo CI 变红：integration/x')))
    const hb1 = JSON.parse(readFileSync(join(stateDir, 'heartbeat.json'), 'utf8'))
    assert.equal(hb1.lastResult, 'error')
    assert.equal(hb1.consecutiveFailures, 1)
    const pending1 = JSON.parse(readFileSync(join(stateDir, 'pending-dispatch.json'), 'utf8'))
    assert.deepEqual(pending1.lines.map((l) => JSON.parse(l).type), ['lane_resumed'])
    assert.deepEqual(pending1.feishuSent, [])

    // 下一轮 tick 无新事件，sessions.dispatch 恢复后重派之前未送达的 lane_resumed 并清掉 pending 文件
    const r2 = await runAsHost({
      events: [],
      stateDir,
      dispatchMode: 'ok',
      extraEnv: { PRAISE_MERGE_CONFIG: cfgDir, PRAISE_MERGE_FEISHU_API: api },
    })
    assert.equal(r2.code, 0)
    assert.equal(r2.summary.group, 1)
    assert.equal(r2.summary.dispatched, true)
    assert.match(r2.message, /Mivo main 已转全绿，合并通道恢复/)
    assert.equal(existsSync(join(stateDir, 'pending-dispatch.json')), false)
  })

  // 宿主关闭管道且无飞书配置时，main_ci_red 同样保留在 pending-dispatch.json 等下一轮重派，连续失败计数递增
  const stateDir = makeTempDir()
  const noFeishuCfg = writeConfig({ cindy_group: GROUP_CFG }, { feishu: undefined })
  const closed = await runAsHost({
    events: [MAIN_RED],
    stateDir,
    dispatchMode: 'close',
    extraEnv: { PRAISE_MERGE_CONFIG: noFeishuCfg },
  })
  assert.equal(closed.code, 1)
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'heartbeat.json'), 'utf8')).consecutiveFailures, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'pending-dispatch.json'), 'utf8')).lines.map((l) => JSON.parse(l).type), ['main_ci_red'])
  const recovered = await runAsHost({
    events: [],
    stateDir,
    dispatchMode: 'ok',
    extraEnv: { PRAISE_MERGE_CONFIG: noFeishuCfg },
  })
  assert.equal(recovered.code, 0)
  assert.equal(recovered.summary.group, 1)
  assert.match(recovered.message, /Mivo CI 变红：main/)
  assert.equal(existsSync(join(stateDir, 'pending-dispatch.json')), false)
})

test('脚本入口：带 notifySessions 的暂停超时在叫醒失败时只发一次飞书；之后每轮重派只为通知 lead，不再发飞书也不进群播报', async () => {
  const PAUSE_LEAD = { ...PAUSE, notifySessions: [{ session: 'lead-1', prs: [7] }] }
  const pauseSends = (calls) => sendsOf(calls).filter((t) => t.includes('合并车道暂停超时')).length
  // 配了群：连续两轮叫醒失败，第三轮恢复
  await withFeishuServer(async ({ api, calls }) => {
    const stateDir = makeTempDir()
    const extraEnv = { PRAISE_MERGE_CONFIG: writeConfig({ cindy_group: GROUP_CFG }), PRAISE_MERGE_FEISHU_API: api }
    await runAsHost({ events: [PAUSE_LEAD], stateDir, dispatchMode: 'error', keepStdinOpen: true, extraEnv })
    const pending = JSON.parse(readFileSync(join(stateDir, 'pending-dispatch.json'), 'utf8'))
    assert.equal(pending.lines.length, 1)
    assert.deepEqual(pending.feishuSent, pending.lines, '飞书兜底已送达，记下来')
    await runAsHost({ events: [], stateDir, dispatchMode: 'error', keepStdinOpen: true, extraEnv })
    const r3 = await runAsHost({ events: [], stateDir, dispatchMode: 'ok', extraEnv })
    assert.equal(pauseSends(calls), 1, '三轮下来飞书只发了一次')
    assert.equal(r3.summary.group, undefined)
    assert.ok(!r3.message.includes('【群播报】'), '已用飞书送达，恢复后不再补发群')
    assert.match(r3.message, /lead-1/)
    assert.match(r3.message, /上一轮已发给用户：xindong\/cindy-mivo-plugin 车道暂停超时/)
    assert.equal(existsSync(join(stateDir, 'pending-dispatch.json')), false)
  })
  // 没配群：第一轮照常发飞书、叫醒失败，第二轮恢复时不再发第二条
  await withFeishuServer(async ({ api, calls }) => {
    const stateDir = makeTempDir()
    const extraEnv = { PRAISE_MERGE_CONFIG: writeConfig({}), PRAISE_MERGE_FEISHU_API: api }
    await runAsHost({ events: [PAUSE_LEAD], stateDir, dispatchMode: 'error', keepStdinOpen: true, extraEnv })
    const r2 = await runAsHost({ events: [], stateDir, dispatchMode: 'ok', extraEnv })
    assert.equal(pauseSends(calls), 1)
    assert.equal(r2.summary.feishu, undefined)
    assert.match(r2.message, /lead-1/)
  })
})

test('脚本入口：两个仓的 main 同轮变红、叫醒失败，飞书兜底一成一败时只放下成功的那条，失败的留到下一轮', async () => {
  const OTHER = 'xindong/mivo-canvas-plugin'
  const RED_OTHER = { ...MAIN_RED, repo: OTHER, head: 'b'.repeat(40) }
  await withFeishuServer(async ({ api }) => {
    const stateDir = makeTempDir()
    await runAsHost({
      events: [MAIN_RED, RED_OTHER],
      stateDir,
      dispatchMode: 'error',
      keepStdinOpen: true,
      extraEnv: { PRAISE_MERGE_CONFIG: writeConfig({ cindy_group: GROUP_CFG }), PRAISE_MERGE_FEISHU_API: api },
    })
    const pending = JSON.parse(readFileSync(join(stateDir, 'pending-dispatch.json'), 'utf8'))
    assert.deepEqual(pending.lines.map((l) => JSON.parse(l).repo), [OTHER])
    assert.deepEqual(pending.feishuSent, [])
  }, { failWhen: (text) => text.includes(OTHER) })
})

test('文档：伙伴说明书和 README 写明群播报的发法、失败处理，事件表三行都指向它', () => {
  const ops = readFileSync(join(root, 'docs', 'operations.md'), 'utf8')
  const section = ops.slice(ops.indexOf('### Cindy 群播报（2026-12-10 起）'), ops.indexOf('### CI 变红飞书通知'))
  for (const phrase of ['所有人都要看的信息发 Cindy 群', '`send_group_message`', '`as_teammate: true`', '`idempotency_key`', '`mention_actor_ids`', '不改用用户身份发、不改发飞书', '`integration_ci_red`', '`cindy_group.group_id`', '没 @ 到']) {
    assert.ok(section.includes(phrase), phrase)
  }
  for (const type of ['`lane_paused` / `lane_resumed`', '`lane_pause_reminder`', '`main_ci_red` / `integration_ci_red`']) {
    const row = ops.split('\n').find((l) => l.startsWith(`| ${type} |`))
    assert.ok(row?.includes('【群播报】') && row.includes('send_group_message') && row.includes('同一个 `idempotency_key` 重试一次'), type)
  }
  assert.ok(ops.includes('main 变红改发 Cindy 群，不再发飞书'))
  assert.ok(readFileSync(join(root, 'README.md'), 'utf8').includes('`cindy_group`'))
  assert.ok(readFileSync(join(root, 'config', 'app.example.json'), 'utf8').includes('"cindy_group"'))
})
