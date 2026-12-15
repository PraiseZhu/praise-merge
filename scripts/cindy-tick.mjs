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
import { NIGHTLY_RED_TYPE, RED_EVENT_TYPES, extractFailedJobNames, findRedReplayContext, readRunAttemptJobs } from '../src/ci-watch.mjs'
import { readConfig, toBuildNotifyConfig, toCindyGroupConfig, toFeishuConfig } from '../src/policy.mjs'
import { FEISHU_API, openFeishuSender } from '../src/feishu.mjs'
import { sendRedNotices, toFeishuNote, toRedNoticePlan, toRoundFailure } from '../src/red-notice.mjs'
import { PAUSE_REMINDER_TYPE, sendPauseReminders, toPauseFeishuNote, toPauseRoundFailure } from '../src/pause-notice.mjs'
import { isGroupEvent, isMainResume, MAIN_RED_TYPE, toGroupBroadcast, toGroupSection } from '../src/group-notice.mjs'
import { selectStateDir, createStore } from '../src/queue.mjs'
import { createClientFactory } from '../src/cli.mjs'
import { GitHubError } from '../src/github.mjs'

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
// carriedNotes：上一轮叫醒失败时已用飞书送达、这一轮只为通知 lead 重派的事件，每条一行说明
export function toPartnerMessage(lines, { shadow, feishu = null, group = [], groupName = null, groupNote = null, carriedNotes = [] }) {
  const notes = (feishu ?? []).map((item) => (item.kind === 'pause_reminder' ? toPauseFeishuNote(item) : toFeishuNote(item)))
  return [
    `praise-merge 事件（${lines.length} 条${shadow ? '，影子模式' : ''}）`,
    '```jsonl',
    ...lines,
    '```',
    '按 praise-merge 仓 docs/operations.md「伙伴怎么处理事件」通知用户。',
    ...notes,
    ...carriedNotes,
    ...(groupNote ? [groupNote] : []),
    ...group.map((b) => toGroupSection(b, groupName)),
  ].join('\n')
}

// 读一次 app.json，飞书、群配置和 BUILD 通知配置独立校验：一边写坏不影响另一边。
// 返回 { feishu, feishuError, group, groupError, buildNotify, buildNotifyError }
function readAppConfig(env) {
  let raw
  try {
    const configDir = env.PRAISE_MERGE_CONFIG || join(root, 'config')
    raw = JSON.parse(readFileSync(join(configDir, 'app.json'), 'utf8'))
  } catch {
    return { feishu: null, feishuError: 'config-unreadable', group: null, groupError: 'app.json 读不到或不是合法 JSON', buildNotify: null, buildNotifyError: 'app.json 读不到或不是合法 JSON' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { feishu: null, feishuError: 'config-unreadable', group: null, groupError: 'app.json 不是对象', buildNotify: null, buildNotifyError: 'app.json 不是对象' }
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
  let buildNotify = null
  let buildNotifyError = null
  try {
    buildNotify = toBuildNotifyConfig(raw.build_notify)
  } catch (err) {
    buildNotifyError = err.message
  }
  return { feishu, feishuError, group, groupError, buildNotify, buildNotifyError }
}

function readFeishuConfig(env) {
  const { feishu, feishuError } = readAppConfig(env)
  return feishu ? { feishu, error: null } : { feishu: null, error: feishuError }
}

// 同轮飞书统一发送（#48、#53、#64）：CI 红灯与车道暂停超时共享一次配置读取、一次钥匙串读取、一次 openFeishuSender
//（单轮共用同一份 FEISHU_TOTAL_TIMEOUT_MS 预算，token 只换一次、邮箱一次查完去重），避免同轮并存两类事件时预算翻倍。
// 测试用环境变量：PRAISE_MERGE_FEISHU_SECRET_CMD（JSON 数组形式的读密钥命令）、PRAISE_MERGE_FEISHU_API（飞书接口地址）
// onDelivered(ev)（可选）：某条事件的飞书算送达时按事件对象回调，判定见 sendRedNotices / sendPauseReminders
export async function notifyFeishu({ env, red = [], reminders = [], fetchFn = fetch, totalTimeoutMs, redFooter, pauseFooter, onDelivered } = {}) {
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
    ...(red.length ? await sendRedNotices({ red, plans, sender, fallbackEmail: feishu.toEmail, footer: redFooter, onDelivered }) : []),
    ...(reminders.length ? await sendPauseReminders({ reminders, sender, toEmail: feishu.toEmail, footer: pauseFooter, onDelivered }) : []),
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

// sessions.dispatch 失败时没送到伙伴的事件：{ lines, feishuSent }。lines 是下一轮要重派的事件行；
// feishuSent 是其中已经用飞书送达过的行（只为让伙伴通知 lead 会话才留着），下一轮不再发飞书、不再进群播报，避免每轮重发
const PENDING_FILE = 'pending-dispatch.json'
const isStringLine = (line) => typeof line === 'string' && line.trim()

function readPending(stateDir) {
  const empty = { lines: [], feishuSent: new Set() }
  const file = join(stateDir, PENDING_FILE)
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(parsed)) return { lines: parsed.filter(isStringLine), feishuSent: new Set() }
    const lines = Array.isArray(parsed?.lines) ? parsed.lines.filter(isStringLine) : []
    const feishuSent = new Set(Array.isArray(parsed?.feishuSent) ? parsed.feishuSent.filter((line) => lines.includes(line)) : [])
    return { lines, feishuSent }
  } catch {
    return empty
  }
}

function writePending(stateDir, { lines, feishuSent }) {
  const file = join(stateDir, PENDING_FILE)
  if (!lines.length) {
    if (existsSync(file)) unlinkSync(file)
    return
  }
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify({ lines, feishuSent }, null, 2)}\n`)
  renameSync(tmp, file)
}

// 飞书送达后还要伙伴经手的事件：带 notifySessions 的暂停超时，伙伴要用 send_to_session 通知 lead
const needsPartner = (ev) => ev.type === PAUSE_REMINDER_TYPE && ev.notifySessions?.length > 0

// BUILD 通知（#80）：main_ci_red、main_nightly_red 和带 alerted 的 main 转绿事件直接叫醒配置里的 BUILD 会话，
// 与叫醒伙伴是两次独立调用，一边失败不影响另一边；同一「运行号 + 尝试号」只发一次；叫醒失败的事件落盘到 pending-build-notify.json 下轮重试。
const BUILD_SENT_FILE = 'build-notify-sent.json'
const BUILD_SENT_LIMIT = 200
const BUILD_PENDING_FILE = 'pending-build-notify.json'
const BUILD_PENDING_LIMIT = 50

export const isBuildNotifyEvent = (ev) => ev?.type === MAIN_RED_TYPE || ev?.type === NIGHTLY_RED_TYPE || isMainResume(ev)

export function toBuildDedupKey(ev) {
  if (ev.runId != null) return `${ev.type}|${ev.repo ?? ''}|${ev.runId}:${ev.runAttempt ?? 1}`
  return `${ev.type}|${ev.repo ?? ''}|${ev.head ?? ev.since ?? ev.reason ?? ''}`
}

export function toBuildNotifyMessage(ev) {
  if (isMainResume(ev)) {
    const short = String(ev.head ?? '').slice(0, 8) || (String(ev.reason ?? '').match(/:\s*([0-9a-f]{8})\b/i)?.[1] ?? 'unknown')
    return [
      `[事故] Mivo main 已转绿 ${short}`,
      `运行号：${ev.runId ?? '未知'} 尝试：${ev.runAttempt ?? 1}`,
    ].join('\n')
  }
  const kind = ev.type === NIGHTLY_RED_TYPE ? 'nightly' : 'main'
  const short = String(ev.head ?? '').slice(0, 8) || 'unknown'
  const runUrl = ev.runUrl || (ev.runId != null && ev.repo ? `https://github.com/${ev.repo}/actions/runs/${ev.runId}` : `https://github.com/${ev.repo ?? ''}/actions?query=branch%3Amain`)
  const workflowName = ev.workflowName || (ev.type === NIGHTLY_RED_TYPE ? 'Plugin Nightly' : 'Mivo checks')
  const failedJobs = ev.failedJobs?.length ? ev.failedJobs.join(', ') : (ev.reason || '未知')
  const runId = ev.runId ?? '未知'
  const runAttempt = ev.runAttempt ?? 1
  const lastGreen = ev.lastGreenSha ? String(ev.lastGreenSha).slice(0, 8) : '未知'
  const prs = ev.mergedPrs?.length ? ev.mergedPrs : (ev.cause?.pr != null ? [ev.cause.pr] : [])
  const mergedText = prs.length ? prs.map((n) => `#${n}`).join(', ') : '无'
  return [
    `[事故] Mivo ${kind} 变红 ${short}`,
    `运行：${runUrl}（${workflowName}，失败作业：${failedJobs}）`,
    `运行号：${runId} 尝试：${runAttempt}`,
    `最后一次绿：${lastGreen}；之间合入：${mergedText}`,
    '来源：合并伙伴',
  ].join('\n')
}

function readBuildSent(stateDir) {
  const file = join(stateDir, BUILD_SENT_FILE)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}

function writeBuildSent(stateDir, keys) {
  const file = join(stateDir, BUILD_SENT_FILE)
  const trimmed = keys.slice(-BUILD_SENT_LIMIT)
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(trimmed, null, 2)}\n`)
  renameSync(tmp, file)
}

function readBuildPending(stateDir) {
  const file = join(stateDir, BUILD_PENDING_FILE)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((ev) => ev && typeof ev === 'object' && isBuildNotifyEvent(ev)) : []
  } catch {
    return []
  }
}

function writeBuildPending(stateDir, events) {
  const file = join(stateDir, BUILD_PENDING_FILE)
  if (!events.length) {
    if (existsSync(file)) unlinkSync(file)
    return
  }
  const trimmed = events.slice(-BUILD_PENDING_LIMIT)
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(trimmed, null, 2)}\n`)
  renameSync(tmp, file)
}

async function dispatchBuildNotifications({ channel, stateDir, buildSession, events }) {
  if (!buildSession || !events.length) return { notified: 0, errors: [] }
  const sentList = readBuildSent(stateDir)
  const sent = new Set(sentList)
  const seenInRound = new Set()
  const failed = []
  let notified = 0
  const errors = []
  for (const ev of events) {
    const key = toBuildDedupKey(ev)
    if (sent.has(key) || seenInRound.has(key)) continue
    seenInRound.add(key)
    try {
      const receipt = await channel.call('sessions.dispatch', { target_session_id: buildSession, message: toBuildNotifyMessage(ev) })
      if (receipt?.target_session_id !== buildSession) throw new Error('sessions.dispatch 返回无效回执')
      sent.add(key)
      sentList.push(key)
      writeBuildSent(stateDir, sentList)
      notified += 1
    } catch (err) {
      failed.push(ev)
      errors.push(err.message)
      process.stderr.write(`cindy-tick: build_notify dispatch failed: ${err.message}\n`)
    }
  }
  writeBuildPending(stateDir, failed)
  return { notified, errors }
}

const POS_INT = /^[1-9]\d*$/

export function parseReplayArgs(argv) {
  const i = argv.indexOf('--replay-red')
  if (i < 0) return null
  const runIdRaw = argv[i + 1]
  if (!POS_INT.test(String(runIdRaw ?? ''))) throw new Error(`--replay-red 需要正整数运行号，实际 ${JSON.stringify(runIdRaw)}`)
  const attemptIdx = argv.indexOf('--attempt')
  const attemptRaw = attemptIdx >= 0 ? argv[attemptIdx + 1] : '1'
  if (!POS_INT.test(String(attemptRaw ?? ''))) throw new Error(`--attempt 需要正整数尝试号，实际 ${JSON.stringify(attemptRaw)}`)
  const repoIdx = argv.indexOf('--repo')
  const repo = repoIdx >= 0 ? argv[repoIdx + 1] : null
  if (repoIdx >= 0 && (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo))) throw new Error(`--repo 格式不对，实际 ${JSON.stringify(repo)}`)
  const cfgIdx = argv.indexOf('--config')
  const configDir = cfgIdx >= 0 ? argv[cfgIdx + 1] : null
  return { runId: Number(runIdRaw), attempt: Number(attemptRaw), repo, configDir }
}

// 回放指定运行号的某次尝试：只叫醒 BUILD，不发群、不发飞书、不改任何车道或队列状态文件
export async function replayRedRun({ env = process.env, channel, runId, attempt = 1, repo = null, configDir = null, fetchImpl = fetch }) {
  const dir = configDir || env.PRAISE_MERGE_CONFIG || join(root, 'config')
  const { app, policy } = readConfig(dir, { strictNotify: false })
  const buildSession = app.buildNotify?.session
  if (!buildSession) throw new Error('app.json 未配置 build_notify.session，无法回放叫醒 BUILD')
  const clientFor = createClientFactory(app, { fetchImpl, baseUrl: env.PRAISE_MERGE_GITHUB_API || undefined, shadow: true })
  const candidates = repo
    ? [repo]
    : Object.values(policy.repos).filter((r) => r.lane === 'mivo').map((r) => r.name)
  if (!candidates.length) throw new Error('policy.json 中没有 mivo 车道仓库')
  let matchedRepo = null
  let run = null
  let lastErr = null
  for (const cand of candidates) {
    const client = clientFor(cand)
    try {
      run = await client.request('GET', `/repos/${cand}/actions/runs/${runId}/attempts/${attempt}`)
      matchedRepo = cand
      break
    } catch (err) {
      lastErr = err
      if (!(err instanceof GitHubError && err.status === 404)) throw err
    }
  }
  if (!run || !matchedRepo) throw lastErr ?? new Error(`找不到运行 ${runId} 第 ${attempt} 次尝试`)
  const client = clientFor(matchedRepo)
  const repoPolicy = policy.repos[matchedRepo.toLowerCase()]
  let failedJobs = []
  try {
    failedJobs = extractFailedJobNames(await readRunAttemptJobs({ client, repo: matchedRepo, runId, attempt }))
  } catch {
    failedJobs = []
  }
  const nightlyWorkflow = app.buildNotify?.nightlyWorkflow
  const isNightly = Boolean(nightlyWorkflow && String(run.path ?? '').endsWith(`/${nightlyWorkflow}`))
  let contextInfo = { lastGreenSha: null, mergedPrs: [] }
  try {
    contextInfo = await findRedReplayContext({
      client,
      repo: matchedRepo,
      branch: 'main',
      sha: run.head_sha,
      workflow: repoPolicy?.mivoCiWorkflow ?? 'ci.yml',
    })
  } catch {
    contextInfo = { lastGreenSha: null, mergedPrs: [] }
  }
  const ev = {
    type: isNightly ? NIGHTLY_RED_TYPE : MAIN_RED_TYPE,
    repo: matchedRepo,
    branch: 'main',
    head: run.head_sha,
    reason: `main ${String(run.head_sha ?? '').slice(0, 8)} ${failedJobs.length ? failedJobs.map((j) => `${j}=failure`).join(', ') : `CI=${run.conclusion ?? run.status ?? 'unknown'}`}`,
    runId: run.id ?? runId,
    runAttempt: run.run_attempt ?? attempt,
    runUrl: run.html_url || `https://github.com/${matchedRepo}/actions/runs/${runId}/attempts/${attempt}`,
    workflowName: run.name || repoPolicy?.mivoCiWorkflow || 'Mivo checks',
    ...(failedJobs.length ? { failedJobs } : {}),
    ...(contextInfo.lastGreenSha ? { lastGreenSha: contextInfo.lastGreenSha } : {}),
    ...(contextInfo.mergedPrs.length ? { mergedPrs: contextInfo.mergedPrs } : {}),
  }
  const message = toBuildNotifyMessage(ev)
  const receipt = await channel.call('sessions.dispatch', { target_session_id: buildSession, message })
  if (receipt?.target_session_id !== buildSession) throw new Error('sessions.dispatch 返回无效回执')
  return { replay: true, repo: matchedRepo, runId: ev.runId, attempt: ev.runAttempt, head: ev.head ?? null, dispatched: true, target: buildSession }
}

async function main() {
  const env = process.env
  const replay = parseReplayArgs(process.argv.slice(2))
  if (env.CINDY_SCRIPT_PROTOCOL !== '1' && env.XDT_MAKER_SCRIPT_PROTOCOL !== '1') {
    process.stderr.write('必须在 Cindy script 调度下运行，拒绝空跑\n')
    process.exitCode = 1
    return
  }
  const channel = createChannel()
  try {
    const context = await channel.start()
    if (replay) {
      const summary = await replayRedRun({ env, channel, ...replay })
      channel.complete(JSON.stringify(summary))
      return
    }
    const stateDir = selectStateDir(env)
    createStore(stateDir) // 确保目录存在

    const prevHeartbeat = readHeartbeat(stateDir)
    const round = runTickOnce(env)
    const { heartbeat, alerts } = recordRound(stateDir, round)
    const lines = [...toEventLines(round.result?.events), ...toEventLines(alerts)]
    const pending = readPending(stateDir)
    const allLines = [...new Set([...pending.lines, ...lines])]
    const summary = { ok: round.ok, shadow: round.result?.shadow ?? null, disabled: round.result?.disabled ?? false, events: round.result?.events?.length ?? 0, wake: allLines.length, error: round.error ?? null }

    // 上一轮叫醒伙伴失败时已用飞书送达的事件（feishuSent）：这一轮只交给伙伴通知 lead，不再发飞书、不再进群播报
    const items = allLines.map((line) => ({ line, ev: JSON.parse(line), feishuSent: pending.feishuSent.has(line) }))
    const carriedNotes = items
      .filter((it) => it.feishuSent && it.ev.type === PAUSE_REMINDER_TYPE)
      .map((it) => `飞书（Mivo 机器人）上一轮已发给用户：${it.ev.repo} 车道暂停超时（当时叫醒伙伴失败）；这一轮不再发飞书和群播报，只需通知 lead 会话。`)

    // CI 变红（#48）与车道暂停超时（#64）同轮共用一次飞书发送器，结果写进本轮结果和给伙伴的消息；两类都没有时不读配置、不读钥匙串、不发请求
    const parsed = items.filter((it) => !it.feishuSent).map((it) => it.ev)
    const red = parsed.filter((ev) => RED_EVENT_TYPES.has(ev.type))
    const pauseReminders = parsed.filter((ev) => ev.type === PAUSE_REMINDER_TYPE)
    // 2026-12-10 起：配了 cindy_group 时，main 变红、暂停超时、发过告警的 main 恢复发 Cindy 群（由伙伴发，这里只生成群播报）；集成分支变红照旧发飞书。
    // 群配置读不到或格式错时，变红和暂停超时仍按飞书处理，并在给伙伴的消息里写一行原因，不静默吞掉通知
    const resumed = parsed.filter(isMainResume)
    const pendingBuild = readBuildPending(stateDir)
    const buildEvents = [...pendingBuild, ...(round.result?.events ?? []).filter(isBuildNotifyEvent)]
    const app = red.some((ev) => ev.type === MAIN_RED_TYPE) || pauseReminders.length || resumed.length || buildEvents.length ? readAppConfig(env) : null
    const buildResult = await dispatchBuildNotifications({ channel, stateDir, buildSession: app?.buildNotify?.session ?? null, events: buildEvents })
    if (buildResult.notified) summary.buildNotified = buildResult.notified
    if (buildResult.errors.length) summary.buildNotifyErrors = buildResult.errors

    const groupCfg = app?.group ?? null
    const groupNote = app?.groupError ? `Cindy 群播报没配好（${app.groupError}）：main 变红和暂停超时已改按飞书处理，main 恢复这一轮没有群播报。` : null
    const group = groupCfg ? parsed.filter(isGroupEvent).map((ev) => toGroupBroadcast(ev, groupCfg)) : []
    const feishuRed = groupCfg ? red.filter((ev) => ev.type !== MAIN_RED_TYPE) : red
    const feishuReminders = groupCfg ? [] : pauseReminders
    // 按事件对象记哪些飞书送达了：叫醒伙伴失败时据此决定哪些事件留到下一轮
    const delivered = new Set()
    const onDelivered = (ev) => delivered.add(ev)
    const feishu = feishuRed.length || feishuReminders.length ? await notifyFeishu({ env, red: feishuRed, reminders: feishuReminders, onDelivered }) : null
    if (feishu) summary.feishu = feishu
    if (group.length) summary.group = group.length

    if (allLines.length > 0) {
      try {
        const target = env.PRAISE_MERGE_PARTNER_SESSION || context.targetSessionId || context.target_session_id
        if (!target) throw new Error('不知道该叫醒哪个伙伴：没设 PRAISE_MERGE_PARTNER_SESSION，宿主 context 里也没有绑定任务')
        const receipt = await channel.call('sessions.dispatch', { target_session_id: target, message: toPartnerMessage(allLines, { shadow: summary.shadow, feishu, group, groupName: groupCfg?.name, groupNote, carriedNotes }) })
        if (receipt?.target_session_id !== target) throw new Error('sessions.dispatch 返回无效回执')
        writePending(stateDir, { lines: [], feishuSent: [] })
        summary.dispatched = true
      } catch (dispatchErr) {
        // 叫醒伙伴失败：本该发群的 main 变红和暂停超时立即改走飞书兜底（上一轮已送达过的不在 parsed 里，不会重发）
        const missedRed = groupCfg ? red.filter((ev) => ev.type === MAIN_RED_TYPE) : []
        const missedReminders = groupCfg ? pauseReminders : []
        if (missedRed.length || missedReminders.length) {
          try {
            await notifyFeishu({
              env,
              red: missedRed,
              reminders: missedReminders,
              redFooter: '（Cindy 群播报派发失败，改走飞书兜底；合并伙伴自动通知，在这里回复没人收得到）',
              pauseFooter: '（同一提交暂停超过 30 分钟仅提醒一次；Cindy 群播报派发失败，改走飞书兜底）',
              onDelivered,
            })
          } catch {
            // 兜底也发不出去：这些事件不算送达，留到下一轮
          }
        }
        // 飞书送达了、又不用伙伴再经手的事件到此为止；其余留到下一轮重派，飞书送达过的记进 feishuSent，下一轮不再发飞书
        const sentByFeishu = (it) => it.feishuSent || delivered.has(it.ev)
        const keep = items.filter((it) => !sentByFeishu(it) || needsPartner(it.ev))
        writePending(stateDir, { lines: keep.map((it) => it.line), feishuSent: keep.filter(sentByFeishu).map((it) => it.line) })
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
