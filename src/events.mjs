// 哪些事件要叫醒合并伙伴（进而通知用户）。影子记录（would_*）只进日志，不叫醒。
// merge_order_invalid / merge_order_blocked（#38）：本人 PR 正文「合并顺序」无效没接单 / 依赖关闭未合入或读不到，要人看
// auto_intake：自动接了一个 bot PR（每个 PR 每次接单一条）；auto_intake_failed / auto_intake_recovered：自动接单出错开始（或原因变了）/ 恢复
// main_ci_red / integration_ci_red（#48）：main 或在用的集成分支当前提交 CI 变红，巡检脚本发飞书给该负责的人（#53），伙伴在会话里转告；integration_ci_recovered：集成分支转绿
// ci_watch_failed（#48）：CI 红灯监视读 GitHub 失败，只进日志，不在这里
// lane_pause_reminder（#64）：同一车道同一原因暂停超过 30 分钟发一次，巡检脚本复用飞书「Mivo」机器人发给用户（配了 app.json 的 cindy_group 后改发 Cindy 群，见 src/group-notice.mjs），伙伴再通知带 notify_session 的 lead
// lane_resumed：带这次暂停的 reason、since（暂停开始时间）和 alerted（这次暂停期间是否发过红灯或暂停超时告警）；之前因 main 检查没全绿暂停且发过告警的，配了 cindy_group 后发群一句
// merge_retryable（#70）：必需检查未提供 / 排队 / 进行中这类可恢复拒合，同 head 同原因首次叫醒伙伴、后续只记 merge_retryable_waiting 日志，不落 merge_blocked
// check_suite_resolved（#74）：按提交查到的列表里找不到所属 workflow run 时按运行编号直接查成功，只进日志，不叫醒（不加进 WAKE_TYPES）
export const WAKE_TYPES = new Set([
  'auto_intake', 'auto_intake_failed', 'auto_intake_recovered', 'merged', 'enqueued', 'dequeued', 'expired', 'rejected', 'closed', 'blocked_by_dependency',
  'merge_refused', 'merge_retryable', 'merge_blocked', 'mivo_author_permission_unknown', 'merge_order_invalid', 'merge_order_blocked', 'merge_order_head_missing', 'merge_order_head_mismatch', 'merge_order_evidence_unavailable', 'lane_frozen', 'lane_paused', 'lane_pause_reminder', 'lane_resumed', 'health_alert', 'request_rejected',
  'main_ci_red', 'integration_ci_red', 'integration_ci_recovered',
])

// 每个要叫醒的事件一行 JSON，只带 type、repo、pr、branch、reason / head；没有就返回空数组。
// 红灯事件另带 cause（弄红它的 PR，查不到是 null）和 owners（集成分支负责人），巡检脚本按它们决定飞书发给谁（#53）。
// 暂停超时事件（#64）另带 since（暂停开始时间）、prs（等待中的 PR 号列表）、notifySessions（按 requests/*.json 解析去重后的 lead 会话列表）。
// 车道事件和状态变化可能对同一 PR 各报一次同类事件（如 merged），按 type+repo+pr+branch 只留第一条
// （branch 区分同一轮里不同分支的 CI 红灯，#48；没有 branch 的事件和以前一样）。
export function toEventLines(events = []) {
  const seen = new Set()
  return events
    .filter((ev) => WAKE_TYPES.has(ev.type))
    .filter((ev) => {
      const key = `${ev.type}|${ev.repo ?? ''}|${ev.pr ?? ''}|${ev.branch ?? ''}|${ev.repo || ev.pr ? '' : ev.reason}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .map(({ type, repo = null, pr = null, branch = null, reason = null, head = null, cause, owners, since, prs, notifySessions, alerted, runId, runAttempt, runUrl, workflowName, failedJobs, lastGreenSha, mergedPrs }) => JSON.stringify({
      type, repo, pr, ...(branch ? { branch } : {}), ...(reason ? { reason } : {}), ...(head ? { head } : {}),
      ...(cause !== undefined ? { cause } : {}), ...(owners ? { owners } : {}),
      ...(since ? { since } : {}), ...(prs !== undefined ? { prs } : {}), ...(notifySessions?.length ? { notifySessions } : {}),
      ...(alerted ? { alerted: true } : {}),
      ...(runId != null ? { runId } : {}), ...(runAttempt != null ? { runAttempt } : {}),
      ...(runUrl ? { runUrl } : {}), ...(workflowName ? { workflowName } : {}),
      ...(failedJobs?.length ? { failedJobs } : {}), ...(lastGreenSha ? { lastGreenSha } : {}),
      ...(mergedPrs?.length ? { mergedPrs } : {}),
    }))
}
