// 读取并校验 config/policy.json 与 config/app.json。配置不合法就抛错，不带默认值硬跑。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const AUTHOR = 'PraiseZhu'
// Mivo 车道另认 praise-qa App 开的 PR（用户 2026-11-08 定；审查机 PraiseZhu/Review-PR#223 已定它和本人同权）。
// 写法是 REST 的 user.login；个人仓车道仍只认 PraiseZhu
export const MIVO_BOT_AUTHOR = 'praise-qa[bot]'
// Mivo 车道另认同事的 PR（用户 2026-11-10 定，PraiseZhu/praise-merge#44、#46）：合并标准和 bot PR 一样，不要求正文「合并顺序」
export const MIVO_COLLEAGUE_AUTHORS = ['huangkexin-commits', 'shaoshenze-rgb', 'zhanxinyi-lab']
const LANE_AUTHORS = { personal: [AUTHOR], mivo: [AUTHOR, MIVO_BOT_AUTHOR, ...MIVO_COLLEAGUE_AUTHORS] }
export const selectLaneAuthors = (lane) => LANE_AUTHORS[lane] ?? []
// 作者不在这条车道的名单里时返回带期望值和实际值的原因，在名单里返回 null
export function toAuthorMismatch(lane, login) {
  const authors = selectLaneAuthors(lane)
  return authors.includes(login) ? null : `期望 ${authors.join(' 或 ')}，实际 ${login}`
}
export const AUTH_TTL_MS = 7 * 24 * 60 * 60 * 1000
// 用户 2026-11-06 定：这些仓不处理（cindy 无权限；另两个没点名）。policy 里写了也拒绝。
export const EXCLUDED_REPOS = new Set(['makecindy/cindy', 'xindong/mivo-canvas', 'xindong/xdmaker'])

// Mivo 只合进 main 和集成分支（用户 2026-11-07 定）。集成分支的规则集 26050842 只作用于 integration/* 一层，
// 所以这里也只认一层；再深一层的分支不受那份规则集保护，接单时就拒收。
export const MIVO_INTEGRATION_BRANCH = /^integration\/[^/]+$/
export const MIVO_ACCEPTED_BASES = 'main 或 integration/*'
// 集成分支上审查机写的检查叫 review-pr (integration)，其余必需检查和 main 同名（规则集 26050842，2026-11-07 查）
export const MIVO_INTEGRATION_REVIEW_CHECK = 'review-pr (integration)'
// 集成分支用 merge：最近 5 个合进 integration/* 的 PR 3 个用 merge、2 个用 squash（#1957 #1935 #1861 #1852 #1840），
// squash 会丢掉同步 main 时的祖先关系（#1840），merge 不会；规则集允许 squash 和 merge
export const MIVO_INTEGRATION_MERGE_METHOD = 'merge'

export const isMivoBase = (ref, mivoIntegration = true) => ref === 'main' || (mivoIntegration && MIVO_INTEGRATION_BRANCH.test(ref ?? ''))

export function toMivoBaseMismatch(repoPolicy, ref, repo) {
  if (isMivoBase(ref, repoPolicy.mivoIntegration)) return null
  return repoPolicy.mivoIntegration === false
    ? `${repo}: base 期望 main，实际 ${ref}`
    : `base 期望 ${MIVO_ACCEPTED_BASES}，实际 ${ref}`
}

// auto_intake.base 里的通配：全部集成分支（#42：合进集成分支的本人 PR 和 bot PR 也自动接单）
export const MIVO_INTEGRATION_WILDCARD = 'integration/*'
// PR 的目标分支是否在 auto_intake.base 列出的分支里（逐项比；integration/* 匹配任一层集成分支）
export const toIntakeBaseMatch = (bases, ref) => bases.some((b) => b === ref || (b === MIVO_INTEGRATION_WILDCARD && MIVO_INTEGRATION_BRANCH.test(ref ?? '')))

const LANES = new Set(['personal', 'mivo'])
const MERGE_METHODS = new Set(['squash', 'merge', 'rebase'])
// required_checks 写 "all"：head 上除 praise-merge/* 证据以外的全部检查都要通过（只用于个人仓车道）
export const ALL_CHECKS = 'all'
// 默认条目只认 PraiseZhu/*（用户 2026-11-07 定：伙伴要能合 PraiseZhu 名下全部仓，含 fork），只走个人仓车道
const DEFAULT_ENTRY_OWNERS = new Set(['praisezhu'])

export function toPolicy(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.repos !== 'object') throw new Error('policy.json 缺少 repos 对象')
  const repos = {}
  const defaults = {}
  for (const [name, entry] of Object.entries(raw.repos)) {
    const key = name.toLowerCase()
    const wildcard = /^[\w.-]+\/\*$/.test(name)
    if (!wildcard && !/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error(`policy 仓名格式不对: ${name}`)
    if (EXCLUDED_REPOS.has(key)) throw new Error(`policy 里不能出现排除仓: ${name}`)
    if (!LANES.has(entry.lane)) throw new Error(`${name}.lane 应为 personal 或 mivo，实际 ${entry.lane}`)
    const owner = key.split('/')[0]
    if (wildcard && !DEFAULT_ENTRY_OWNERS.has(owner)) throw new Error(`policy 通配条目只支持 PraiseZhu/*，实际 ${name}`)
    if (wildcard && entry.lane !== 'personal') throw new Error(`${name} 是通配条目，lane 只能是 personal，实际 ${entry.lane}`)
    const allChecks = entry.required_checks === ALL_CHECKS
    if (allChecks && entry.lane !== 'personal') throw new Error(`${name}.required_checks 写 "${ALL_CHECKS}" 只能用于 personal 车道`)
    if (!allChecks && (!Array.isArray(entry.required_checks) || entry.required_checks.length === 0)) throw new Error(`${name}.required_checks 至少一项，或写 "${ALL_CHECKS}"`)
    // 默认条目也要 e2e（用户 2026-11-07 定，和逐仓条目里的个人仓一致）
    const e2e = entry.e2e ?? (wildcard ? 'required' : 'n_a')
    if (!['required', 'n_a'].includes(e2e)) throw new Error(`${name}.e2e 应为 required 或 n_a，实际 ${e2e}`)
    if (wildcard && e2e !== 'required') throw new Error(`${name} 是通配条目，e2e 必须是 required，实际 ${e2e}`)
    const mergeMethod = entry.merge_method ?? 'squash'
    if (!MERGE_METHODS.has(mergeMethod)) throw new Error(`${name}.merge_method 不支持: ${mergeMethod}`)
    const integrationId = entry.checks_integration_id ?? null
    if (integrationId !== null && !Number.isInteger(integrationId)) throw new Error(`${name}.checks_integration_id 应为整数`)
    const mivoIntegration = entry.mivo_integration === undefined ? true : entry.mivo_integration
    if (typeof mivoIntegration !== 'boolean' || (entry.lane !== 'mivo' && entry.mivo_integration !== undefined)) throw new Error(`${name}.mivo_integration 仅用于 mivo 车道，应为布尔值`)
    const mivoIntegrationId = entry.mivo_integration_id === undefined ? integrationId : entry.mivo_integration_id
    if ((mivoIntegrationId !== null && !Number.isInteger(mivoIntegrationId)) || (entry.lane !== 'mivo' && entry.mivo_integration_id !== undefined)) throw new Error(`${name}.mivo_integration_id 仅用于 mivo 车道，应为整数或 null`)
    const mivoCiWorkflow = entry.mivo_ci_workflow === undefined ? 'ci.yml' : entry.mivo_ci_workflow
    if (typeof mivoCiWorkflow !== 'string' || !/^[\w.-]+\.ya?ml$/.test(mivoCiWorkflow) || (entry.lane !== 'mivo' && entry.mivo_ci_workflow !== undefined)) throw new Error(`${name}.mivo_ci_workflow 仅用于 mivo 车道，应为 workflow 文件名`)
    const mivoIntegrationCiRequired = entry.mivo_integration_ci_required === undefined ? true : entry.mivo_integration_ci_required
    if (typeof mivoIntegrationCiRequired !== 'boolean' || (entry.lane !== 'mivo' && entry.mivo_integration_ci_required !== undefined)) throw new Error(`${name}.mivo_integration_ci_required 仅用于 mivo 车道，应为布尔值`)
    const mivoIntegrationMergeMethod = entry.mivo_integration_merge_method ?? 'merge'
    if (!MERGE_METHODS.has(mivoIntegrationMergeMethod) || (entry.lane !== 'mivo' && entry.mivo_integration_merge_method !== undefined)) throw new Error(`${name}.mivo_integration_merge_method 仅用于 mivo 车道，应为 squash、merge 或 rebase`)
    const mivoIntegrationStatusCreators = entry.mivo_integration_status_creators === undefined ? new Map() : toIntegrationStatusCreators(name, entry)
    const autoIntake = entry.auto_intake === undefined ? null : toAutoIntake(name, entry, mivoIntegration)
    const parsed = { name, lane: entry.lane, requiredChecks: allChecks ? ALL_CHECKS : entry.required_checks.map(String), e2e, mergeMethod, integrationId, autoIntake }
    const mivoRequireNonAdminApproval = entry.mivo_require_non_admin_approval === undefined ? false : entry.mivo_require_non_admin_approval
    if (typeof mivoRequireNonAdminApproval !== 'boolean' || (entry.lane !== 'mivo' && entry.mivo_require_non_admin_approval !== undefined)) throw new Error(name + '.mivo_require_non_admin_approval 仅用于 mivo 车道，应为布尔值')
    if (entry.lane === 'mivo') Object.assign(parsed, { mivoIntegration, mivoIntegrationId, mivoCiWorkflow, mivoIntegrationCiRequired, mivoIntegrationMergeMethod, mivoIntegrationStatusCreators, mivoRequireNonAdminApproval })
    if (entry.checks_status_creators !== undefined) parsed.statusCreators = toStatusCreators(name, entry)
    if (wildcard) defaults[owner] = parsed
    else repos[key] = parsed
  }
  return { repos, defaults }
}

function toStatusCreators(name, entry) {
  const raw = entry.checks_status_creators
  if (entry.lane !== 'mivo' || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${name}.checks_status_creators 仅用于 mivo 车道，应为对象`)
  for (const [context, login] of Object.entries(raw)) {
    if ((!entry.required_checks.includes(context) && context !== MIVO_INTEGRATION_REVIEW_CHECK) || typeof login !== 'string' || !login.trim()) throw new Error(`${name}.checks_status_creators.${context} 应为必需检查对应的非空 GitHub 账号`)
  }
  return new Map(Object.entries(raw))
}

function toIntegrationStatusCreators(name, entry) {
  const raw = entry.mivo_integration_status_creators
  if (entry.lane !== 'mivo' || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${name}.mivo_integration_status_creators 仅用于 mivo 车道，应为对象`)
  for (const [context, login] of Object.entries(raw)) {
    if (context !== MIVO_INTEGRATION_REVIEW_CHECK || typeof login !== 'string' || !login.trim()) throw new Error(`${name}.mivo_integration_status_creators.${context} 应为 review-pr (integration) 的非空 GitHub 账号`)
  }
  return new Map(Object.entries(raw))
}

// auto_intake：每轮自动接单的条件（见 src/auto-intake.mjs）。只能写在 mivo 车道的逐仓条目上（通配条目只能是 personal，也就写不了）
function toAutoIntake(name, entry, mivoIntegration) {
  const raw = entry.auto_intake
  if (entry.lane !== 'mivo') throw new Error(`${name}.auto_intake 只能写在 lane 为 mivo 的条目上，实际 lane ${entry.lane}`)
  if (!raw || typeof raw !== 'object') throw new Error(`${name}.auto_intake 应为对象`)
  const allowed = selectLaneAuthors('mivo')
  if (!Array.isArray(raw.authors) || raw.authors.length === 0) throw new Error(`${name}.auto_intake.authors 至少一项`)
  const stranger = raw.authors.find((login) => !allowed.includes(login))
  if (stranger !== undefined) throw new Error(`${name}.auto_intake.authors 只能是 ${allowed.join(' 或 ')}，实际 ${stranger}`)
  if (typeof raw.label !== 'string' || !raw.label.trim()) throw new Error(`${name}.auto_intake.label 缺失`)
  // base 写一个分支或数组；每项是 main、具体的 integration/<名>，或 integration/*（全部集成分支）
  const bases = Array.isArray(raw.base) ? raw.base : [raw.base]
  // git 分支名不能带 * ? [，除了 integration/* 这一个通配写法，带这些字符的都按写错拒收
  // 用下标找：漏写 base（[undefined]）时 find 会返回 undefined，被当成「没有写错的项」放过去
  const expected = mivoIntegration ? MIVO_ACCEPTED_BASES : 'main'
  const bad = bases.findIndex((b) => !(mivoIntegration && b === MIVO_INTEGRATION_WILDCARD) && (typeof b !== 'string' || !isMivoBase(b, mivoIntegration) || /[*?[]/.test(b)))
  if (bases.length === 0 || bad !== -1) throw new Error(`${name}.auto_intake.base 应为 ${expected}，实际 ${bases.length === 0 ? '[]' : String(bases[bad])}`)
  // 标签必须是这些账号挂的（审查机 praisebuild[bot]，写入关闭时退回 PraiseZhu）：只有 Triage 权限的人挂标签不能触发 App 合并
  const actors = raw.label_actors
  if (!Array.isArray(actors) || actors.length === 0 || actors.some((login) => typeof login !== 'string' || !login.trim())) throw new Error(`${name}.auto_intake.label_actors 至少一项，且每项是非空字符串`)
  // 这些作者的 PR 只有正文里「合并顺序：」有效才接单，依赖按正文排队（#38：本人 PR 由会话把顺序写进正文，伙伴不盲合）
  const orderLineAuthors = raw.order_line_authors ?? []
  if (!Array.isArray(orderLineAuthors)) throw new Error(`${name}.auto_intake.order_line_authors 应为数组`)
  const outsider = orderLineAuthors.find((login) => !raw.authors.includes(login))
  if (outsider !== undefined) throw new Error(`${name}.auto_intake.order_line_authors 只能是 authors 里的账号（${raw.authors.join('、')}），实际 ${outsider}`)
  const orderLineHead = raw.order_line_head ?? false
  if (typeof orderLineHead !== 'boolean') throw new Error(`${name}.auto_intake.order_line_head 应为布尔值`)
  // 可选：写入判定记录的账号（如 praisebuild[bot]），配合 order_line_head 使用
  const evidenceAuthors = raw.order_line_evidence_authors ?? []
  if (!Array.isArray(evidenceAuthors) || evidenceAuthors.some((login) => typeof login !== 'string' || !login.trim())) throw new Error(`${name}.auto_intake.order_line_evidence_authors 应为数组，且每项是非空字符串`)
  const orderLineGraceMinutes = raw.order_line_grace_minutes
  if (orderLineGraceMinutes !== undefined && (typeof orderLineGraceMinutes !== 'number' || !Number.isFinite(orderLineGraceMinutes) || orderLineGraceMinutes < 0)) {
    throw new Error(`${name}.auto_intake.order_line_grace_minutes 应为非负数字`)
  }
  return { authors: [...raw.authors], label: raw.label, bases: [...bases], labelActors: [...actors], orderLineAuthors: [...orderLineAuthors], ...(orderLineHead ? { orderLineHead: true } : {}), ...(evidenceAuthors.length ? { orderLineEvidenceAuthors: [...evidenceAuthors] } : {}), ...(orderLineGraceMinutes !== undefined ? { orderLineGraceMinutes } : {}) }
}

// 通知配置（feishu、cindy_group）：strictNotify 为 false 时写坏按没配（null）处理，不抛错。
// 主引擎和 close-linked-issues / daily-check / shadow-report 都不用这两段（发通知的是 scripts/cindy-tick.mjs，它自己读、自己兜底），
// 不能因为它们写坏就停掉合并；doctor 用默认的严格模式照样报错
function toOptionalNotify(parse, raw, strictNotify) {
  if (strictNotify) return parse(raw)
  try {
    return parse(raw)
  } catch {
    return null
  }
}

export function toAppConfig(raw, { strictNotify = true } = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('app.json 不是对象')
  if (!Number.isInteger(raw.app_id)) throw new Error('app.json.app_id 应为整数')
  if (typeof raw.key_path !== 'string' || !raw.key_path) throw new Error('app.json.key_path 缺失')
  if (!raw.installations || typeof raw.installations !== 'object') throw new Error('app.json.installations 缺失')
  const installations = {}
  for (const [owner, id] of Object.entries(raw.installations)) {
    if (!Number.isInteger(id)) throw new Error(`installations.${owner} 应为整数`)
    installations[owner.toLowerCase()] = id
  }
  // 影子模式默认开：只有显式写 false 才真的写 GitHub
  return { appId: raw.app_id, keyPath: raw.key_path, installations, shadow: raw.shadow !== false, feishu: toOptionalNotify(toFeishuConfig, raw.feishu, strictNotify), cindyGroup: toOptionalNotify(toCindyGroupConfig, raw.cindy_group, strictNotify), buildNotify: toOptionalNotify(toBuildNotifyConfig, raw.build_notify, strictNotify) }
}

// app.json 可选的 feishu 段（#48）：CI 变红时用飞书「Mivo」机器人发私聊。不写就是 null（不发飞书）；
// 写了四项都必须是非空字符串，否则加载报错。应用密钥不在这里，放 Mini 钥匙串（keychain_service / keychain_account）。
// to_email 是兜底收件人（用户）：该通知的人没通知到时才发给他（#53）。
// roster_files（#53，可选）：组织名册正文的本地文件，绝对路径的数组，用来把 GitHub 账号对到公司邮箱；不写按没有名册处理（全部转给 to_email）。
// 只有不写这个键才算没配；写成 null 或别的类型都报错
const FEISHU_FIELDS = ['app_id', 'keychain_service', 'keychain_account', 'to_email']
export function toFeishuConfig(raw) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object') throw new Error('app.json.feishu 应为对象')
  for (const key of FEISHU_FIELDS) {
    if (typeof raw[key] !== 'string' || !raw[key].trim()) throw new Error(`app.json.feishu.${key} 应为非空字符串`)
  }
  const rosterFiles = raw.roster_files === undefined ? [] : raw.roster_files
  if (!Array.isArray(rosterFiles) || rosterFiles.some((file) => typeof file !== 'string' || !file.startsWith('/'))) {
    throw new Error(`app.json.feishu.roster_files 应为绝对路径的字符串数组，实际 ${JSON.stringify(raw.roster_files)}`)
  }
  return { appId: raw.app_id.trim(), keychainService: raw.keychain_service.trim(), keychainAccount: raw.keychain_account.trim(), toEmail: raw.to_email.trim(), rosterFiles: [...rosterFiles] }
}

// app.json 可选的 cindy_group 段（2026-12-10 用户定：所有人都要看的信息发 Cindy 群，个人的事发个人飞书）：
// main 变红、车道暂停超时、main 转绿恢复改发群「Mivo插件开发」。不写就是 null（照旧发飞书）。
// 脚本模式的 Cindy 任务自己发不了群消息，所以只把群播报写进给伙伴的消息，由伙伴发。
// group_id 必填（UUID）；name 可选字符串；mentions 可选，键是 GitHub 账号（匹配不分大小写，这里统一转小写），值是群成员 actor_id（UUID）。
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function toCindyGroupConfig(raw) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('app.json.cindy_group 应为对象')
  if (typeof raw.group_id !== 'string' || !UUID.test(raw.group_id.trim())) throw new Error(`app.json.cindy_group.group_id 应为 UUID，实际 ${JSON.stringify(raw.group_id)}`)
  if (raw.name !== undefined && typeof raw.name !== 'string') throw new Error('app.json.cindy_group.name 应为字符串')
  const rawMentions = raw.mentions === undefined ? {} : raw.mentions
  if (!rawMentions || typeof rawMentions !== 'object' || Array.isArray(rawMentions)) throw new Error('app.json.cindy_group.mentions 应为对象')
  const mentions = {}
  for (const [login, actorId] of Object.entries(rawMentions)) {
    if (typeof actorId !== 'string' || !UUID.test(actorId.trim())) throw new Error(`app.json.cindy_group.mentions.${login} 应为 UUID（群成员 actor_id），实际 ${JSON.stringify(actorId)}`)
    mentions[login.toLowerCase()] = actorId.trim()
  }
  return { groupId: raw.group_id.trim(), name: raw.name?.trim() || null, mentions }
}

// app.json 可选的 build_notify 段（#80）：main 变红/转绿与 nightly 变红时叫醒 BUILD，及 main 红暂停时的 main-fix 放行配置。
// 不写就是 null（保持原行为）。session / nightly_workflow / main_fix_label / main_fix_actors 均可选；
// 配了 main_fix_label 时必须配非空的 main_fix_actors，避免任何人随手打标签绕过暂停。
export function toBuildNotifyConfig(raw) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('app.json.build_notify 应为对象')
  let session = null
  if (raw.session !== undefined && raw.session !== null) {
    if (typeof raw.session !== 'string' || !raw.session.trim()) throw new Error('app.json.build_notify.session 应为非空字符串')
    session = raw.session.trim()
  }
  let nightlyWorkflow = null
  if (raw.nightly_workflow !== undefined && raw.nightly_workflow !== null) {
    if (typeof raw.nightly_workflow !== 'string' || !/^[\w.-]+\.ya?ml$/.test(raw.nightly_workflow.trim())) {
      throw new Error(`app.json.build_notify.nightly_workflow 应为 workflow 文件名，实际 ${JSON.stringify(raw.nightly_workflow)}`)
    }
    nightlyWorkflow = raw.nightly_workflow.trim()
  }
  let mainFixLabel = null
  if (raw.main_fix_label !== undefined && raw.main_fix_label !== null) {
    if (typeof raw.main_fix_label !== 'string' || !raw.main_fix_label.trim()) throw new Error('app.json.build_notify.main_fix_label 应为非空字符串')
    mainFixLabel = raw.main_fix_label.trim()
  }
  let mainFixActors = []
  if (raw.main_fix_actors !== undefined && raw.main_fix_actors !== null) {
    if (!Array.isArray(raw.main_fix_actors) || raw.main_fix_actors.length === 0 || raw.main_fix_actors.some((a) => typeof a !== 'string' || !a.trim())) {
      throw new Error('app.json.build_notify.main_fix_actors 应为非空字符串数组')
    }
    mainFixActors = raw.main_fix_actors.map((a) => a.trim())
  } else if (mainFixLabel) {
    throw new Error('app.json.build_notify.main_fix_actors 应为非空字符串数组')
  }
  return { session, nightlyWorkflow, mainFixLabel, mainFixActors }
}

// 逐仓条目优先，没有再用这个 owner 的默认条目（PraiseZhu/*）；排除仓一律没有条目
export function selectRepoPolicy(policy, repo) {
  const key = repo.toLowerCase()
  if (EXCLUDED_REPOS.has(key)) return null
  return policy.repos[key] ?? policy.defaults?.[key.split('/')[0]] ?? null
}

export function readConfig(configDir, opts) {
  const read = (file) => JSON.parse(readFileSync(join(configDir, file), 'utf8'))
  return { app: toAppConfig(read('app.json'), opts), policy: toPolicy(read('policy.json')) }
}
