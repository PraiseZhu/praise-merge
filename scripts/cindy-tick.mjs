#!/usr/bin/env node
// Cindy 定时任务（script 模式，零 token）的入口：每轮跑一次 `praise-merge tick`，写心跳；
// 有要人看的事件或健康告警时，用 sessions.dispatch 叫醒合并伙伴，否则安静结束。
//
// stdout 只能写 cindy-script/1 协议帧；调试输出一律走 stderr。
// 环境变量：
//   PRAISE_MERGE_STATE / PRAISE_MERGE_CONFIG：同 bin/praise-merge
//   PRAISE_MERGE_PARTNER_SESSION：伙伴任务 id；不设时用宿主 start 帧 context 里的绑定任务
//   PRAISE_MERGE_TICK_CMD：测试用，JSON 数组形式的 tick 命令；默认 [node, bin/praise-merge, tick]
//   PRAISE_MERGE_FEISHU_SECRET_CMD / PRAISE_MERGE_FEISHU_API：测试用，见 notifyCiRed
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recordRound } from '../src/heartbeat.mjs'
import { toEventLines } from '../src/events.mjs'
import { RED_EVENT_TYPES } from '../src/ci-watch.mjs'
import { toAppConfig } from '../src/policy.mjs'
import { FEISHU_API, openFeishuSender } from '../src/feishu.mjs'
import { sendRedNotices, toFeishuNote, toRedNoticePlan, toRoundFailure } from '../src/red-notice.mjs'
import { PAUSE_REMINDER_TYPE, sendPauseReminders, toPauseFeishuNote, toPauseRoundFailure } from '../src/pause-notice.mjs'
import { selectStateDir, createStore } from '../src/queue.mjs'

const PROTOCOL = 'cindy-script/1'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const TICK_TIMEOUT_MS = 150_000

function createChannel() {
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  let nextId = 1
  const write = (frame) => process.stdout.write(`${JSON.stringify({ protocol: PROTOCOL, ...frame })}\n`)
  const read = async () => {
    for (;;) {
      const { value, done } = await lines.next()
      if (done) throw new Error('宿主关闭了协议通道')
      if (!value.trim()) continue
      const frame = JSON.parse(value)
      if (!['cindy-script/1', 'xdt-maker-script/1'].includes(frame.protocol)) throw new Error(`不支持的协议: ${frame.protocol}`)
      return frame
    }
  }
  return {
    async start() {
      const frame = await read()
      if (frame.type !== 'start') throw new Error(`期望 start 帧，实际 ${frame.type}`)
      return frame.context ?? {}
    },
    async call(method, params) {
      const id = `pm-${nextId++}`
      write({ type: 'call', id, method, params })
      const res = await read()
      if (res.type !== 'call_result' || res.id !== id) throw new Error('宿主回了不对应的帧')
      if (!res.ok) throw new Error(`${res.error?.code ?? 'INTERNAL'}: ${res.error?.message ?? 'host call failed'}`)
      return res.result
    },
    complete(resultText) {
      write({ type: 'complete', resultText, primarySessionId: null })
    },
  }
}

function runTickOnce(env) {
  const cmd = env.PRAISE_MERGE_TICK_CMD ? JSON.parse(env.PRAISE_MERGE_TICK_CMD) : [process.execPath, join(root, 'bin', 'praise-merge'), 'tick']
  const res = spawnSync(cmd[0], cmd.slice(1), { env, encoding: 'utf8', timeout: TICK_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })
  if (res.stderr) process.stderr.write(res.stderr)
  if (res.error) return { ok: false, error: res.error.message }
  if (res.status !== 0) return { ok: false, error: (res.stderr || `exit ${res.status}`).trim().split('\n').pop() }
  try {
    return { ok: true, result: JSON.parse(res.stdout.trim().split('\n').pop()) }
  } catch {
    return { ok: false, error: 'tick 输出不是 JSON' }
  }
}

// CI 变红（#48）与车道暂停超时（#64）：脚本已用飞书「Mivo」机器人发过，给伙伴的消息里写明每条的结果，伙伴在会话里转告（暂停超时还通知带 notify_session 的 lead）
// feishu：notifyCiRed / notifyPauseReminders 的返回值汇总；这一轮没有要发飞书的事件时不传
export function toPartnerMessage(lines, { shadow, feishu = null }) {
  const notes = (feishu ?? []).map((item) => (item.kind === 'pause_reminder' ? toPauseFeishuNote(item) : toFeishuNote(item)))
  return [
    `praise-merge 事件（${lines.length} 条${shadow ? '，影子模式' : ''}）`,
    '```jsonl',
    ...lines,
    '```',
    '按 praise-merge 仓 docs/operations.md「伙伴怎么处理事件」通知用户。',
    ...notes,
  ].join('\n')
}

function readFeishuConfig(env) {
  try {
    const configDir = env.PRAISE_MERGE_CONFIG || join(root, 'config')
    const feishu = toAppConfig(JSON.parse(readFileSync(join(configDir, 'app.json'), 'utf8'))).feishu
    return feishu ? { feishu, error: null } : { feishu: null, error: 'not-configured' }
  } catch {
    return { feishu: null, error: 'config-unreadable' }
  }
}

// CI 红灯事件逐条用飞书「Mivo」机器人发私聊（#48）。发给谁（#53）：弄红它的 PR 作者、集成分支负责人（事件里的 cause、owners），
// GitHub 账号按 feishu.roster_files 的名册对到公司邮箱；没通知到的才转给 feishu.to_email（用户）。规则见 src/red-notice.mjs。
// 只在这一轮有红灯时调用：读 app.json 的 feishu 段、读名册文件、读 Mini 钥匙串里的应用密钥、发飞书。
// 结果每个收件人一条，只有分支、GitHub 账号、状态和原因码，没有邮箱。准备阶段就失败（没配置、读不到密钥、取不到 token、查人失败）时
// 每条红灯记一条，写明本该通知哪些账号（toRoundFailure）。
// 测试用环境变量：PRAISE_MERGE_FEISHU_SECRET_CMD（JSON 数组形式的读密钥命令）、PRAISE_MERGE_FEISHU_API（飞书接口地址）
export async function notifyCiRed({ env, red, fetchFn = fetch }) {
  const each = (code) => toRoundFailure(red, code)
  const { feishu, error } = readFeishuConfig(env)
  if (error) return each(error)
  const rosterTexts = readRosterTexts(feishu.rosterFiles)
  const plans = red.map((ev) => toRedNoticePlan(ev, { rosterTexts }))
  const sender = await openFeishuSender({
    fetchFn,
    apiBase: env.PRAISE_MERGE_FEISHU_API || FEISHU_API,
    appId: feishu.appId,
    appSecret: readKeychainSecret(env, feishu),
    emails: [...plans.flatMap((plan) => plan.direct.map((target) => target.email)), feishu.toEmail],
  })
  if (sender.error) return each(sender.error)
  return sendRedNotices({ red, plans, sender, fallbackEmail: feishu.toEmail })
}

// 车道暂停超时提醒（#64）：复用飞书「Mivo」机器人私聊通道直接发给用户（feishu.to_email）。
export async function notifyPauseReminders({ env, reminders, fetchFn = fetch }) {
  const each = (code) => toPauseRoundFailure(reminders, code)
  const { feishu, error } = readFeishuConfig(env)
  if (error) return each(error)
  const sender = await openFeishuSender({
    fetchFn,
    apiBase: env.PRAISE_MERGE_FEISHU_API || FEISHU_API,
    appId: feishu.appId,
    appSecret: readKeychainSecret(env, feishu),
    emails: [feishu.toEmail],
  })
  if (sender.error) return each(sender.error)
  return sendPauseReminders({ reminders, sender, toEmail: feishu.toEmail })
}

// 名册正文：读得到的文件各算一份。读不到的跳过；一份都读不到时通知对象全部按「名册读不到」转给兜底收件人
function readRosterTexts(files) {
  return files.flatMap((file) => {
    try {
      return [readFileSync(file, 'utf8')]
    } catch {
      return []
    }
  })
}

// Mini 钥匙串里的应用密钥（和审查机熔断通知同一条目）；读不到返回 null（发送时记 no-credential）
function readKeychainSecret(env, feishu) {
  const cmd = env.PRAISE_MERGE_FEISHU_SECRET_CMD
    ? JSON.parse(env.PRAISE_MERGE_FEISHU_SECRET_CMD)
    : ['security', 'find-generic-password', '-a', feishu.keychainAccount, '-s', feishu.keychainService, '-w']
  const res = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', timeout: 10_000 })
  const secret = res.status === 0 ? res.stdout.trim() : ''
  return secret || null
}

async function main() {
  const env = process.env
  if (env.CINDY_SCRIPT_PROTOCOL !== '1' && env.XDT_MAKER_SCRIPT_PROTOCOL !== '1') {
    process.stderr.write('必须在 Cindy script 调度下运行，拒绝空跑\n')
    process.exitCode = 1
    return
  }
  const channel = createChannel()
  const context = await channel.start()
  const stateDir = selectStateDir(env)
  createStore(stateDir) // 确保目录存在

  const round = runTickOnce(env)
  const { alerts } = recordRound(stateDir, round)
  const lines = [...toEventLines(round.result?.events), ...toEventLines(alerts)]
  const summary = { ok: round.ok, shadow: round.result?.shadow ?? null, disabled: round.result?.disabled ?? false, events: round.result?.events?.length ?? 0, wake: lines.length, error: round.error ?? null }

  // CI 变红（#48）与车道暂停超时（#64）先发飞书，结果写进本轮结果和给伙伴的消息；两类都没有时不读配置、不读钥匙串、不发请求
  const parsed = lines.map((line) => JSON.parse(line))
  const red = parsed.filter((ev) => RED_EVENT_TYPES.has(ev.type))
  const pauseReminders = parsed.filter((ev) => ev.type === PAUSE_REMINDER_TYPE)
  const feishuList = [
    ...(red.length ? await notifyCiRed({ env, red }) : []),
    ...(pauseReminders.length ? await notifyPauseReminders({ env, reminders: pauseReminders }) : []),
  ]
  const feishu = feishuList.length ? feishuList : null
  if (feishu) summary.feishu = feishu

  if (lines.length > 0) {
    const target = env.PRAISE_MERGE_PARTNER_SESSION || context.targetSessionId || context.target_session_id
    if (!target) throw new Error('不知道该叫醒哪个伙伴：没设 PRAISE_MERGE_PARTNER_SESSION，宿主 context 里也没有绑定任务')
    const receipt = await channel.call('sessions.dispatch', { target_session_id: target, message: toPartnerMessage(lines, { shadow: summary.shadow, feishu }) })
    summary.dispatched = receipt?.target_session_id === target
  }
  channel.complete(JSON.stringify(summary))
  if (!round.ok) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`cindy-tick: ${err.message}\n`)
    process.exitCode = 1
  })
}
