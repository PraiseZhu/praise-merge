// 车道暂停超时提醒（#64）：同一车道因同一原因暂停超过 30 分钟发一次 lane_pause_reminder，
// 换原因或恢复后重新计时。复用两条已有通知通道：
// 1. 飞书「Mivo」机器人私聊（与 main_ci_red 同一条）：由巡检脚本直接发给用户（feishu.to_email）；
// 2. 合并伙伴会话 + send_to_session（与 merged 通知 lead 同一条）：事件附上按 requests/*.json 解析去重后的 notifySessions，
//    伙伴按 docs/operations.md 通知用户并给队列里带 notify_session 的 lead 会话发提醒。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { toPauseReminderText } from './feishu.mjs'

export const PAUSE_REMIND_MS = 30 * 60_000
export const PAUSE_REMINDER_TYPE = 'lane_pause_reminder'

// 按 docs/operations.md「合入后通知发起合并的会话」同一口径查每个等待 PR 的 notify_session：
// 读 <stateDir>/requests/*.json 按 mtime 降序（同 mtime 按文件名降序），取最新一份包含该 (repo, number) 的请求或通知登记；
// 最新一份不带 notify_session 就不回退旧文件；没有任何文件包含该 PR 时才兜底看队列条目里的 notifySession。
// 返回按会话去重后的 [{ session, prs: [number, ...] }]，按最早出现的等待 PR 号排序。
export function lookupNotifySessions({ stateDir, repo, pending = [] }) {
  const entries = readRequestFiles(stateDir)
  const repoLower = String(repo ?? '').toLowerCase()
  const ordered = [...pending].sort((a, b) => a.number - b.number)
  const grouped = new Map()
  for (const item of ordered) {
    const matched = entries.find((q) => Array.isArray(q.prs) && q.prs.some((x) => String(x?.repo ?? '').toLowerCase() === repoLower && Number(x?.number) === Number(item.number)))
    const raw = matched ? matched.notify_session : item.notifySession
    const session = typeof raw === 'string' && raw.trim() ? raw.trim() : null
    if (!session) continue
    if (!grouped.has(session)) grouped.set(session, new Set())
    grouped.get(session).add(item.number)
  }
  return [...grouped.entries()].map(([session, nums]) => ({ session, prs: [...nums].sort((a, b) => a - b) }))
}

function readRequestFiles(stateDir) {
  if (!stateDir) return []
  const dir = join(stateDir, 'requests')
  if (!existsSync(dir)) return []
  const files = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const full = join(dir, name)
    try {
      files.push({ name, full, mtimeMs: statSync(full).mtimeMs })
    } catch {
      continue
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
  const parsed = []
  for (const file of files) {
    try {
      const data = JSON.parse(readFileSync(file.full, 'utf8'))
      if (data && typeof data === 'object') parsed.push(data)
    } catch {
      continue
    }
  }
  return parsed
}

export const toPauseRoundFailure = (reminders, code) => reminders.map((ev) => ({ kind: 'pause_reminder', repo: ev.repo, to: null, status: 'failed', code }))

// onDelivered(ev)（可选）：这条提醒发出去时按事件对象回调
export async function sendPauseReminders({ reminders, sender, toEmail, footer, onDelivered }) {
  const results = []
  for (const ev of reminders) {
    const sent = await sender.send(toEmail, toPauseReminderText(ev, footer ? { footer } : undefined))
    results.push({ kind: 'pause_reminder', repo: ev.repo, to: null, ...sent })
    if (sent.status === 'sent') onDelivered?.(ev)
  }
  return results
}

export function toPauseFeishuNote(result) {
  if (result.status === 'sent') return `飞书（Mivo 机器人）已发给用户：${result.repo} 车道暂停超时。`
  return `飞书（Mivo 机器人）没发给用户：${result.repo} 车道暂停超时，原因码 ${result.code}。`
}
