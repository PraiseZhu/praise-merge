// Cindy 群播报（2026-12-10 用户定：所有人都要看的信息发 Cindy 群，个人的事发个人飞书）。
// 发群的事件：main_ci_red、lane_pause_reminder、车道因 main 检查没全绿暂停后的 lane_resumed。
// integration_ci_red 仍走飞书私聊（分支负责人加弄红它的人），不在这里。
// 脚本模式的 Cindy 任务自己发不了群消息：这里只生成群播报（正文、目标群、幂等键、要 @ 的人），
// 由 scripts/cindy-tick.mjs 写进给伙伴的消息，伙伴按 docs/operations.md 调 cindy_helper 的 send_group_message 发。
import { toCiRedText, toPauseReminderText } from './feishu.mjs'
import { isBotLogin, toDistinctLogins } from './roster.mjs'
import { PAUSE_REMINDER_TYPE } from './pause-notice.mjs'

export const MAIN_RED_TYPE = 'main_ci_red'
export const RESUMED_TYPE = 'lane_resumed'
export const MAIN_RED_GROUP_LEAD = 'main 的检查红了，合并伙伴已暂停自动合并。请大家先别手动合并 PR，原因稍后在这条下面补上，转绿后会再通知。'
const GROUP_FOOTER = '（合并伙伴自动通报）'
const PAUSE_GROUP_FOOTER = '（同一提交暂停超过 30 分钟仅提醒一次；合并伙伴自动通报）'
const KEY_MAX = 160

// 恢复要发群的条件：之前的暂停原因是 main 的检查没全绿（main_ci_not_success / main_checks_not_green），
// 且这次暂停期间发过群告警（main_ci_red 或 lane_pause_reminder，见 src/lanes/mivo.mjs 的 alerted），避免正常合入跑绿 CI 刷屏
export const isMainResume = (ev) => ev?.type === RESUMED_TYPE && ev?.alerted === true && /^main_(ci_not_success|checks_not_green):/.test(String(ev.reason ?? ''))

// 要发群的事件（配了 cindy_group 时）
export const isGroupEvent = (ev) => ev?.type === MAIN_RED_TYPE || ev?.type === PAUSE_REMINDER_TYPE || isMainResume(ev)

// 幂等键只允许 [a-zA-Z0-9_.:-]，长度 8 到 160：其余字符（含 /）换成 .，超长截断
export const toIdempotencyKey = (...parts) => `pm.${parts.join('.')}`.replace(/[^a-zA-Z0-9_.:-]/g, '.').slice(0, KEY_MAX)

// main 变红 @ 弄红它的 PR 作者（机器人账号跳过）；对得上 mentions 的进 actorIds，对不上的进 missed
function toMentions(ev, mentions) {
  const mentionActorIds = []
  const missed = []
  for (const login of toDistinctLogins([ev.cause?.author])) {
    if (isBotLogin(login)) continue
    const actorId = mentions[login.toLowerCase()]
    if (!actorId) missed.push(login)
    else if (!mentionActorIds.includes(actorId)) mentionActorIds.push(actorId)
  }
  return { mentionActorIds, missed }
}

/**
 * 事件 → 群播报 { kind, groupId, idempotencyKey, mentionActorIds, missed, text }。
 * cfg 是 toCindyGroupConfig 的返回值。同一事件每次生成的幂等键必须相同，伙伴重试时才不会发重。
 */
export function toGroupBroadcast(ev, cfg) {
  const base = { groupId: cfg.groupId, mentionActorIds: [], missed: [] }
  if (ev.type === MAIN_RED_TYPE) {
    return {
      ...base,
      ...toMentions(ev, cfg.mentions),
      kind: 'main_ci_red',
      idempotencyKey: toIdempotencyKey('main-red', ev.repo, String(ev.head ?? '').slice(0, 12)),
      text: `${MAIN_RED_GROUP_LEAD}\n${toCiRedText(ev, { footer: GROUP_FOOTER })}`,
    }
  }
  if (ev.type === PAUSE_REMINDER_TYPE) {
    return { ...base, kind: 'pause_reminder', idempotencyKey: toIdempotencyKey('pause', ev.repo, ev.since ?? ''), text: toPauseReminderText(ev, { footer: PAUSE_GROUP_FOOTER }) }
  }
  // 恢复：同一仓每次暂停的开始时间不同，用它区分每次恢复；升级前落盘的暂停没有 since 时退回用当前时间
  return {
    ...base,
    kind: 'lane_resumed',
    idempotencyKey: toIdempotencyKey('resumed', ev.repo, ev.since ?? new Date().toISOString()),
    text: [`Mivo main 已转全绿，合并通道恢复：${ev.repo}`, `查看：https://github.com/${ev.repo}/actions?query=branch%3Amain`, GROUP_FOOTER].join('\n'),
  }
}

// 给伙伴的格式固定段，方便 AI 照抄。正文放在 ~~~text 围栏里原样给出
export function toGroupSection(b, groupName = null) {
  return [
    `【群播报】发到 Cindy 群「${groupName || 'Mivo插件开发'}」`,
    `group_id: ${b.groupId}`,
    `idempotency_key: ${b.idempotencyKey}`,
    `mention_actor_ids: ${JSON.stringify(b.mentionActorIds)}`,
    ...(b.missed.length ? [`没 @ 到：${b.missed.map((login) => `@${login}`).join('、')}（群成员表里没有）`] : []),
    '正文：',
    '~~~text',
    b.text,
    '~~~',
  ].join('\n')
}
