// Mivo 车道：门禁全过后，目标分支开着合并队列就用 App 入队（组合测试和合并由队列完成）；
// 没开队列就由 App 直接合并（锁定检查过的 head）。
// 目标分支只有 main 和 integration/*（接单时已拒收其他分支）。集成分支的门槛不低于 main：
// 按该分支自己的生效规则取必需检查（审查检查叫 review-pr (integration)），分支头 CI 成功，GitHub 要求同步时追该分支，合并后核对父提交。
// 只在 GitHub 要求先同步时追目标分支（#26，2026-11-07 用户定）：mergeStateStatus=CLEAN 就直接合，落后也不追；
// 只有开了 strict 的分支上 PR 落后、状态是 BEHIND 时才 update-branch，等新 head 上的必需检查重新通过再合
// （集成分支原来开着 strict，2026-11-12 用户定关掉，现在 main 和集成分支都没开）。
// 已知代价（用户已接受）：Mivo main 没开 strict，PR 和 main 新改动的组合问题要合并后 main CI 才发现（Mivo #1551）；
// 兜底是合并后 main CI 不成功就暂停车道、父提交对不上就冻结。
// 目标分支头上的全部检查都绿才合或追分支（#32，2026-11-08 用户定）：只看 ci.yml 时，main 上 CodeQL 红着照样合了 #1997。
// 「全部检查」只算这个提交被 push 时跑出来的（#36）：别的 PR 的审查、定时任务、评论触发的工作流也把检查挂在 main 头提交上，跟 main 本身无关。
// GitHub 的合并接口锁不住 base：检查到合并之间目标分支若被别人推进，合入的组合就和检查时不同。
// 这个窗口关不死（对 App 单开 strict 会让别人被拦下的 PR 显示 BEHIND，审查机当成状态变化反复重审，2026-11-06 试过已撤）。
// 所以本轮钉住 CI 已成功的那个分支头提交，BEHIND 时的落后判断对着它比；合并后核对父提交是不是它，不是就冻结车道。
// 依赖顺序由 tick 保证（依赖没 merged 就不会走到这里），所以有依赖的 PR 要等前一个真正合进去才处理。
import { createFacts, isCheckRunCompleted } from '../facts.mjs'
import { toMaintainerBypassVerdict } from '../maintainer-bypass.mjs'
import { MIVO_INTEGRATION_REVIEW_CHECK, toAuthorMismatch, toMivoBaseMismatch } from '../policy.mjs'
import { AUTO_INTAKE_SESSION, hasLabel, toLabelActorVerdict, toLabelMissing } from '../auto-intake.mjs'
import { toOrderLineHeadVerdict } from '../merge-order.mjs'
import { toRequiredChecksVerdict } from '../mivo-required.mjs'
import { toMivoApprovalVerdict } from '../mivo-approval.mjs'
import { GitHubError } from '../github.mjs'
import { CAUSE_ROUND_TIMEOUT_MS, classifyBranchCi, readBranchCiRun, readRunAttemptJobs, toCiRunHold, toMainRedEvents, watchIntegrationBranches, watchMainNightly, withRedCause } from '../ci-watch.mjs'
import { PAUSE_REMIND_MS, PAUSE_REMINDER_TYPE, lookupNotifySessions } from '../pause-notice.mjs'

const PR_QUERY = 'query($owner:String!,$name:String!,$number:Int!,$branch:String!){repository(owner:$owner,name:$name){pullRequest(number:$number){id mergeStateStatus mergeQueueEntry{state}} mergeQueue(branch:$branch){id}}}'
const ENQUEUE = 'mutation($id:ID!,$oid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$oid}){mergeQueueEntry{id state}}}'
const MAIN = 'main'
// 分支头检查算绿的结论；不绿的检查在原因里最多列这么多个；列表找不到所属运行的 suite 每轮最多按运行编号直接查这么多个（#74）
const GREEN_CONCLUSIONS = new Set(['success', 'skipped', 'neutral'])
const MAX_LISTED_CHECKS = 10
const MAX_DIRECT_RUN_LOOKUPS = 10
const ACTIONS_APP_SLUG = 'github-actions'
// 单轮直接查运行缓存：挂在 laneState 实例上但不落盘，避免同轮内 watchIntegrationBranches / toIntegrationTarget / 多 PR 重复查同一 suite
const roundLookups = new WeakMap()
const createRoundLookupCache = () => ({ suites: new Map(), loggedSuites: new Set(), mainLookups: 0, otherLookups: 0 })
function getRoundLookupCache(laneState) {
  let cache = roundLookups.get(laneState)
  if (!cache) {
    cache = createRoundLookupCache()
    roundLookups.set(laneState, cache)
  }
  return cache
}
// CodeQL 默认配置的 workflow run 的 event 是 dynamic，push 和定时只能看名字分：push 触发的叫「Push on <分支>」，
// Code Quality 的带「Code Quality: 」前缀；定时的叫「Scheduled」（2026-11-08 在 Mivo 最近 1000 个 dynamic run 上核实）
const DYNAMIC_PUSH_NAME = /(?:^|: )Push on /

export default {
  id: 'mivo',

  // 每轮先看车道级条件：规则集没被改松（改松就冻结）；main 当前 head 的 CI 已结束、且这个提交上的全部检查都绿（不满足只暂停，不冻结）。
  // 只认 main 当前 head 的 run：刚合进去的提交 CI 还没出结论时，旧提交的 success 不算数。
  // 先看 ci.yml 再看全部检查：CI 跑着的十几分钟里原因保持 main_ci_not_success 不变，不因检查陆续完成反复叫醒伙伴。
  // 转全绿的那一轮就发 lane_resumed 并接着处理队列。
  // 集成分支的这几项在处理到它的 PR 时按分支各查一次，见 toIntegrationTarget。
  // CI 红灯监视（#48）：先看在用的集成分支（main 暂停时也照看），main 真红时另发 main_ci_red；判定见 src/ci-watch.mjs
  // 红灯事件带上弄红它的 PR（#53）：main 的在这里补（withRedCause），集成分支的在 watchIntegrationBranches 里补
  async beforeItems({ repo, laneState, client, now = Date.now(), repoPolicy, openPrs, pending = [], stateDir = null, buildNotify = null }) {
    delete laneState.checkedBaseShas
    const roundCache = createRoundLookupCache()
    roundLookups.set(laneState, roundCache)
    // 找弄红它的 PR 这一轮总共的限时：集成分支和 main 共用一个，同一轮红了好几个分支也不会累加过巡检上限
    const causeBudget = AbortSignal.timeout(CAUSE_ROUND_TIMEOUT_MS)
    const workflow = repoPolicy.mivoCiWorkflow
    const watchedEvents = []
    // 非 main 路径（集成分支监视、红灯回溯）共享 10 次直接查额度且不吃掉 main 自己的保底额度；成功解析事件并入本轮日志
    const checkMain = (args) => toCheckVerdict({ ...args, roundCache, budgetKey: 'main' })
    const checkOtherAndCollect = async (args) => {
      const verdict = await toCheckVerdict({ ...args, roundCache, budgetKey: 'other' })
      watchedEvents.push(...verdict.events)
      return verdict
    }
    const mainRed = (sha, ci) => withRedCause({ client, repo, toCheckVerdict: checkOtherAndCollect, workflow, budget: causeBudget, events: toMainRedEvents({ repo, laneState, sha, ci, workflow }), includeContext: true })
    const watched = repoPolicy.mivoIntegration === false ? [] : await watchIntegrationBranches({ repo, client, laneState, toCheckVerdict: checkOtherAndCollect, openPrs, causeBudget, workflow })
    const required = await toRequiredChecksVerdict({ client, repo, repoPolicy, branch: MAIN })
    if (!required.ok) {
      laneState.frozen = { reason: required.reason, at: new Date().toISOString() }
      return { stopLane: true, events: [...watched, ...watchedEvents, { type: 'lane_frozen', repo, reason: required.reason }] }
    }
    const mainFixCfg = buildNotify?.mainFixLabel && buildNotify?.mainFixActors?.length
      ? { label: buildNotify.mainFixLabel, actors: buildNotify.mainFixActors }
      : null
    const selectMainFixItems = async (mainSha) => {
      if (!mainFixCfg || !mainSha || pending.length === 0) return []
      const allowed = []
      for (const item of pending) {
        if ((item.base ?? MAIN) !== MAIN) continue
        try {
          const itemFacts = createFacts({ client, repo, number: item.number })
          const pr = await itemFacts.pr()
          if (!hasLabel(pr, mainFixCfg.label)) continue
          const actor = await toLabelActorVerdict({ facts: itemFacts, label: mainFixCfg.label, actors: mainFixCfg.actors })
          if (actor.ok) allowed.push(item)
        } catch {
          // 读不到 PR 或标签操作者按不满足放行处理，不阻断暂停
        }
      }
      return allowed
    }
    const pause = async (reason, red = [], extra = [], { isMainRed = false, mainSha = null } = {}) => {
      delete laneState.checkedMainSha
      const events = []
      // 恢复播报要记住整个暂停期间的告警，即使中途换了提交。
      if (laneState.pauseReminded) laneState.pauseAlerted = true
      // 旧版只在暂停原因里保存提交前 8 位。升级后按完整提交号计时。
      const previous = laneState.paused
      const sameCommit = laneState.pausedMainSha
        ? laneState.pausedMainSha === mainSha
        : /^main_(?:ci_not_success|checks_not_green): ([0-9a-f]{8})\b/.exec(previous)?.[1] === mainSha.slice(0, 8)
      const waitingForCi = reason.startsWith('main_ci_not_success:')
      const ciNotified = sameCommit && (laneState.pauseCiNotified || previous?.startsWith('main_ci_not_success:'))
      if (!sameCommit || (waitingForCi ? !ciNotified : previous !== reason)) {
        events.push({ type: 'lane_paused', repo, reason })
      }
      laneState.paused = reason
      laneState.pausedMainSha = mainSha
      laneState.pauseCiNotified = waitingForCi || Boolean(ciNotified)
      if (!sameCommit || !laneState.pausedSince || Number.isNaN(Date.parse(laneState.pausedSince))) {
        laneState.pausedSince = new Date(now).toISOString()
      }
      if (!sameCommit) {
        delete laneState.pauseReminded
      }
      if (red.length) laneState.pauseAlerted = true
      if (!laneState.pauseReminded && now - Date.parse(laneState.pausedSince) > PAUSE_REMIND_MS) {
        laneState.pauseReminded = true
        laneState.pauseAlerted = true
        const prs = [...new Set(pending.map((it) => it.number))].sort((a, b) => a - b)
        const notifySessions = lookupNotifySessions({ stateDir, repo, pending })
        events.push({
          type: PAUSE_REMINDER_TYPE,
          repo,
          reason,
          since: laneState.pausedSince,
          prs,
          ...(notifySessions.length ? { notifySessions } : {}),
        })
      }
      const allEvents = [...watched, ...watchedEvents, ...extra, ...events, ...red]
      if (isMainRed) {
        const allowed = await selectMainFixItems(mainSha)
        if (allowed.length > 0) {
          roundCache.mainFixBypass = { sha: mainSha, label: mainFixCfg.label, actors: mainFixCfg.actors, itemIds: new Set(allowed.map((it) => it.id)) }
          return { stopLane: false, onlyItems: allowed, events: allEvents }
        }
      }
      return { stopLane: true, events: allEvents }
    }
    const mainSha = (await client.request('GET', `/repos/${repo}/branches/${MAIN}`)).commit.sha
    const latest = await readBranchCiRun({ client, repo, branch: MAIN, sha: mainSha, workflow })
    const ciHold = toCiRunHold(latest)
    let jobs = null
    let jobsReadError = null
    const jobWatchEvents = []
    if (latest?.id != null && (latest.status !== 'completed' || Boolean(ciHold) || latest.conclusion === 'failure')) {
      try {
        jobs = await readRunAttemptJobs({ client, repo, runId: latest.id, attempt: latest.run_attempt ?? 1 })
      } catch (err) {
        jobsReadError = `main 读取作业列表失败（${err.message}）`
        jobWatchEvents.push({ type: 'ci_watch_failed', repo, branch: MAIN, reason: jobsReadError })
      }
    }
    const verdict = ciHold ? null : await checkMain({ client, repo, sha: mainSha })
    const ci = classifyBranchCi(latest, verdict, jobs)
    const nightlyEvents = buildNotify?.nightlyWorkflow
      ? await watchMainNightly({ repo, client, laneState, workflow: buildNotify.nightlyWorkflow, causeBudget })
      : []
    if (ciHold) return await pause(`main_ci_not_success: ${mainSha.slice(0, 8)} ${ciHold}`, await mainRed(mainSha, ci), [...jobWatchEvents, ...nightlyEvents], { isMainRed: ci.state === 'red', mainSha })
    const notGreen = toNotGreenText(verdict)
    if (notGreen || ci.state === 'red' || jobsReadError) return await pause(`main_checks_not_green: ${mainSha.slice(0, 8)} ${notGreen ?? (ci.state === 'red' ? ci.detail : jobsReadError)}`, await mainRed(mainSha, ci), [...jobWatchEvents, ...nightlyEvents, ...verdict.events], { isMainRed: ci.state === 'red', mainSha })
    // 只有这次暂停期间发过群告警（main_ci_red 或 lane_pause_reminder）才标 alerted，避免正常合入跑绿 CI 刷屏
    const alerted = Boolean(laneState.pauseAlerted || laneState.pauseReminded || laneState.mainRedSha)
    toMainRedEvents({ repo, laneState, sha: mainSha, ci, workflow })
    // reason / since / alerted 是这次暂停的原因、开始时间和是否发过告警：巡检脚本据此决定要不要发群播报、并生成每次恢复各不相同的幂等键
    const events = laneState.paused
      ? [{
          type: 'lane_resumed',
          repo,
          head: mainSha,
          reason: laneState.paused,
          ...(laneState.pausedSince ? { since: laneState.pausedSince } : {}),
          ...(alerted ? { alerted: true } : {}),
          ...(latest?.id != null ? { runId: latest.id, runAttempt: latest.run_attempt ?? 1 } : {}),
        }]
      : []
    delete laneState.paused
    delete laneState.pausedMainSha
    delete laneState.pauseCiNotified
    delete laneState.pausedSince
    delete laneState.pauseReminded
    delete laneState.pauseAlerted
    laneState.checkedMainSha = mainSha
    return { events: [...watched, ...watchedEvents, ...jobWatchEvents, ...nightlyEvents, ...verdict.events, ...events] }
  },

  async process({ item, repoPolicy, laneState, client, clientFor, facts, shadow }) {
    const pr = await facts.pr()
    // 别人合进去也会让目标分支前进：本轮停下，下一轮按新分支头的 CI 重判，不拿旧的分支头去合下一个
    if (pr.merged) return { status: 'merged', stopLane: true, reason: item.queueState === 'enqueued' ? 'merged_by_queue' : 'merged_elsewhere', events: [{ type: 'merged', repo: item.repo, pr: item.number, head: pr.head.sha }] }
    if (pr.state !== 'open') return { status: 'closed', reason: `pr_${pr.state}` }
    const head = pr.head.sha
    // 新仓的非管理员批准只约束 main。integration-protect 不要求批准，子 PR 仍按检查和讨论门禁处理。
    const base = item.base ?? MAIN
    const approvalRequired = repoPolicy.mivoRequireNonAdminApproval && base === MAIN
    if (approvalRequired && item.mergeBlocked?.head === head) return { reason: item.mergeBlocked.reason }
    // 自动接单的 merge_blocked 条目换 head 后由 intakeAutoPrs 重新接单（通过标签或放行校验后再替换条目）；
    // 本轮还没满足接单条件时不把新 head 写进 seenHeads，避免后续标签就绪时被 seenHeads 拦住重接。
    if (item.status === 'merge_blocked' && item.sessionId === AUTO_INTAKE_SESSION) return { reason: item.mergeBlocked?.reason ?? item.reason }
    if (!item.seenHeads.includes(head)) item.seenHeads.push(head)
    // 授权时的目标分支；#20 之前入队的条目没有记录，那时只收 main
    if (repoPolicy.mivoIntegration === false) {
      const mismatch = toMivoBaseMismatch(repoPolicy, pr.base?.ref, item.repo) ?? toMivoBaseMismatch(repoPolicy, base, item.repo)
      if (mismatch) return { reason: mismatch }
    }
    // 授权后 PR 被改到别的分支：不按新分支去查规则（新分支可能根本不在规则集里），直接不合
    if (base !== MAIN && pr.base.ref !== base) return { reason: `base: 期望 ${base}，实际 ${pr.base.ref}` }

    const [owner, name] = item.repo.split('/')
    const { pullRequest: gql, mergeQueue } = (await client.graphql(PR_QUERY, { owner, name, number: item.number, branch: base })).repository

    if (item.queueState === 'enqueued') {
      if (gql.mergeQueueEntry) return { reason: `in_merge_queue: ${gql.mergeQueueEntry.state}` }
      return { status: 'dequeued', reason: '被移出合并队列且未合入（组合 CI 失败或被人移出），不自动重新入队', events: [{ type: 'dequeued', repo: item.repo, pr: item.number, head }] }
    }

    // main 用 beforeItems 里 CI 已确认成功的那个提交，不再另读（另读可能是 CI 还没出结论的新提交）；
    // main 红暂停且本轮放行 main-fix 时，再核验标签与操作者并用本轮的 mainSha，其余门禁照旧
    const roundCache = getRoundLookupCache(laneState)
    const mainFixBypass = roundCache.mainFixBypass ?? null
    if (mainFixBypass) {
      if (base !== MAIN || !mainFixBypass.itemIds.has(item.id) || !hasLabel(pr, mainFixBypass.label)) {
        return { reason: `main_red_paused: 期望标签 ${mainFixBypass.label}` }
      }
      const fixActor = await toLabelActorVerdict({ facts, label: mainFixBypass.label, actors: mainFixBypass.actors })
      if (!fixActor.ok) return { reason: `main_fix_${fixActor.reason}` }
    }
    const target = base === MAIN
      ? { policy: repoPolicy, sha: mainFixBypass ? mainFixBypass.sha : laneState.checkedMainSha }
      : await toIntegrationTarget({ repo: item.repo, branch: base, repoPolicy, laneState, client, roundCache })
    const targetEvents = target.events ?? []
    if (target.frozen) {
      laneState.frozen = { reason: target.frozen, at: new Date().toISOString() }
      return { stopLane: true, reason: target.frozen, events: [...targetEvents, { type: 'lane_frozen', repo: item.repo, reason: target.frozen }] }
    }
    if (target.hold) return { reason: target.hold, ...(targetEvents.length ? { events: targetEvents } : {}) }

    if (repoPolicy.mivoIntegrationCiRequired === false && item.autoIntakeLabel && !item.autoIntakeBypassHead) item.autoIntakeRequireCurrentHead = true
    const actor = await toAutoIntakeActorVerdict(item, pr, facts, Boolean(item.autoIntakeLabel && !item.autoIntakeBypassHead && item.autoIntakeRequireCurrentHead))
    // 读不到标签操作者记在条目上，本轮最后和接单出错一起决定叫不叫醒伙伴（见 auto-intake.mjs settleAutoIntakeErrors）
    if (actor?.readFailed) item.autoIntakeReadError = actor.reason
    else delete item.autoIntakeReadError
    const approval = approvalRequired ? await toMivoApprovalVerdict({ facts, pr, repo: item.repo }) : null
    const allowedBlocked = approval?.admin && !mergeQueue
    const failures = await toMivoFailures({ item, pr, gql, base, repoPolicy: target.policy, facts, actor, allowedBlocked, clientFor })
    if (approval?.reason) failures.push(approval.reason)
    const events = [...targetEvents, ...toPermissionEvents(item, approval, head)]
    if (failures.length) return { reason: failures.join(' | '), events }

    const verifyApproval = approvalRequired ? async (freshPr, freshFacts) => {
      const fresh = await toMivoApprovalVerdict({ facts: freshFacts, pr: freshPr, repo: item.repo })
      events.push(...toPermissionEvents(item, fresh, head))
      if (allowedBlocked && gql.mergeStateStatus === 'BLOCKED' && !fresh.admin) return fresh.reason ?? '作者不再是可免批准的 admin，需重查 GitHub 合并状态'
      return fresh.reason
    } : null

    const mergeMethod = item.syncMain && base !== MAIN ? 'merge' : target.policy.mergeMethod
    const result = await writeMivo({ item, repoPolicy, gql, head, base, baseSha: target.sha, mergeQueue, mergeMethod, laneState, facts, client, clientFor, shadow, verifyApproval, mainFixBypass })
    return events.length ? { ...result, events: [...events, ...(result.events ?? [])] } : result
  },
}

// helpers

async function writeMivo({ item, repoPolicy, gql, head, base, baseSha, mergeQueue, mergeMethod, laneState, facts, client, clientFor, shadow, verifyApproval, mainFixBypass }) {
  const recheck = () => readPrChangeBeforeWrite({ item, repoPolicy, base, head, client, clientFor, verifyApproval, mainFixBypass })
  if (mergeQueue) {
    const changed = item.autoIntakeBypassHead || (item.orderFromBody && repoPolicy.autoIntake?.orderLineHead) || verifyApproval || mainFixBypass ? await recheck() : null
    return changed ? { reason: changed } : toEnqueue({ item, gql, head, client, shadow })
  }
  if (!baseSha) return { stopLane: true, reason: 'main_not_checked: 本轮没有确认 main 的 CI，跳过' }
  if (gql.mergeStateStatus !== 'BEHIND') {
    const changed = await recheck()
    return changed ? { reason: changed } : toDirectMerge({ item, head, base, baseSha, mergeMethod, laneState, client, shadow, recordBlock: Boolean(verifyApproval) })
  }
  const behind = await facts.behindBy(baseSha, head)
  if (behind > 0) {
    const changed = await recheck()
    return changed ? { reason: changed } : toUpdateBranch({ item, head, base, behind, client, shadow })
  }
  return { stopLane: base === MAIN, reason: `merge_state: BEHIND（${base} 已越过本轮检查的 ${baseSha.slice(0, 8)}），下一轮重判` }
}

// 集成分支：按这个分支自己的生效规则比对必需检查（改松就冻结车道，和 main 一样），分支头未满足全绿规则（和 main 同一条规则）就留在队列。
// 集成分支不绿只挡合进它的 PR，不暂停整条车道：main 的 PR 照常合。
// 钉住的分支头按分支分开记在 laneState.checkedBaseShas，一个分支前进不影响别的分支。
async function toIntegrationTarget({ repo, branch, repoPolicy, laneState, client, roundCache = createRoundLookupCache() }) {
  const requiredChecks = [...repoPolicy.requiredChecks.filter((context) => context !== 'review-pr'), MIVO_INTEGRATION_REVIEW_CHECK]
  const statusCreators = new Map(repoPolicy.statusCreators ?? [])
  for (const [context, login] of repoPolicy.mivoIntegrationStatusCreators ?? []) statusCreators.set(context, login)
  const policy = { ...repoPolicy, requiredChecks, mergeMethod: repoPolicy.mivoIntegrationMergeMethod, statusCreators }
  const integrationId = repoPolicy.mivoIntegrationId === undefined ? repoPolicy.integrationId : repoPolicy.mivoIntegrationId
  const rules = await toRequiredChecksVerdict({ client, repo, repoPolicy: { ...policy, integrationId }, branch })
  if (!rules.ok) return { frozen: `${rules.reason}（${branch}）` }
  let sha
  try {
    sha = (await client.request('GET', `/repos/${repo}/branches/${encodeURIComponent(branch)}`)).commit.sha
  } catch (err) {
    if (err instanceof GitHubError && err.status === 404) return { hold: `base_branch_missing: ${branch} 不存在` }
    throw err
  }
  const latest = repoPolicy.mivoIntegrationCiRequired ? await readBranchCiRun({ client, repo, branch, sha, workflow: repoPolicy.mivoCiWorkflow }) : null
  const ciHold = repoPolicy.mivoIntegrationCiRequired ? toCiRunHold(latest) : null
  if (ciHold) return { hold: `base_ci_not_success: ${branch} ${sha.slice(0, 8)} ${ciHold}` }
  const verdict = repoPolicy.mivoIntegrationCiRequired ? await toCheckVerdict({ client, repo, sha, roundCache, budgetKey: 'other' }) : null
  const notGreen = verdict ? toNotGreenText(verdict) : null
  if (notGreen) return { hold: `base_checks_not_green: ${branch} ${sha.slice(0, 8)} ${notGreen}`, events: verdict.events }
  laneState.checkedBaseShas = { ...laneState.checkedBaseShas, [branch]: sha }
  return { policy, sha, events: verdict?.events ?? [] }
}

// 从 Actions check run 的 details_url 提取同仓 workflow run 编号（形如 https://github.com/<owner>/<repo>/actions/runs/<run_id>/job/<job_id>）
function extractWorkflowRunId(detailsUrl, repo) {
  if (typeof detailsUrl !== 'string' || !detailsUrl) return null
  let url
  try {
    url = new URL(detailsUrl)
  } catch {
    return null
  }
  if (url.origin !== 'https://github.com' || url.username || url.password) return null
  const m = url.pathname.match(/^\/([^/]+\/[^/]+)\/actions\/runs\/([1-9]\d*)(?:\/|$)/)
  if (!m || m[1].toLowerCase() !== repo.toLowerCase()) return null
  return m[2]
}

// 分支头提交上不绿的检查的结构化结果（#48 CI 红灯监视要分清真失败和还没出结论）：
// 只算 push 触发的检查（#36）：GitHub Actions 的 check run 按所属 check suite 找到 workflow run，event 是 push 才算，
// dynamic（CodeQL 默认配置）只算名字是「Push on …」的；workflow_dispatch / schedule / issue_comment / workflow_run 等都不算。
// 别的 App 写的 check run 照旧都算。按提交查到的列表里找不到所属运行时（#74），先从 details_url 取运行编号直接查那次运行，
// 返回的 check_suite_id 一致且有有效 event 才采用（同轮内同 suite 只查一次，main 与非 main 路径各自每轮最多查 10 个，成功记只进日志的 check_suite_resolved）；仍查不到才按来源未知。
// 先按来源筛再取最新：定时重跑的同名 CodeQL 比 push 那次新，先取最新会把 push 那次的结果丢掉。
// 筛完按（写入的 App，名字）分组取最新一次（id 最大），必须 completed 且结论是 success / skipped / neutral；
// 同名检查可能来自不同 App，只按名字取会让别的 App 较新的成功盖掉这个 App 的失败。
// commit status 有条目时合并状态必须是 success（没有条目时 GitHub 给的合并状态是 pending，不算不绿）；一个算数的 check run 都没有也不算绿。
// 读取失败或分页读不全按不绿处理，不拿读到的部分当全部。失败的排在未完成的前面，各自按名字排序，原因不随接口返回顺序变。
// failed 已结束且不算绿的检查、失败的 commit status；unfinished 还在跑的；unknown 来源未知的、合并状态说不清的；
// readError 读取失败或读不全；empty 一个算数的 check run 都没有；events 只进日志的事件（如 check_suite_resolved）
async function toCheckVerdict({ client, repo, sha, roundCache = createRoundLookupCache(), budgetKey = 'other' }) {
  const verdict = { failed: [], unfinished: [], unknown: [], greenNames: new Set(), readError: null, empty: false, events: [] }
  let checkRuns
  let workflowRuns
  let combined
  try {
    checkRuns = await readAllPages(client, `/repos/${repo}/commits/${sha}/check-runs`, 'check_runs')
    if (checkRuns.missing) return { ...verdict, readError: `check run 读不全：${checkRuns.missing}` }
    workflowRuns = await readAllPages(client, `/repos/${repo}/actions/runs?head_sha=${sha}&exclude_pull_requests=true`, 'workflow_runs')
    if (workflowRuns.missing) return { ...verdict, readError: `workflow run 读不全：${workflowRuns.missing}` }
    combined = await client.request('GET', `/repos/${repo}/commits/${sha}/status?per_page=100`)
  } catch (err) {
    return { ...verdict, readError: `检查读取失败（${err.message}）` }
  }
  const bySuite = new Map(workflowRuns.items.filter((wr) => wr.check_suite_id != null).map((wr) => [wr.check_suite_id, wr]))
  const lookupCountKey = budgetKey === 'main' ? 'mainLookups' : 'otherLookups'
  for (const run of checkRuns.items) {
    if (run.app?.slug !== ACTIONS_APP_SLUG) continue
    const suiteId = run.check_suite?.id
    if (suiteId == null || bySuite.has(suiteId)) continue
    if (roundCache.suites.has(suiteId)) {
      bySuite.set(suiteId, roundCache.suites.get(suiteId))
      continue
    }
    const runId = extractWorkflowRunId(run.details_url, repo)
    if (!runId) continue
    if (roundCache[lookupCountKey] >= MAX_DIRECT_RUN_LOOKUPS) continue
    roundCache[lookupCountKey] += 1
    try {
      const wr = await client.request('GET', `/repos/${repo}/actions/runs/${runId}`)
      if (wr?.check_suite_id === suiteId && typeof wr.event === 'string' && wr.event) {
        bySuite.set(suiteId, wr)
        roundCache.suites.set(suiteId, wr)
        if (!roundCache.loggedSuites.has(suiteId)) {
          roundCache.loggedSuites.add(suiteId)
          verdict.events.push({ type: 'check_suite_resolved', repo, sha: sha.slice(0, 8), checkSuiteId: suiteId, runId: wr.id ?? Number(runId), event: wr.event })
        }
      } else {
        bySuite.set(suiteId, null)
        roundCache.suites.set(suiteId, null)
      }
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) {
        bySuite.set(suiteId, null)
        roundCache.suites.set(suiteId, null)
      } else {
        return { ...verdict, readError: `检查读取失败（${err.message}）` }
      }
    }
  }
  const latest = new Map()
  const unknown = new Set()
  for (const run of checkRuns.items) {
    if (run.app?.slug === ACTIONS_APP_SLUG) {
      const wr = bySuite.get(run.check_suite?.id)
      if (!wr) {
        unknown.add(`${run.name}=来源未知（check suite ${run.check_suite?.id ?? 'none'} 没有对应的 workflow run）`)
        continue
      }
      if (!isPushTriggered(wr)) continue
    }
    const key = `${run.app?.id ?? 'none'}\u0000${run.name}`
    if (!(latest.get(key)?.id > run.id)) latest.set(key, run)
  }
  verdict.unknown.push(...unknown)
  // 一个算数的 check run 都没有：暂停原因照旧写 no_check_runs；commit status 仍要看，明确失败时 CI 红灯监视要报
  verdict.empty = latest.size === 0 && unknown.size === 0
  for (const run of latest.values()) {
    if (!isCheckRunCompleted(run)) verdict.unfinished.push(`${run.name}=${run.status}`)
    else if (!GREEN_CONCLUSIONS.has(run.conclusion)) verdict.failed.push(`${run.name}=${run.conclusion}`)
    else verdict.greenNames.add(run.name)
  }
  if ((combined.total_count ?? 0) > 0 && combined.state !== 'success') {
    const bad = (combined.statuses ?? []).filter((st) => st.state !== 'success')
    // 明细里没有不成功的条目（超过 100 条、失败项在后面的页）：聚合状态是 failure / error 就算失败，pending 说不清
    if (bad.length === 0) (['failure', 'error'].includes(combined.state) ? verdict.failed : verdict.unknown).push(`commit_status=${combined.state}`)
    for (const st of bad) (st.state === 'pending' ? verdict.unfinished : verdict.failed).push(`${st.context}=${st.state}`)
    // 看得见的不成功条目都是 pending、聚合却是 failure / error：失败项在后面的页。只给 CI 红灯监视用（hiddenFailed），暂停原因文字不变
    if (bad.length > 0 && bad.every((st) => st.state === 'pending') && ['failure', 'error'].includes(combined.state)) verdict.hiddenFailed = [`commit_status=${combined.state}`]
  }
  return verdict
}

// 结构化结果 → 暂停原因里的文字（来源未知、合并状态说不清的和失败的排在一起，与拆分前一致）；全绿返回 null
function toNotGreenText(verdict) {
  if (verdict.readError) return verdict.readError
  if (verdict.empty) return 'no_check_runs: 还没有任何 push 触发的 check run'
  const all = [...[...verdict.unknown, ...verdict.failed].sort(), ...[...verdict.unfinished].sort()]
  return all.length === 0 ? null : toListText(all)
}

const toListText = (all) => (all.length > MAX_LISTED_CHECKS ? `${all.slice(0, MAX_LISTED_CHECKS).join(', ')} 等 ${all.length} 项` : all.join(', '))

const isPushTriggered = (wr) => wr.event === 'push' || (wr.event === 'dynamic' && DYNAMIC_PUSH_NAME.test(wr.name ?? ''))

// 按 total_count 读完全部分页（每页 100，最多 10 页）；读不全时 missing 写明共几个、读到几个
async function readAllPages(client, path, field) {
  const items = []
  let total = 0
  for (let page = 1; page <= 10; page++) {
    const data = await client.request('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
    const batch = data[field] ?? []
    items.push(...batch)
    total = data.total_count ?? items.length
    if (batch.length < 100 || items.length >= total) break
  }
  return { items, missing: items.length < total ? `共 ${total} 个，只读到 ${items.length} 个` : null }
}

// 写请求之前不走 facts 缓存重读 PR：从快照到写之间（要读规则、分支头、CI、检查），PR 可能被改到别的分支或换了 head，
// 而合并接口只锁 head（sha）、update-branch 只锁 expected_head_sha，都锁不住目标分支。影子模式也先复核，判断和真合并一致。
// 重读到写请求之间仍有极短窗口，GitHub 没有锁 base 的参数，关不死。
async function readPrChangeBeforeWrite({ item, repoPolicy, base, head, client, clientFor, verifyApproval, mainFixBypass }) {
  const pr = await client.request('GET', `/repos/${item.repo}/pulls/${item.number}`)
  const changes = []
  if (pr.state !== 'open') changes.push(`state 期望 open，实际 ${pr.state}`)
  // 门禁拒绝 Draft，复核也拒绝：merge 接口会拒 Draft，update-branch 不会，会改写作者已暂停的 PR
  if (pr.draft === true) changes.push('draft 期望 false，实际 true')
  if (pr.base?.ref !== base) changes.push(`base 期望 ${base}，实际 ${pr.base?.ref}`)
  if (pr.head?.sha !== head) changes.push(`head 期望 ${head.slice(0, 8)}，实际 ${pr.head?.sha?.slice(0, 8)}`)
  // 自动接单的条目：门禁检查后标签被审查机摘掉，也不写
  const labelMissing = toLabelMissing(item, pr)
  if (labelMissing) changes.push(labelMissing)
  const facts = createFacts({ client, repo: item.repo, number: item.number })
  if (mainFixBypass && changes.length === 0) {
    if (!hasLabel(pr, mainFixBypass.label)) changes.push(`main_fix_label_missing: 期望标签 ${mainFixBypass.label}，PR 上没有`)
    else {
      const fixActor = await toLabelActorVerdict({ facts, label: mainFixBypass.label, actors: mainFixBypass.actors })
      if (!fixActor.ok) changes.push(`main_fix_${fixActor.reason}`)
    }
  }
  if (item.autoIntakeBypassHead && changes.length === 0) {
    const verdict = await toMaintainerBypassVerdict({ facts, pr, repo: item.repo })
    if (!verdict.ok) changes.push(verdict.reason)
  }
  if (item.autoIntakeLabel && !item.autoIntakeBypassHead && item.autoIntakeRequireCurrentHead && changes.length === 0) {
    const actor = await toAutoIntakeActorVerdict(item, pr, facts, true)
    if (actor && !actor.ok) changes.push(actor.reason)
    if (actor?.readFailed) item.autoIntakeReadError = actor.reason
  }
  if (item.orderFromBody && repoPolicy.autoIntake?.orderLineHead && changes.length === 0) {
    const verdict = await toOrderLineHeadVerdict({ body: pr.body, repo: item.repo, number: item.number, head, author: pr.user?.login, evidenceAuthors: repoPolicy.autoIntake.orderLineEvidenceAuthors, clientFor })
    if (!verdict.ok) changes.push(`${verdict.code}: ${verdict.reason}`)
  }
  if (verifyApproval && changes.length === 0) {
    const reason = await verifyApproval(pr, facts)
    if (reason) changes.push(reason)
  }
  return changes.length ? `pr_changed_before_write: ${changes.join('；')}` : null
}

async function toEnqueue({ item, gql, head, client, shadow }) {
  if (shadow) {
    const events = item.shadowLoggedHead === head ? [] : [{ type: 'would_enqueue', repo: item.repo, pr: item.number, head }]
    item.shadowLoggedHead = head
    return { reason: 'shadow_would_enqueue', events }
  }
  await client.graphql(ENQUEUE, { id: gql.id, oid: head })
  item.queueState = 'enqueued'
  return { reason: 'enqueued', events: [{ type: 'enqueued', repo: item.repo, pr: item.number, head }] }
}

// 追目标分支会换 head：CI 和审查机都要在新 head 上重跑，下一轮门禁按新 head 重新判断。
// update-branch 总是并入 PR 自己的目标分支，集成分支 PR 追的是集成分支，不是 main
async function toUpdateBranch({ item, head, base, behind, client, shadow }) {
  const reason = `up_to_date: 落后 ${base} ${behind} 个提交`
  if (shadow) {
    const events = item.shadowLoggedHead === `update:${head}` ? [] : [{ type: 'would_update_branch', repo: item.repo, pr: item.number, head }]
    item.shadowLoggedHead = `update:${head}`
    return { stopLane: true, reason: `shadow_would_update_branch | ${reason}`, events }
  }
  await client.request('PUT', `/repos/${item.repo}/pulls/${item.number}/update-branch`, { expected_head_sha: head })
  return { stopLane: true, reason: `update_branch_requested | ${reason}`, events: [{ type: 'update_branch', repo: item.repo, pr: item.number, head }] }
}

async function toDirectMerge({ item, head, base, baseSha, mergeMethod, laneState, client, shadow, recordBlock }) {
  if (shadow) {
    const events = item.shadowLoggedHead === head ? [] : [{ type: 'would_merge', repo: item.repo, pr: item.number, head }]
    item.shadowLoggedHead = head
    return { stopLane: true, reason: 'shadow_would_merge', events }
  }
  let res
  const block = (detail) => {
    const reason = 'merge_blocked: ' + detail
    delete item.retryableMergeNotice
    item.mergeBlocked = { head, reason }
    return { status: 'merge_blocked', stopLane: true, reason, events: [{ type: 'merge_blocked', repo: item.repo, pr: item.number, head, reason }] }
  }
  const retryable = (detail) => {
    const reason = 'merge_retryable: ' + detail
    const notice = `${head}|${detail}`
    const type = item.retryableMergeNotice === notice ? 'merge_retryable_waiting' : 'merge_retryable'
    item.retryableMergeNotice = notice
    return { reason, events: [{ type, repo: item.repo, pr: item.number, head, reason }] }
  }
  try {
    res = await client.request('PUT', `/repos/${item.repo}/pulls/${item.number}/merge`, { sha: head, merge_method: mergeMethod })
    if (res?.merged === false) {
      const detail = res.message || 'GitHub 未合并该 PR'
      if (isRecoverableMergeRefusal(detail)) return retryable(detail)
      if (recordBlock) return block(detail)
    }
    if (recordBlock && (res?.merged !== true || !res.sha)) throw new Error('GitHub 没有返回明确的合并结果')
  } catch (err) {
    if (err instanceof GitHubError && [403, 405, 422].includes(err.status) && isRecoverableMergeRefusal(err.detail ?? '')) {
      return retryable(err.detail)
    }
    if (recordBlock && err instanceof GitHubError && isRuleRefusal(err)) return block(err.detail || err.message)
    if (err instanceof GitHubError && [405, 409, 422].includes(err.status)) {
      return { stopLane: true, reason: `merge_refused: ${err.message}`, events: [{ type: 'merge_refused', repo: item.repo, pr: item.number, reason: err.message }] }
    }
    // 网络错误或 5xx：GitHub 那边可能已经合了。下一轮会把它当成别人合的、跳过核对，所以这里直接冻结等人看
    const reason = `merge_result_unknown: #${item.number} 合并请求没拿到明确结果（${err.message}），可能已合入；看过 PR 和 ${base} CI 再 unfreeze`
    laneState.frozen = { reason, at: new Date().toISOString() }
    return { stopLane: true, reason, events: [{ type: 'lane_frozen', repo: item.repo, reason }] }
  }
  delete item.retryableMergeNotice
  const events = [{ type: 'merged', repo: item.repo, pr: item.number, head, mergeSha: res.sha }]
  const freeze = (reason) => {
    laneState.frozen = { reason, at: new Date().toISOString() }
    events.push({ type: 'lane_frozen', repo: item.repo, reason })
  }
  // 已经合进去了：核对失败也不能抛错（抛了这条就记不成 merged，下一轮会当成别人合的，核对就丢了）
  let parents
  try {
    parents = (await client.request('GET', `/repos/${item.repo}/commits/${res.sha}`)).parents ?? []
  } catch (err) {
    freeze(`merge_parent_unverified: #${item.number} 已合入 ${res.sha.slice(0, 8)}，但读不到合并提交（${err.message}），无法确认组合测过；看过 ${base} CI 再 unfreeze`)
    return { status: 'merged', reason: `merged ${res.sha}`, stopLane: true, events }
  }
  // squash / rebase 的合并提交只有一个父提交（检查时的分支头）；merge 的是两个：检查时的分支头 + 锁定的 head
  const expected = mergeMethod === 'merge' ? [baseSha, head] : [baseSha]
  if (parents.length !== expected.length || parents.some((p, i) => p.sha !== expected[i])) {
    const actual = parents.map((p) => p.sha.slice(0, 8)).join(',') || 'none'
    freeze(`merged_on_moved_${base === MAIN ? 'main' : 'base'}: #${item.number} 合并时 ${base} 已不是检查时的 ${baseSha.slice(0, 8)}（合并提交的父提交 ${actual}），这个组合没测过；${base} CI 通过后再 unfreeze`)
  }
  return { status: 'merged', reason: `merged ${res.sha}`, stopLane: true, events }
}

// 自动接单按接单时的路径重验：维护者放行按当前 head 重验放行证据（放行本身不绑定接单时的旧 head，#70），普通路径要求可信标签。
async function toAutoIntakeActorVerdict(item, pr, facts, requireCurrentHead) {
  if (item.autoIntakeBypassHead) {
    return toMaintainerBypassVerdict({ facts, pr, repo: item.repo })
  }
  if (!item.autoIntakeLabel || toLabelMissing(item, pr)) return null
  return toLabelActorVerdict({ facts, label: item.autoIntakeLabel, actors: item.autoIntakeLabelActors, currentPr: requireCurrentHead ? pr : undefined })
}

const GENERIC_REFUSAL_WRAPPER = /^(?:(?:GH\d+:\s*)?(?:repository rule violations found|resource blocked|pull request is not mergeable|protected branch update failed(?:\s+for\s+\S+)?|merge failed|unable to merge))(?:\.?)$/i
const LEADING_WRAPPER_PREFIX = /^(?:(?:GH\d+:\s*)?(?:repository rule violations found|resource blocked|pull request is not mergeable|protected branch update failed(?:\s+for\s+\S+)?|merge failed|unable to merge)):\s*/i
const QUOTED_CHECK_NAME = '"[^"\\n]+"'
const QUOTED_CHECK_LIST = `${QUOTED_CHECK_NAME}(?:, ${QUOTED_CHECK_NAME})*(?:,? and ${QUOTED_CHECK_NAME})?`
const UNQUOTED_CHECK_WORD = '(?!(?:is|are|was|were|has|have|had|must|can|cannot|fail(?:ed|ing|ure)?|error(?:ed)?|block(?:ed|ing)?|reject(?:ed)?|missing|unresolved|timed[_-]?out|cancell?ed)\\b)[^"\\s,;；:]+'
const UNQUOTED_CHECK_NAME = `${UNQUOTED_CHECK_WORD}(?: ${UNQUOTED_CHECK_WORD})*`
const CHECK_SUBJECT = `(?:${QUOTED_CHECK_LIST}|${UNQUOTED_CHECK_NAME})`
const RECOVERABLE_CHECK_CLAUSE = new RegExp(
  `^(?:(?:\\d+ of \\d+ )?(?:required )?status checks?(?: ${CHECK_SUBJECT})? (?:is|are) (?:expected|pending|queued|in[ _-]progress|waiting|requested|running)|(?:required )?status checks?(?: ${CHECK_SUBJECT})? (?:has|have) not (?:been )?(?:completed|reported|started)|waiting (?:for|on) (?:required )?status(?: checks?)?(?: to be reported)?)(?:\\.?)$`,
  'i',
)

// 必需检查未提供 / 排队 / 进行中（如 Required status check ... is expected）属可恢复拒绝，不落 merge_blocked；
// 先按句拆开并折叠空白确保线性匹配，任一句混入非此类原因（冲突、缺批准、未解决讨论、检查失败等）都不判可恢复。
export function isRecoverableMergeRefusal(detail) {
  if (typeof detail !== 'string' || !detail.trim()) return false
  const parts = detail.split(/[；\n]+|\.\s+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  const rawClauses = parts.length > 1 && GENERIC_REFUSAL_WRAPPER.test(parts[0]) ? parts.slice(1) : parts
  const clauses = rawClauses.map((clause, i) => (i === 0 ? clause.replace(LEADING_WRAPPER_PREFIX, '') : clause)).filter(Boolean)
  return clauses.length > 0 && clauses.every((clause) => RECOVERABLE_CHECK_CLAUSE.test(clause))
}

function isRuleRefusal(err) {
  if (err.status === 405) return true
  return [403, 422].includes(err.status) && /(?:GH006|GH013|rule|protect|review|approval|approving|thread|CodeQL|code quality|code scanning|required status check)/i.test(err.detail ?? '')
}

function toPermissionEvents(item, approval, head) {
  if (!approval) return []
  const reason = approval.permissionReason
  const notice = reason && head + '|' + reason
  if (notice === item.permissionNotice) return []
  item.permissionNotice = notice
  return notice ? [{ type: 'mivo_author_permission_unknown', repo: item.repo, pr: item.number, head, reason }] : []
}

async function toMivoFailures({ item, pr, gql, base, repoPolicy, facts, actor, allowedBlocked, clientFor }) {
  const failures = []
  const authorMismatch = toAuthorMismatch('mivo', pr.user?.login)
  if (authorMismatch) failures.push(`author: ${authorMismatch}`)
  // 自动接单仍按接单时的标签或维护者放行路径复核；其余门禁一条不少
  const labelMissing = toLabelMissing(item, pr)
  if (labelMissing) failures.push(labelMissing)
  if (actor && !actor.ok) failures.push(actor.reason)
  if (item.orderFromBody && repoPolicy.autoIntake?.orderLineHead) {
    const verdict = await toOrderLineHeadVerdict({ body: pr.body, repo: item.repo, number: item.number, head: pr.head.sha, author: pr.user?.login, evidenceAuthors: repoPolicy.autoIntake.orderLineEvidenceAuthors, clientFor })
    if (!verdict.ok) failures.push(`${verdict.code}: ${verdict.reason}`)
  }
  if (pr.draft) failures.push('not_draft: draft')
  if (pr.base.ref !== base) failures.push(`base: 期望 ${base}，实际 ${pr.base.ref}`)
  const states = await facts.checkStates(pr.head.sha)
  const bad = repoPolicy.requiredChecks.flatMap((context) => {
    const s = states.get(context)
    const statusCreator = repoPolicy.statusCreators?.get(context)
    if (statusCreator !== undefined) {
      const status = s?.kind === 'status' ? s : s?.shadowedStatus
      if (!status?.passed) return [`${context}=${status?.state ?? 'missing'}`]
      if (status.creator !== statusCreator) return [`${context}: 提交状态写入方不是 ${statusCreator}`]
      return []
    }
    if (!s?.passed) return [`${context}=${s?.state ?? 'missing'}`]
    if (repoPolicy.integrationId !== null && (s.kind !== 'check' || s.appId !== repoPolicy.integrationId)) return [`${context}: 写入方不是 integration ${repoPolicy.integrationId}`]
    return []
  })
  if (bad.length) failures.push(`required_checks: ${bad.join(', ')}`)
  const open = await facts.unresolvedThreads()
  if (open > 0) failures.push(`threads_resolved: 未解决讨论 ${open} 条`)
  // mergeStateStatus 按调用者计算，这里是 App 自己看到的值
  // BEHIND 留给后面追目标分支（开了 strict 的分支上，落后的 PR 是 BEHIND 而不是 CLEAN）
  if (!['CLEAN', 'BEHIND'].includes(gql.mergeStateStatus) && !(allowedBlocked && gql.mergeStateStatus === 'BLOCKED')) failures.push(`merge_state: ${gql.mergeStateStatus}`)
  return failures
}
