// Mivo 车道测试用的假 GitHub：规则集、合并队列、main 与集成分支的 CI、PR 的 GraphQL 状态、入队 mutation。
import { createClient } from '../../src/github.mjs'
import { createStore } from '../../src/queue.mjs'
import { toPolicy } from '../../src/policy.mjs'
import { loadGates } from '../../src/gates/index.mjs'
import { loadLanes } from '../../src/lanes/index.mjs'
import { makeTempDir } from './fake-github.mjs'

export const MIVO = 'xindong/mivo-canvas-plugin'
export const MIVO_HEAD = 'd'.repeat(40)
export const MIVO_MAIN = 'a'.repeat(40)
export const MIVO_INT = 'integration/x'
export const MIVO_INT_SHA = '9'.repeat(40)
export const MIVO_CHECKS = [
  'lint + tsc + unit + logging', 'structure guard (anti-regression)', 'secret scan (gitleaks)', 'cindyplugin build',
  'pr-format-gate (title/body template)', 'verify', 'pr-ci-freshness', 'review-pr',
]

export function makeMivoWorld(overrides = {}) {
  const prs = {}
  for (const n of [1, 2]) {
    prs[n] = {
      rest: { number: n, state: 'open', merged: false, draft: false, user: { login: 'PraiseZhu' }, base: { ref: 'main' }, head: { sha: MIVO_HEAD }, labels: [] },
      gql: { id: `PR_${n}`, mergeStateStatus: 'CLEAN', mergeQueueEntry: null },
    }
  }
  return {
    rules: [{ type: 'required_status_checks', parameters: { required_status_checks: MIVO_CHECKS.map((context) => ({ context, integration_id: 15368 })) } }],
    mergeQueue: { id: 'MQ_1' },
    mainSha: MIVO_MAIN,
    // main 上各提交的 ci.yml push run；没有键就是还没有 run
    mainRuns: { [MIVO_MAIN]: { status: 'completed', conclusion: 'success' } },
    behindBy: 0,
    // 直接合并的应答：200 合入；数字表示 GitHub 拒绝的状态码
    mergeResponse: 200,
    // 合并提交的父提交；null 表示就是合并请求发出时的 main
    mergeParent: null,
    checks: MIVO_CHECKS.map((name, i) => ({ id: i + 1, name, status: 'completed', conclusion: 'success', app: { id: 15368 } })),
    // 分支头提交上的 check run（按 sha）；没有键的提交（PR head）用 checks
    branchChecks: { [MIVO_MAIN]: greenBranchChecks(), [MIVO_INT_SHA]: greenBranchChecks() },
    // 各提交上写过的 commit status（按 sha，逐条，id 大的更新）；checkRunsFail：读 check run 失败的状态码（按 sha）；
    // checkRunPageLimit：GitHub 只肯给到第几页（模拟读不全）
    statuses: {},
    checkRunsFail: {},
    checkRunPageLimit: Infinity,
    // 各提交上的 workflow run（按 sha，每个带 check_suite_id、event、name）；workflowRunsFail / workflowRunPageLimit 同上
    workflowRuns: { [MIVO_MAIN]: [pushWorkflowRun()], [MIVO_INT_SHA]: [pushWorkflowRun()] },
    workflowRunsFail: {},
    workflowRunPageLimit: Infinity,
    threads: [],
    prs,
    // 集成分支规则集（作用于 integration/* 的全部分支）与各集成分支的头、ci.yml push run
    integrationRules: [{ type: 'required_status_checks', parameters: { required_status_checks: toIntegrationChecks(MIVO_CHECKS).map((context) => ({ context, integration_id: 15368 })) } }],
    integration: { [MIVO_INT]: { sha: MIVO_INT_SHA, runs: { [MIVO_INT_SHA]: { status: 'completed', conclusion: 'success' } } } },
    // 找弄红它的 PR（#53）：commits 按 sha 覆盖「读提交」的应答（parents、author），没有键照旧（父提交是 mergeParent 或 main 头）；
    // commitPulls 按 sha 给「提交关联的 PR」，没有键就是没有 PR（写了键就原样返回，可以写 null 模拟异常应答）；commitPullsFail：读它失败的状态码
    commits: {},
    commitPulls: {},
    commitPullsFail: null,
    ...overrides,
  }
}

export const labeledEvent = (label, login, id, event = 'labeled') => ({ id, event, label: { name: label }, actor: { login }, created_at: new Date(Date.UTC(2026, 10, 7, 0, 0, id % 60)).toISOString() })

// GitHub Actions 写的 check run 带这个 App；分支头提交 push 触发的 CI 在这个 check suite 里
export const ACTIONS_APP = { id: 15368, slug: 'github-actions' }
export const PUSH_SUITE = 7001
export const pushWorkflowRun = () => ({ id: 8001, check_suite_id: PUSH_SUITE, event: 'push', name: 'CI' })

// 分支头（main、集成分支）提交上的全部 check run：都是 push 触发的 CI，默认全绿，其中有一个检查重跑过（旧的一次失败、最新一次成功）
export const greenBranchChecks = () => [
  { id: 901, name: 'Analyze (python)', status: 'completed', conclusion: 'failure' },
  { id: 902, name: 'lint + tsc + unit + logging', status: 'completed', conclusion: 'success' },
  { id: 903, name: 'Analyze (python)', status: 'completed', conclusion: 'success' },
  { id: 904, name: 'rerun-failed-gates', status: 'completed', conclusion: 'skipped' },
  { id: 905, name: 'Slack 回复同步', status: 'completed', conclusion: 'neutral' },
].map((run) => ({ ...run, app: ACTIONS_APP, check_suite: { id: PUSH_SUITE } }))

export const failedBranchChecks = () => greenBranchChecks().filter((run) => run.id !== 903)

export const toIntegrationChecks = (checks) => checks.map((c) => (c === 'review-pr' ? 'review-pr (integration)' : c))

// PR #1 目标是集成分支、没开队列、审查检查换成 review-pr (integration)
export function makeIntegrationWorld(overrides = {}) {
  const world = makeMivoWorld({ mergeQueue: null, ...overrides })
  world.prs[1].rest.base = { ref: MIVO_INT }
  if (!overrides.checks) world.checks = world.checks.map((c) => (c.name === 'review-pr' ? { ...c, name: 'review-pr (integration)' } : c))
  return world
}

function toCombinedState(statuses) {
  const states = new Set(statuses.map((st) => st.state))
  if (states.has('failure') || states.has('error')) return 'failure'
  if (statuses.length === 0 || states.has('pending')) return 'pending'
  return 'success'
}

export function createFakeMivo(world, { repo = MIVO, workflow = 'ci.yml' } = {}) {
  const calls = []
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  async function fetchImpl(url, init = {}) {
    const method = init.method ?? 'GET'
    const { pathname, searchParams } = new URL(url)
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ method, path: pathname, query: Object.fromEntries(searchParams), body })
    if (pathname === '/graphql') {
      const q = body.query
      if (q.includes('enqueuePullRequest')) {
        const pr = Object.values(world.prs).find((p) => p.gql.id === body.variables.id)
        pr.gql.mergeQueueEntry = { state: 'QUEUED' }
        return json(200, { data: { enqueuePullRequest: { mergeQueueEntry: { id: 'E1', state: 'QUEUED' } } } })
      }
      if (q.includes('reviewThreads')) return json(200, { data: { repository: { pullRequest: { reviewThreads: { totalCount: world.threads.length, nodes: world.threads } } } } })
      if (q.includes('mergeStateStatus')) return json(200, { data: { repository: { pullRequest: world.prs[body.variables.number].gql, mergeQueue: world.mergeQueue } } })
      return json(400, { message: 'fake: 未知查询' })
    }
    if (pathname === '/search/issues' && method === 'GET') {
      if (world.noticeSearchStatus) return json(world.noticeSearchStatus, { message: 'fake: notice search 读失败' })
      const all = world.notices ?? []
      const page = Number(searchParams.get('page') ?? 1)
      return json(200, { total_count: all.length, incomplete_results: world.noticeSearchIncomplete ?? false, items: all.slice((page - 1) * 100, page * 100) })
    }
    const prefix = `/repos/${repo}`
    const rest = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : null
    if (rest === null) return json(404, { message: 'Not Found' })
    const permission = rest.match(/^\/collaborators\/([^/]+)\/permission$/)
    if (permission && method === 'GET' && world.permissions) {
      const value = world.permissions[decodeURIComponent(permission[1])] ?? { permission: 'none', role_name: '' }
      return typeof value === 'number' ? json(value, { message: 'fake: permission unavailable' }) : json(200, value)
    }
    if (rest === '/activity' && method === 'GET' && world.activity) return json(200, typeof world.activity === 'function' ? world.activity() : world.activity)
    if (rest === '/rules/branches/main') return json(200, world.rules)
    if (rest === '/branches/main') return json(200, { commit: { sha: world.mainSha } })
    if (rest === `/actions/workflows/${workflow}/runs`) {
      const branch = searchParams.get('branch')
      const runs = branch && branch !== 'main' ? world.integration[branch]?.runs ?? {} : world.mainRuns
      const run = runs[searchParams.get('head_sha')]
      return json(200, { workflow_runs: run ? [run] : [] })
    }
    let m
    if ((m = rest.match(/^\/actions\/workflows\/([^/]+)\/runs$/)) && method === 'GET') {
      const wf = decodeURIComponent(m[1])
      const runs = world.nightlyRuns?.[wf]
      if (runs) return json(200, { workflow_runs: runs })
      return json(200, { workflow_runs: [] })
    }
    if ((m = rest.match(/^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/)) && method === 'GET') {
      const key = `${m[1]}:${m[2]}`
      if (world.runAttemptJobsFail?.[key]) return json(world.runAttemptJobsFail[key], { message: 'fake: jobs 读失败' })
      const all = world.runAttemptJobs?.[key] ?? []
      const perPage = Math.min(Number(searchParams.get('per_page') ?? 30), 100)
      const page = Number(searchParams.get('page') ?? 1)
      return json(200, { total_count: all.length, jobs: all.slice((page - 1) * perPage, page * perPage) })
    }
    if ((m = rest.match(/^\/actions\/runs\/(\d+)\/attempts\/(\d+)$/)) && method === 'GET') {
      const key = `${m[1]}:${m[2]}`
      const run = world.runAttempts?.[key]
      return run ? json(200, run) : json(404, { message: 'Run attempt not found' })
    }
    // 按提交列 workflow run：和 GitHub 一样分页（per_page 最多 100），带 total_count
    if (rest === '/actions/runs') {
      const sha = searchParams.get('head_sha')
      if (world.workflowRunsFail[sha]) return json(world.workflowRunsFail[sha], { message: 'fake: workflow run 读失败' })
      const all = world.workflowRuns[sha] ?? []
      const perPage = Math.min(Number(searchParams.get('per_page') ?? 30), 100)
      const page = Number(searchParams.get('page') ?? 1)
      return json(200, { total_count: all.length, workflow_runs: page > world.workflowRunPageLimit ? [] : all.slice((page - 1) * perPage, page * perPage) })
    }
    if ((m = rest.match(/^\/rules\/branches\/(integration%2F.+)$/))) return json(200, world.integrationRules)
    if ((m = rest.match(/^\/branches\/(integration%2F.+)$/))) {
      const branch = world.integration[decodeURIComponent(m[1])]
      return branch ? json(200, { commit: { sha: branch.sha } }) : json(404, { message: 'Branch not found' })
    }
    if (/^\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/.test(rest)) return json(200, { behind_by: world.behindBy })
    if ((m = rest.match(/^\/commits\/([0-9a-f]{40})\/pulls$/))) {
      if (world.commitPullsFail) return json(world.commitPullsFail, { message: 'fake: 提交关联的 PR 读失败' })
      return json(200, Object.hasOwn(world.commitPulls, m[1]) ? world.commitPulls[m[1]] : [])
    }
    if (/^\/commits\/[0-9a-f]{40}$/.test(rest)) {
      if (world.commitReadFails) return json(502, { message: 'fake: Bad Gateway' })
      const known = world.commits[rest.slice('/commits/'.length)]
      if (known) return json(200, known)
      // merge 方式：第一父提交是合并时的目标分支头，第二父提交是 PR head
      if (world.lastMerge?.method === 'merge') return json(200, { parents: [world.mergeParent ?? world.lastMerge.baseSha, world.lastMerge.head].map((sha) => ({ sha })) })
      return json(200, { parents: [{ sha: world.mergeParent ?? world.mainSha }] })
    }
    // PR 列表：和 GitHub 一样按 state、base 过滤；per_page 最多 100，不翻页。listStatus：模拟列表请求失败的状态码
    if (rest === '/pulls' && method === 'GET') {
      if (world.listStatus) return json(world.listStatus, { message: 'fake: Service Unavailable' })
      const state = searchParams.get('state') ?? 'open'
      const base = searchParams.get('base')
      // listOrder：指定列表返回顺序（PR 号数组），模拟 GitHub 按更新时间排序后顺序变化
      const list = (world.listOrder ? world.listOrder.map((n) => world.prs[n]) : Object.values(world.prs)).map((p) => p.rest)
        .filter((p) => (state === 'all' || p.state === state) && (!base || p.base.ref === base))
      return json(200, list.slice(0, Math.min(Number(searchParams.get('per_page') ?? 30), 100)))
    }
    // issue events：按时间正序分页。没写 events 时，PR 上现有的每个标签各有一条由 praisebuild[bot] 挂上的 labeled 事件；
    // eventsStatus：模拟读 events 失败的状态码
    if ((m = rest.match(/^\/issues\/(\d+)\/events$/)) && method === 'GET') {
      if (world.eventsStatus) return json(world.eventsStatus, { message: 'fake: events 读失败' })
      const pr = world.prs[m[1]]
      const all = pr.events ?? (pr.rest.labels ?? []).map((l, i) => labeledEvent(l.name, 'praisebuild[bot]', 1000 + i))
      const perPage = Math.min(Number(searchParams.get('per_page') ?? 30), 100)
      const page = Number(searchParams.get('page') ?? 1)
      return json(200, all.slice((page - 1) * perPage, page * perPage))
    }
    if ((m = rest.match(/^\/issues\/(\d+)\/comments$/)) && method === 'GET') {
      if (world.commentsStatus) return json(world.commentsStatus, { message: 'fake: comments 读失败' })
      const all = world.prs[m[1]].comments ?? []
      const page = Number(searchParams.get('page') ?? 1)
      return json(200, all.slice((page - 1) * 100, page * 100))
    }
    if ((m = rest.match(/^\/pulls\/(\d+)$/)) && method === 'GET') {
      // restOnReread：模拟第一次读之后、写之前 PR 被改（第二次起读到改过的 PR）
      const pr = world.prs[m[1]]
      pr.reads = (pr.reads ?? 0) + 1
      return json(200, pr.reads > 1 && pr.restOnReread ? { ...pr.rest, ...pr.restOnReread } : pr.rest)
    }
    if ((m = rest.match(/^\/pulls\/(\d+)\/reviews$/)) && method === 'GET' && world.reviews) {
      const page = Number(searchParams.get('page') ?? 1)
      return json(200, (world.reviews[m[1]] ?? []).slice((page - 1) * 100, page * 100))
    }
    if ((m = rest.match(/^\/pulls\/(\d+)\/merge$/)) && method === 'PUT') {
      if (world.mergeResponse !== 200) return json(world.mergeResponse, world.mergeError ?? { message: 'fake: Head branch was modified' })
      if (world.mergeResult) return json(200, world.mergeResult)
      const pr = world.prs[m[1]].rest
      world.lastMerge = { method: body.merge_method, head: body.sha, baseSha: pr.base.ref === 'main' ? world.mainSha : world.integration[pr.base.ref].sha }
      Object.assign(pr, { merged: true, state: 'closed' })
      return json(200, { sha: 'f'.repeat(40), merged: true })
    }
    if ((m = rest.match(/^\/pulls\/(\d+)\/update-branch$/)) && method === 'PUT') return json(202, { message: 'Updating pull request branch.' })
    // 和 GitHub 一样分页（per_page 最多 100），带 total_count
    if ((m = rest.match(/^\/commits\/([^/]+)\/check-runs$/))) {
      if (world.checkRunsFail[m[1]]) return json(world.checkRunsFail[m[1]], { message: 'fake: check run 读失败' })
      const all = world.branchChecks[m[1]] ?? world.checks
      const perPage = Math.min(Number(searchParams.get('per_page') ?? 30), 100)
      const page = Number(searchParams.get('page') ?? 1)
      return json(200, { total_count: all.length, check_runs: page > world.checkRunPageLimit ? [] : all.slice((page - 1) * perPage, page * perPage) })
    }
    // 合并状态和 GitHub 一样：没有条目是 pending；每个 context 取最新一条，有 failure / error 是 failure，有 pending 是 pending，否则 success
    if ((m = rest.match(/^\/commits\/([^/]+)\/status$/))) {
      const latest = new Map()
      for (const st of world.statuses[m[1]] ?? []) if (!(latest.get(st.context)?.id > st.id)) latest.set(st.context, st)
      const statuses = [...latest.values()]
      return json(200, { state: toCombinedState(statuses), total_count: statuses.length, statuses })
    }
    if ((m = rest.match(/^\/commits\/([^/]+)\/statuses$/))) {
      const all = world.statuses[m[1]] ?? []
      const page = Number(searchParams.get('page') ?? 1)
      return json(200, all.slice((page - 1) * 100, page * 100))
    }
    return json(404, { message: `fake: 未实现 ${method} ${rest}` })
  }
  return {
    fetchImpl,
    calls,
    writes: () => calls.filter((c) => (c.path === '/graphql' ? /\bmutation\b/.test(c.body.query) : c.method !== 'GET')),
  }
}

// autoIntake：policy 条目上的 auto_intake（不传就没有）
export async function makeMivoEnv({ world = makeMivoWorld(), shadow = false, autoIntake, buildNotify = null } = {}) {
  const fake = createFakeMivo(world)
  const client = createClient({ getToken: async () => 'test-installation-token', fetchImpl: fake.fetchImpl, shadow })
  const policy = toPolicy({ repos: { [MIVO]: { lane: 'mivo', required_checks: MIVO_CHECKS, checks_integration_id: 15368, ...(autoIntake ? { auto_intake: autoIntake } : {}) } } })
  return { world, fake, client, clientFor: () => client, store: createStore(makeTempDir()), policy, gates: await loadGates(), lanes: await loadLanes(), shadow, buildNotify }
}

export function seedMivoItem(store, number = 1, overrides = {}) {
  const q = store.loadQueue()
  q.items.push({
    id: `${MIVO}#${number}`, repo: MIVO, number, status: 'queued', reason: 'queued', after: [],
    authorizedAt: new Date().toISOString(), authorizationText: '合并', sessionId: 's1',
    headShaAtAuth: MIVO_HEAD, seenHeads: [MIVO_HEAD], enqueuedAt: new Date().toISOString(), ...overrides,
  })
  store.saveQueue(q)
}
