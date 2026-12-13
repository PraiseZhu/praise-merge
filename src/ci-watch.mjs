// CI 红灯监视（#48，2026-11-12 用户定：「我的集成分支 CI 变红时给我发飞书通知；main 红时也给我发飞书通知」）。
// 已完成且结论为 success 或 failure 的 ci.yml，按同一提交的逐项最新检查判红或判绿；其余已完成的结论仍报红。
// 同一分支同一提交只报一次；集成分支转绿报一次恢复（main 转绿沿用 lane_resumed）。
// 事件交给伙伴，由伙伴用飞书机器人发给用户（见 docs/operations.md「CI 变红飞书通知」）。
// 红灯事件带上该通知谁（#53，2026-11-20 用户定：「谁的 pr 让 main 红了飞书通知谁；谁的集成分支红了飞书通知谁」）：
// cause 是弄红它的 PR（findRedCause），owners 是集成分支的负责人（toBranchOwners）。这里只有 GitHub 账号，邮箱在发送时才查。
import { toDistinctLogins } from './roster.mjs'

export const INTEGRATION_PREFIX = 'integration/'
export const RED_EVENT_TYPES = new Set(['main_ci_red', 'integration_ci_red'])
export const NIGHTLY_RED_TYPE = 'main_nightly_red'
export const FAILED_JOB_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure'])
const MAX_LISTED = 10
const MAIN_BRANCH = 'main'
const GREEN_RUN_CONCLUSIONS = new Set(['success', 'skipped', 'neutral'])
// 找弄红它的提交时最多往回走几步、最多花多久；走满或超时还没碰到绿的提交就按「找不准」处理
export const MAX_CAUSE_STEPS = 10
export const CAUSE_WALK_TIMEOUT_MS = 20_000
// 读「提交关联的 PR」的限时。往回找和这一步都限时：GitHub 请求卡住时不能把整轮巡检拖到超时、连红灯事件一起丢掉
export const CAUSE_PULLS_TIMEOUT_MS = 8_000
// 一轮巡检里找弄红它的 PR 总共最多花多久（好几个分支同一轮变红时合计）。用完以后剩下的红灯直接按查不到处理，整轮不会被拖过巡检的 150 秒上限
export const CAUSE_ROUND_TIMEOUT_MS = 45_000

// 在用的集成分支：开放 PR 的目标分支，或同仓 PR 的源分支（集成分支合回 main 的阶段 PR），是 integration/* 的
export function toWatchedBranches(prs, repo) {
  const used = new Map()
  const add = (branch, number) => {
    if (!used.has(branch)) used.set(branch, new Set())
    used.get(branch).add(number)
  }
  for (const pr of prs ?? []) {
    if (pr.base?.ref?.startsWith(INTEGRATION_PREFIX)) add(pr.base.ref, pr.number)
    // 源仓库必须明确是本仓：fork 删掉后 GitHub 给 head.repo=null，不能当成本仓的分支
    const sameRepo = pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase()
    if (sameRepo && pr.head?.ref?.startsWith(INTEGRATION_PREFIX)) add(pr.head.ref, pr.number)
  }
  return new Map([...used].sort(([a], [b]) => a.localeCompare(b)).map(([branch, prs]) => [branch, [...prs].sort((x, y) => x - y)]))
}

const toList = (items) => (items.length > MAX_LISTED ? `${items.slice(0, MAX_LISTED).join(', ')} 等 ${items.length} 项` : items.join(', '))

// 判红用的失败项：明细里的失败，加上「看得见的都是 pending、聚合却是 failure / error」时的聚合状态（hiddenFailed）
const toRedFailures = (verdict) => [...verdict.failed, ...(verdict.hiddenFailed ?? [])]

export function toCiRunHold(run) {
  if (!run) return 'no_run'
  if (run.status === 'completed' && ['success', 'failure'].includes(run.conclusion)) return null
  return `${run.status}/${run.conclusion}`
}

export function extractFailedJobNames(jobs = []) {
  const names = new Set()
  for (const job of jobs ?? []) {
    if (job?.name && FAILED_JOB_CONCLUSIONS.has(job.conclusion)) names.add(job.name)
  }
  return [...names].sort()
}

export async function readRunAttemptJobs({ client, repo, runId, attempt = 1 }) {
  const jobs = []
  let total = 0
  for (let page = 1; page <= 10; page++) {
    const data = await client.request('GET', `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`)
    const batch = data?.jobs ?? []
    jobs.push(...batch)
    total = data?.total_count ?? jobs.length
    if (batch.length < 100 || jobs.length >= total) break
  }
  if (jobs.length < total && extractFailedJobNames(jobs).length === 0) {
    throw new Error(`jobs 读不全：共 ${total} 个，只读到 ${jobs.length} 个`)
  }
  return jobs
}

function toRunMeta(run, failedJobs = []) {
  if (run?.id == null) return {}
  return {
    runId: run.id,
    runAttempt: run.run_attempt ?? 1,
    ...(run.html_url ? { runUrl: run.html_url } : {}),
    ...(run.name ? { workflowName: run.name } : {}),
    ...(failedJobs.length ? { failedJobs } : {}),
  }
}

export function classifyBranchCi(run, verdict, jobs = null) {
  if (!run) return { state: 'pending' }
  if (run.status !== 'completed') {
    if (Array.isArray(jobs)) {
      const failed = extractFailedJobNames(jobs)
      if (failed.length) {
        const details = failed.map((name) => `${name}=${jobs.find((j) => j.name === name && FAILED_JOB_CONCLUSIONS.has(j.conclusion)).conclusion}`)
        return { state: 'red', detail: toList(details), ...toRunMeta(run, failed) }
      }
    }
    return { state: 'pending' }
  }
  if (toCiRunHold(run)) {
    const failed = Array.isArray(jobs) ? extractFailedJobNames(jobs) : []
    const detail = failed.length
      ? toList(failed.map((name) => `${name}=${jobs.find((j) => j.name === name && FAILED_JOB_CONCLUSIONS.has(j.conclusion)).conclusion}`))
      : `CI=${run.conclusion}`
    return { state: 'red', detail, conclusion: run.conclusion ?? null, ...toRunMeta(run, failed) }
  }
  if (verdict.readError) return { state: 'pending' }
  const failures = toRedFailures(verdict)
  if (failures.length) {
    const failed = Array.isArray(jobs) ? extractFailedJobNames(jobs) : []
    const fallbackJobs = failed.length ? failed : (run.id != null ? [...new Set(failures.map((f) => f.replace(/=[^=]+$/, '')))].sort() : [])
    return { state: 'red', detail: toList([...failures].sort()), ...toRunMeta(run, fallbackJobs) }
  }
  // #80：运行已结束且整体失败，且该次尝试的作业列表里有未被后续绿色 check run 覆盖（#57 重跑）的失败作业时，仍判红，不放行合并
  if (run.conclusion === 'failure' && Array.isArray(jobs)) {
    const greenNames = verdict.greenNames instanceof Set ? verdict.greenNames : new Set()
    const uncovered = extractFailedJobNames(jobs).filter((name) => !greenNames.has(name))
    if (uncovered.length) {
      const details = uncovered.map((name) => `${name}=${jobs.find((j) => j.name === name && FAILED_JOB_CONCLUSIONS.has(j.conclusion)).conclusion}`)
      return { state: 'red', detail: toList(details), ...toRunMeta(run, uncovered) }
    }
  }
  if (verdict.unfinished.length || verdict.unknown.length || verdict.empty) return { state: 'pending' }
  return { state: 'green' }
}

export async function readBranchCiRun({ client, repo, branch, sha, workflow = 'ci.yml' }) {
  return (await client.request('GET', `/repos/${repo}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(branch)}&event=push&head_sha=${sha}&per_page=1`)).workflow_runs?.[0]
}

export async function readNightlyRuns({ client, repo, workflow, branch = MAIN_BRANCH, perPage = 10 }) {
  const data = await client.request('GET', `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&per_page=${perPage}`)
  return data?.workflow_runs ?? []
}

export async function readLatestNightlyRun({ client, repo, workflow, branch = MAIN_BRANCH }) {
  return (await readNightlyRuns({ client, repo, workflow, branch, perPage: 1 }))[0] ?? null
}

async function toBranchCiState({ client, repo, branch, sha, toCheckVerdict, workflow }) {
  const run = await readBranchCiRun({ client, repo, branch, sha, workflow })
  const verdict = toCiRunHold(run) ? null : await toCheckVerdict({ client, repo, sha })
  return classifyBranchCi(run, verdict)
}

// main 红灯：同一提交同一尝试只报一次（laneState.mainRedSha + mainRedAttempt）；转绿时清掉，同一提交重跑又红会再报
export function toMainRedEvents({ repo, laneState, sha, ci, workflow }) {
  if (ci.state === 'green') {
    delete laneState.mainRedSha
    delete laneState.mainRedAttempt
    return []
  }
  const runKey = ci.runId != null ? `${ci.runId}:${ci.runAttempt ?? 1}` : null
  const alreadyReported = laneState.mainRedSha === sha && (runKey == null || laneState.mainRedAttempt === runKey)
  if (ci.state !== 'red' || alreadyReported) return []
  laneState.mainRedSha = sha
  if (runKey != null) laneState.mainRedAttempt = runKey
  else delete laneState.mainRedAttempt
  return [{
    type: 'main_ci_red',
    repo,
    branch: 'main',
    head: sha,
    reason: `main ${sha.slice(0, 8)} ${ci.detail}`,
    ...(ci.runId != null ? { runId: ci.runId, runAttempt: ci.runAttempt ?? 1 } : {}),
    ...(ci.runUrl ? { runUrl: ci.runUrl } : ci.runId != null ? { runUrl: `https://github.com/${repo}/actions/runs/${ci.runId}` } : {}),
    ...(ci.workflowName ? { workflowName: ci.workflowName } : ci.runId != null && workflow ? { workflowName: workflow } : {}),
    ...(ci.failedJobs?.length ? { failedJobs: ci.failedJobs } : {}),
  }]
}

// 集成分支的负责人（#53）：同仓、源分支是它、目标分支是 main 的开放 PR（合回 main 的阶段 PR）的作者；没有阶段 PR 就取目标分支是它的开放 PR 的作者。
// 源分支是它、但合进别的集成分支的 PR 不算阶段 PR。多个人都算，按 PR 号排，去重。机器人账号不在这里筛，发送时才判断（见 src/red-notice.mjs）
export function toBranchOwners(prs, repo, branch) {
  const sorted = [...(prs ?? [])].sort((a, b) => a.number - b.number)
  const stage = sorted.filter((pr) => pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase() && pr.head?.ref === branch && pr.base?.ref === MAIN_BRANCH)
  const used = stage.length ? stage : sorted.filter((pr) => pr.base?.ref === branch)
  return toDistinctLogins(used.map((pr) => pr.user?.login))
}

// 提交关联的 PR 里，把这个提交合进分支的那一个：合并提交就是它的；没有就取已合并、目标分支是这个分支的；都没有返回 null（直接推送）。
// 只是「包含这个提交」的开放 PR（如集成分支合回 main 的阶段 PR）不算。pulls 必须是列表：应答异常由 findRedCause 按读失败处理，不在这里当成「没有 PR」
export function selectCausePull(pulls, { sha, branch }) {
  return pulls.find((pr) => pr.merge_commit_sha === sha) ?? pulls.find((pr) => pr.merged_at && pr.base?.ref === branch) ?? null
}

// 给 client 的每个请求带上同一个中止信号（限时用）
const withSignal = (client, signal) => ({ ...client, request: (method, path, body, opts = {}) => client.request(method, path, body, { ...opts, signal }) })

// 往回找时，这个父提交算不算「确实失败」：ci.yml 结论是失败类，或 ci.yml 成功但别的 push 检查失败（这时结果里没有 conclusion 这个键）。
// ci.yml 没成功、结论却缺失或为空的，conclusion 是 null，不算确实失败
const isFailedForCause = (ci) => ci.state === 'red' && (!('conclusion' in ci) || ci.conclusion === 'startup_failure')

// 这一轮红是从哪个提交开始的、它是哪个 PR 合进来的（#53）。按最新提交找人会找错：
// 2026-11-20 integration/generation-recovery 是 #2599 合入后变红的，之后 #2612 又合进来，分支头是 #2612 的提交。
// 从红的分支头沿第一父提交往回找：父提交在这个分支上 push 触发的 CI 确实失败（isFailedForCause）就继续往回；父提交是绿的就停，找准了（certain=true）。
// 父提交没法确认（还在跑、被取消、超时、被跳过、没有结论、没有 run、读不到）、走满 MAX_CAUSE_STEPS 步、或往回找超过 walkTimeoutMs 也停，
// 只能说「最早确认变红」（certain=false）。往回找途中的读失败只是停在已确认的提交上，不算查不到。
// 返回 { sha, pr, author, certain }：pr 没有对应的 PR 时是 null；author 是 PR 作者，没有 PR 时是提交的 GitHub 作者账号，都没有是 null。
// 读分支头提交、读提交关联的 PR 失败、超时或应答异常会抛错，由 withRedCause 接住（cause 记 null）。
// budget：可选的中止信号，整轮巡检找弄红它的 PR 的总限时（CAUSE_ROUND_TIMEOUT_MS），和每一步自己的限时同时生效。
async function findRedCauseDetail({ client, repo, branch, sha, toCheckVerdict, workflow, walkTimeoutMs = CAUSE_WALK_TIMEOUT_MS, pullsTimeoutMs = CAUSE_PULLS_TIMEOUT_MS, budget, includeContext = false }) {
  const toLimit = (ms) => (budget ? AbortSignal.any([AbortSignal.timeout(ms), budget]) : AbortSignal.timeout(ms))
  const walker = withSignal(client, toLimit(walkTimeoutMs))
  const readCommit = async (ref) => {
    const commit = await walker.request('GET', `/repos/${repo}/commits/${ref}`)
    if (!commit || typeof commit !== 'object' || !Array.isArray(commit.parents)) throw new Error(`提交 ${ref.slice(0, 8)} 的应答不是带 parents 的提交对象`)
    return commit
  }
  let cause = sha
  let commit = await readCommit(cause)
  let certain = false
  let lastGreenSha = null
  const walkedShas = [sha]
  const seen = new Set([sha])
  while (commit && seen.size <= MAX_CAUSE_STEPS) {
    const parent = commit.parents[0]?.sha
    if (!parent || seen.has(parent)) break
    seen.add(parent)
    try {
      const ci = await toBranchCiState({ client: walker, repo, branch, sha: parent, toCheckVerdict, workflow })
      if (ci.state === 'green') {
        certain = true
        lastGreenSha = parent
        break
      }
      if (!isFailedForCause(ci)) break
    } catch {
      break // 父提交的 CI 读不到或超时：按没法确认处理，停在当前提交
    }
    // 父提交确实失败：它就是目前最早确认变红的提交。它的提交对象读不到时也停在它上面（没法再往回，也拿不到提交作者），不退回到更新的提交
    cause = parent
    walkedShas.push(parent)
    commit = await readCommit(parent).catch(() => null)
  }
  const pulls = await withSignal(client, toLimit(pullsTimeoutMs)).request('GET', `/repos/${repo}/commits/${cause}/pulls?per_page=100`)
  if (!Array.isArray(pulls)) throw new Error(`提交 ${cause.slice(0, 8)} 关联的 PR 应答不是列表`)
  const pull = selectCausePull(pulls, { sha: cause, branch })
  const mergedPrs = []
  if (includeContext) {
    const seenPrs = new Set()
    for (const ref of [...walkedShas].reverse()) {
      let prNum = null
      if (ref === cause) {
        prNum = pull?.number ?? null
      } else {
        try {
          const refPulls = await withSignal(client, toLimit(pullsTimeoutMs)).request('GET', `/repos/${repo}/commits/${ref}/pulls?per_page=100`)
          if (Array.isArray(refPulls)) prNum = selectCausePull(refPulls, { sha: ref, branch })?.number ?? null
        } catch {
          // 中间提交的 PR 列表查不到不阻断主归因
        }
      }
      if (prNum != null && !seenPrs.has(prNum)) {
        seenPrs.add(prNum)
        mergedPrs.push(prNum)
      }
    }
  }
  return {
    cause: { sha: cause, pr: pull?.number ?? null, author: pull?.user?.login ?? commit?.author?.login ?? null, certain },
    lastGreenSha,
    mergedPrs,
  }
}

export async function findRedCause(args) {
  return (await findRedCauseDetail(args)).cause
}

// 回放用：从指定提交沿第一父提交往回找最后一次绿的提交和之间合入的 PR，不依赖 check-runs 全量分页
export async function findRedReplayContext({ client, repo, branch = MAIN_BRANCH, sha, workflow = 'ci.yml', walkTimeoutMs = CAUSE_WALK_TIMEOUT_MS, pullsTimeoutMs = CAUSE_PULLS_TIMEOUT_MS, budget }) {
  if (!sha) return { lastGreenSha: null, mergedPrs: [] }
  const toLimit = (ms) => (budget ? AbortSignal.any([AbortSignal.timeout(ms), budget]) : AbortSignal.timeout(ms))
  const walker = withSignal(client, toLimit(walkTimeoutMs))
  let lastGreenSha = null
  const walkedShas = [sha]
  const seen = new Set([sha])
  let commit = await walker.request('GET', `/repos/${repo}/commits/${sha}`).catch(() => null)
  while (commit && Array.isArray(commit.parents) && seen.size <= MAX_CAUSE_STEPS) {
    const parent = commit.parents[0]?.sha
    if (!parent || seen.has(parent)) break
    seen.add(parent)
    try {
      const parentRun = await readBranchCiRun({ client: walker, repo, branch, sha: parent, workflow })
      if (parentRun?.status === 'completed' && GREEN_RUN_CONCLUSIONS.has(parentRun.conclusion)) {
        lastGreenSha = parent
        break
      }
      if (!parentRun || parentRun.status !== 'completed' || !FAILED_JOB_CONCLUSIONS.has(parentRun.conclusion)) break
    } catch {
      break
    }
    walkedShas.push(parent)
    commit = await walker.request('GET', `/repos/${repo}/commits/${parent}`).catch(() => null)
  }
  const mergedPrs = []
  const seenPrs = new Set()
  for (const ref of [...walkedShas].reverse()) {
    try {
      const pulls = await withSignal(client, toLimit(pullsTimeoutMs)).request('GET', `/repos/${repo}/commits/${ref}/pulls?per_page=100`)
      if (Array.isArray(pulls)) {
        const prNum = selectCausePull(pulls, { sha: ref, branch })?.number ?? null
        if (prNum != null && !seenPrs.has(prNum)) {
          seenPrs.add(prNum)
          mergedPrs.push(prNum)
        }
      }
    } catch {
      // 单条提交查不到关联 PR 不中断回放
    }
  }
  return { lastGreenSha, mergedPrs }
}

// 监视 main 上最新一轮 nightly：失败时产出 main_nightly_red，不暂停车道；同一运行号+尝试号只报一次
export async function watchMainNightly({ repo, client, laneState, workflow, causeBudget }) {
  let runs
  try {
    runs = await readNightlyRuns({ client, repo, workflow, branch: MAIN_BRANCH, perPage: 10 })
  } catch (err) {
    return [{ type: 'ci_watch_failed', repo, branch: MAIN_BRANCH, reason: `nightly ${workflow} 读取失败（${err.message}）` }]
  }
  const latest = runs[0]
  if (!latest) return []
  const attempt = latest.run_attempt ?? 1
  const runKey = latest.id != null ? `${latest.id}:${attempt}` : latest.head_sha
  if (latest.status === 'completed') {
    if (GREEN_RUN_CONCLUSIONS.has(latest.conclusion)) {
      delete laneState.nightlyRedRun
      return []
    }
    if (!FAILED_JOB_CONCLUSIONS.has(latest.conclusion)) return []
    if (runKey && laneState.nightlyRedRun === runKey) return []
    let failedJobs = []
    if (latest.id != null) {
      try {
        failedJobs = extractFailedJobNames(await readRunAttemptJobs({ client, repo, runId: latest.id, attempt }))
      } catch {
        failedJobs = []
      }
    }
    return [await buildNightlyRedEvent({ repo, client, laneState, workflow, runs, latest, attempt, runKey, failedJobs, causeBudget })]
  }
  if (latest.id == null || (runKey && laneState.nightlyRedRun === runKey)) return []
  let failedJobs = []
  try {
    failedJobs = extractFailedJobNames(await readRunAttemptJobs({ client, repo, runId: latest.id, attempt }))
  } catch {
    return []
  }
  if (!failedJobs.length) return []
  return [await buildNightlyRedEvent({ repo, client, laneState, workflow, runs, latest, attempt, runKey, failedJobs, causeBudget })]
}

async function buildNightlyRedEvent({ repo, client, laneState, workflow, runs, latest, attempt, runKey, failedJobs, causeBudget }) {
  if (runKey) laneState.nightlyRedRun = runKey
  const head = latest.head_sha
  const lastGreenSha = runs.slice(1).find((r) => r.status === 'completed' && GREEN_RUN_CONCLUSIONS.has(r.conclusion))?.head_sha ?? null
  const mergedPrs = []
  if (head && head !== lastGreenSha) {
    const toLimit = (ms) => (causeBudget ? AbortSignal.any([AbortSignal.timeout(ms), causeBudget]) : AbortSignal.timeout(ms))
    const walker = withSignal(client, toLimit(CAUSE_WALK_TIMEOUT_MS))
    const walked = [head]
    const seen = new Set([head])
    let cur = await walker.request('GET', `/repos/${repo}/commits/${head}`).catch(() => null)
    while (cur && Array.isArray(cur.parents) && seen.size <= MAX_CAUSE_STEPS) {
      const parent = cur.parents[0]?.sha
      if (!parent || seen.has(parent) || parent === lastGreenSha) break
      seen.add(parent)
      walked.push(parent)
      cur = await walker.request('GET', `/repos/${repo}/commits/${parent}`).catch(() => null)
    }
    const seenPrs = new Set()
    for (const ref of [...walked].reverse()) {
      try {
        const pulls = await withSignal(client, toLimit(CAUSE_PULLS_TIMEOUT_MS)).request('GET', `/repos/${repo}/commits/${ref}/pulls?per_page=100`)
        if (Array.isArray(pulls)) {
          const prNum = selectCausePull(pulls, { sha: ref, branch: MAIN_BRANCH })?.number ?? null
          if (prNum != null && !seenPrs.has(prNum)) {
            seenPrs.add(prNum)
            mergedPrs.push(prNum)
          }
        }
      } catch {
        // 查不到关联 PR 不阻断 nightly 通知
      }
    }
  }
  const detail = failedJobs.length ? toList(failedJobs.map((j) => `${j}=failure`)) : `CI=${latest.conclusion ?? latest.status}`
  return {
    type: NIGHTLY_RED_TYPE,
    repo,
    branch: MAIN_BRANCH,
    head,
    reason: `nightly ${String(head ?? '').slice(0, 8)} ${detail}`,
    ...(latest.id != null ? { runId: latest.id, runAttempt: attempt } : {}),
    runUrl: latest.html_url || (latest.id != null ? `https://github.com/${repo}/actions/runs/${latest.id}` : `https://github.com/${repo}/actions/workflows/${encodeURIComponent(workflow)}`),
    workflowName: latest.name || workflow,
    ...(failedJobs.length ? { failedJobs } : {}),
    ...(lastGreenSha ? { lastGreenSha } : {}),
    ...(mergedPrs.length ? { mergedPrs } : {}),
  }
}

// 给红灯事件补上弄红它的 PR。查不到（读 GitHub 失败、超时、应答异常）不挡红灯：cause 记 null（飞书转给兜底收件人），另记一条 ci_watch_failed（只进日志）。
// budget：整轮的总限时信号（见 CAUSE_ROUND_TIMEOUT_MS），由车道每轮建一个、main 和各集成分支共用；timeouts：{ walkTimeoutMs, pullsTimeoutMs }，测试用
export async function withRedCause({ client, repo, events, toCheckVerdict, workflow, budget, timeouts = {}, includeContext = false }) {
  const out = []
  for (const ev of events) {
    if (!RED_EVENT_TYPES.has(ev.type)) {
      out.push(ev)
      continue
    }
    try {
      const detail = await findRedCauseDetail({ client, repo, branch: ev.branch, sha: ev.head, toCheckVerdict, workflow, budget, ...timeouts, includeContext })
      out.push({
        ...ev,
        cause: detail.cause,
        ...(includeContext && detail.lastGreenSha ? { lastGreenSha: detail.lastGreenSha } : {}),
        ...(includeContext && detail.mergedPrs.length ? { mergedPrs: detail.mergedPrs } : {}),
      })
    } catch (err) {
      out.push({ ...ev, cause: null }, { type: 'ci_watch_failed', repo, branch: ev.branch, reason: `${ev.branch} 查弄红它的 PR 失败（${err.message}）` })
    }
  }
  return out
}

// 每轮看一遍在用的集成分支。状态记在 laneState.ciWatch[分支]：redSha 报过红的提交，greenSha 判过绿的提交（不再重查）。
// openPrs：自动接单本轮已经拉到的开放 PR 列表，有就复用，一轮只发一次列表请求；没有（没开自动接单、列表请求失败）才自己拉。
// 读开放 PR 或某个分支失败不打断本轮，只产生 ci_watch_failed（只进日志，不叫醒伙伴）。
export async function watchIntegrationBranches({ repo, client, laneState, toCheckVerdict, openPrs, causeBudget, workflow = 'ci.yml' }) {
  let prs = openPrs
  if (!prs) {
    try {
      prs = await client.request('GET', `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=100`)
    } catch (err) {
      return [{ type: 'ci_watch_failed', repo, reason: `列开放 PR 失败（${err.message}）` }]
    }
  }
  const prev = laneState.ciWatch ?? {}
  const next = {}
  const events = []
  for (const [branch, numbers] of toWatchedBranches(prs, repo)) {
    const state = { ...prev[branch] }
    next[branch] = state
    let sha
    let ci
    try {
      sha = (await client.request('GET', `/repos/${repo}/branches/${encodeURIComponent(branch)}`)).commit.sha
      if (state.greenSha === sha) continue
      ci = await toBranchCiState({ client, repo, branch, sha, toCheckVerdict, workflow })
    } catch (err) {
      events.push({ type: 'ci_watch_failed', repo, branch, reason: `${branch} 读取失败（${err.message}）` })
      continue
    }
    if (ci.state === 'red') {
      delete state.greenSha
      if (state.redSha !== sha) {
        state.redSha = sha
        const red = { type: 'integration_ci_red', repo, branch, head: sha, reason: `${branch} ${sha.slice(0, 8)} ${ci.detail}（在用的 PR：${numbers.map((n) => `#${n}`).join('、')}）`, owners: toBranchOwners(prs, repo, branch) }
        events.push(...await withRedCause({ client, repo, events: [red], toCheckVerdict, workflow, budget: causeBudget }))
      }
    } else if (ci.state === 'green') {
      if (state.redSha) events.push({ type: 'integration_ci_recovered', repo, branch, head: sha, reason: `${branch} ${sha.slice(0, 8)}` })
      delete state.redSha
      state.greenSha = sha
    } else {
      delete state.greenSha
    }
  }
  if (Object.keys(next).length) laneState.ciWatch = next
  else delete laneState.ciWatch
  return events
}
