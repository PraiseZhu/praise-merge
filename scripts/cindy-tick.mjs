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
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readHeartbeat, recordRound, writeHeartbeat } from '../src/heartbeat.mjs'
import { toEventLines } from '../src/events.mjs'
import { RED_EVENT_TYPES } from '../src/ci-watch.mjs'
import { toCindyGroupConfig, toFeishuConfig } from '../src/policy.mjs'
import { FEISHU_API, openFeishuSender } from '../src/feishu.mjs'
import { sendRedNotices, toFeishuNote, toRedNoticePlan, toRoundFailure } from '../src/red-notice.mjs'
import { PAUSE_REMINDER_TYPE, sendPauseReminders, toPauseFeishuNote, toPauseRoundFailure } from '../src/pause-notice.mjs'
import { isGroupEvent, isMainResume, MAIN_RED_TYPE, toGroupBroadcast, toGroupSection } from '../src/group-notice.mjs'
import { selectStateDir, createStore } from '../src/queue.mjs'

const PROTOCOL = 'cindy-script/1'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const TICK_TIMEOUT_MS = 150_000

function createChannel() {
  const rl = createInterface({ input: process.stdin })
  const lines = rl[Symbol.asyncIterator]()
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
    close() {
      rl.close()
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
// group：toGroupBroadcast 的返回值列表（配了 cindy_group 时的群播报），groupName 是群名；groupNote：群配置读不到或格式错时的一行原因
export function toPartnerMessage(lines, { shadow, feishu = null, group = [], groupName = null, groupNote = null }) {
  const notes = (feishu ?? []).map((item) => (item.kind === 'pause_reminder' ? toPauseFeishuNote(item) : toFeishuNote(item)))
  return [
    `praise-merge 事件（${lines.length} 条${shadow ? '，影子模式' : ''}）`,
    '```jsonl',
    ...lines,
    '```',
    '按 praise-merge 仓 docs/operations.md「伙伴怎么处理事件」通知用户。',
    ...notes,
    ...(groupNote ? [groupNote] : []),
    ...group.map((b) => toGroupSection(b, groupName)),
  ].join('\n')
}

// 读一次 app.json，飞书和群配置独立校验：一边写坏不影响另一边（飞书不连累合法群播报，群配置写错也不连累飞书）。
// 返回 { feishu, feishuError, group, groupError }：feishuError 是 not-configured / config-unreadable；groupError 是给人看的一句原因，没写群配置时两者都是 null
function readAppConfig(env) {
  let raw
  try {
    const configDir = env.PRAISE_MERGE_CONFIG || join(root, 'config')
    raw = JSON.parse(readFileSync(join(configDir, 'app.json'), 'utf8'))
  } catch {
    return { feishu: null, feishuError: 'config-unreadable', group: null, groupError: 'app.json 读不到或不是合法 JSON' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { feishu: null, feishuError: 'config-unreadable', group: null, groupError: 'app.json 不是对象' }
  }
  let feishu = null
  let feishuError = null
  try {
    feishu = toFeishuConfig(raw.feishu)
    if (!feishu) feishuError = 'not-configured'
  } catch {
    feishuError = 'config-unreadable'
  }
  let group = null
  let groupError = null
  try {
    group = toCindyGroupConfig(raw.cindy_group)
  } catch (err) {
    groupError = err.message
  }
  return { feishu, feishuError, group, groupError }
}

function readFeishuConfig(env) {
  const { feishu, feishuError } = readAppConfig(env)
  return feishu ? { feishu, error: null } : { feishu: null, error: feishuError }
}

// 同轮飞书统一发送（#48、#53、#64）：CI 红灯与车道暂停超时共享一次配置读取、一次钥匙串读取、一次 openFeishuSender
//（单轮共用同一份 FEISHU_TOTAL_TIMEOUT_MS 预算，token 只换一次、邮箱一次查完去重），避免同轮并存两类事件时预算翻倍。
// 测试用环境变量：PRAISE_MERGE_FEISHU_SECRET_CMD（JSON 数组形式的读密钥命令）、PRAISE_MERGE_FEISHU_API（飞书接口地址）
export async function notifyFeishu({ env, red = [], reminders = [], fetchFn = fetch, totalTimeoutMs, redFooter, pauseFooter } = {}) {
  if (red.length === 0 && reminders.length === 0) return null
  const failAll = (code) => [...toRoundFailure(red, code), ...toPauseRoundFailure(reminders, code)]
  const { feishu, error } = readFeishuConfig(env)
  if (error) return failAll(error)
  const plans = red.length ? red.map((ev) => toRedNoticePlan(ev, { rosterTexts: readRosterTexts(feishu.rosterFiles) })) : []
  const sender = await openFeishuSender({
    fetchFn,
    apiBase: env.PRAISE_MERGE_FEISHU_API || FEISHU_API,
    appId: feishu.appId,
    appSecret: readKeychainSecret(env, feishu),
    emails: [...plans.flatMap((plan) => plan.direct.map((target) => target.email)), feishu.toEmail],
    ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
  })
  if (sender.error) return failAll(sender.error)
  return [
    ...(red.length ? await sendRedNotices({ red, plans, sender, fallbackEmail: feishu.toEmail, footer: redFooter }) : []),
    ...(reminders.length ? await sendPauseReminders({ reminders, sender, toEmail: feishu.toEmail, footer: pauseFooter }) : []),
  ]
}

// 兼容既有单独调用入口：薄包装到同轮统一的 notifyFeishu
export const notifyCiRed = ({ env, red, fetchFn = fetch }) => notifyFeishu({ env, red, fetchFn })
export const notifyPauseReminders = ({ env, reminders, fetchFn = fetch }) => notifyFeishu({ env, reminders, fetchFn })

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

const PENDING_FILE = 'pending-dispatch.json'

function readPendingLines(stateDir) {
  const file = join(stateDir, PENDING_FILE)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((line) => typeof line === 'string' && line.trim()) : []
  } catch {
    return []
  }
}

function writePendingLines(stateDir, lines) {
  const file = join(stateDir, PENDING_FILE)
  if (!lines.length) {
    if (existsSync(file)) unlinkSync(file)
    return
  }
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(lines, null, 2)}\n`)
  renameSync(tmp, file)
}

function isDeliveredByFeishu(ev, feishuResults) {
  if (!feishuResults?.length) return false
  if (RED_EVENT_TYPES.has(ev.type)) return feishuResults.some((r) => r.branch === ev.branch && r.status === 'sent')
  if (ev.type === PAUSE_REMINDER_TYPE) {
    return !ev.notifySessions?.length && feishuResults.some((r) => r.kind === 'pause_reminder' && r.repo === ev.repo && r.status === 'sent')
  }
  return false
}

async function main() {
  const env = process.env
  if (env.CINDY_SCRIPT_PROTOCOL !== '1' && env.XDT_MAKER_SCRIPT_PROTOCOL !== '1') {
    process.stderr.write('必须在 Cindy script 调度下运行，拒绝空跑\n')
    process.exitCode = 1
    return
  }
  const channel = createChannel()
  try {
    const context = await channel.start()
    const stateDir = selectStateDir(env)
    createStore(stateDir) // 确保目录存在

    const prevHeartbeat = readHeartbeat(stateDir)
    const round = runTickOnce(env)
    const { heartbeat, alerts } = recordRound(stateDir, round)
    const lines = [...toEventLines(round.result?.events), ...toEventLines(alerts)]
    const allLines = [...new Set([...readPendingLines(stateDir), ...lines])]
    const summary = { ok: round.ok, shadow: round.result?.shadow ?? null, disabled: round.result?.disabled ?? false, events: round.result?.events?.length ?? 0, wake: allLines.length, error: round.error ?? null }

    // CI 变红（#48）与车道暂停超时（#64）同轮共用一次飞书发送器，结果写进本轮结果和给伙伴的消息；两类都没有时不读配置、不读钥匙串、不发请求
    const parsed = allLines.map((line) => JSON.parse(line))
    const red = parsed.filter((ev) => RED_EVENT_TYPES.has(ev.type))
    const pauseReminders = parsed.filter((ev) => ev.type === PAUSE_REMINDER_TYPE)
    // 2026-12-10 起：配了 cindy_group 时，main 变红、暂停超时、发过告警的 main 恢复发 Cindy 群（由伙伴发，这里只生成群播报）；集成分支变红照旧发飞书。
    // 群配置读不到或格式错时，变红和暂停超时仍按飞书处理，并在给伙伴的消息里写一行原因，不静默吞掉通知
    const resumed = parsed.filter(isMainResume)
    const app = red.some((ev) => ev.type === MAIN_RED_TYPE) || pauseReminders.length || resumed.length ? readAppConfig(env) : null
    const groupCfg = app?.group ?? null
    const groupNote = app?.groupError ? `Cindy 群播报没配好（${app.groupError}）：main 变红和暂停超时已改按飞书处理，main 恢复这一轮没有群播报。` : null
    const group = groupCfg ? parsed.filter(isGroupEvent).map((ev) => toGroupBroadcast(ev, groupCfg)) : []
    const feishuRed = groupCfg ? red.filter((ev) => ev.type !== MAIN_RED_TYPE) : red
    const feishuReminders = groupCfg ? [] : pauseReminders
    const feishu = feishuRed.length || feishuReminders.length ? await notifyFeishu({ env, red: feishuRed, reminders: feishuReminders }) : null
    if (feishu) summary.feishu = feishu
    if (group.length) summary.group = group.length

    if (allLines.length > 0) {
      try {
        const target = env.PRAISE_MERGE_PARTNER_SESSION || context.targetSessionId || context.target_session_id
        if (!target) throw new Error('不知道该叫醒哪个伙伴：没设 PRAISE_MERGE_PARTNER_SESSION，宿主 context 里也没有绑定任务')
        const receipt = await channel.call('sessions.dispatch', { target_session_id: target, message: toPartnerMessage(allLines, { shadow: summary.shadow, feishu, group, groupName: groupCfg?.name, groupNote }) })
        if (receipt?.target_session_id !== target) throw new Error('sessions.dispatch 返回无效回执')
        writePendingLines(stateDir, [])
        summary.dispatched = true
      } catch (dispatchErr) {
        const missedRed = groupCfg ? red.filter((ev) => ev.type === MAIN_RED_TYPE) : []
        const missedReminders = groupCfg ? pauseReminders : []
        let fallbackFeishu = null
        if (missedRed.length || missedReminders.length) {
          try {
            fallbackFeishu = await notifyFeishu({
              env,
              red: missedRed,
              reminders: missedReminders,
              redFooter: '（Cindy 群播报派发失败，改走飞书兜底；合并伙伴自动通知，在这里回复没人收得到）',
              pauseFooter: '（同一原因暂停超过 30 分钟仅提醒一次；Cindy 群播报派发失败，改走飞书兜底）',
            })
          } catch {
            fallbackFeishu = null
          }
        }
        const allFeishu = [...(feishu ?? []), ...(fallbackFeishu ?? [])]
        writePendingLines(stateDir, allLines.filter((line) => !isDeliveredByFeishu(JSON.parse(line), allFeishu)))
        writeHeartbeat(stateDir, {
          lastRunAt: heartbeat.lastRunAt,
          lastResult: 'error',
          lastError: `sessions.dispatch: ${dispatchErr.message}`.slice(0, 300),
          consecutiveFailures: (prevHeartbeat?.consecutiveFailures ?? 0) + 1,
        })
        throw dispatchErr
      }
    }
    channel.complete(JSON.stringify(summary))
    if (!round.ok) process.exitCode = 1
  } finally {
    channel.close()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`cindy-tick: ${err.message}\n`)
    process.exitCode = 1
  })
}
