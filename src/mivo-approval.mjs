import { hasLabel, toLabelActorVerdict } from './auto-intake.mjs'

const APPROVAL_LABEL = 'review:merge-ready'
const APPROVAL_ACTORS = ['github-actions[bot]']
const PERMISSIONS = new Set(['admin', 'maintain', 'write', 'triage', 'read', 'none'])
const REVIEW_DECISIONS = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'])

export async function toMivoApprovalVerdict({ facts, pr, repo }) {
  const login = pr.user?.login
  let permissionReason
  try {
    if (!login) throw new Error('PR 缺少作者账号')
    const { permission } = await facts.collaboratorPermission(login)
    if (permission === 'admin') return { admin: true }
    if (!PERMISSIONS.has(permission)) throw new Error('权限接口没有返回有效权限')
  } catch (error) {
    permissionReason = '读不到 ' + (login ?? '作者') + ' 在 ' + repo + ' 的权限（' + error.message + '），按非 admin 处理'
  }

  const reject = (reason) => ({ admin: false, permissionReason, reason: [permissionReason, reason].filter(Boolean).join('；') })
  if (!hasLabel(pr, APPROVAL_LABEL)) return reject('需要当前提交的批准，缺少 ' + APPROVAL_LABEL)
  const actor = await toLabelActorVerdict({ facts, label: APPROVAL_LABEL, actors: APPROVAL_ACTORS })
  if (!actor.ok) return reject(actor.reason)
  try {
    const labeled = Date.parse(actor.at ?? '')
    const pushed = await facts.headPushedAt(pr)
    if (!Number.isFinite(labeled) || labeled <= pushed) return reject(APPROVAL_LABEL + ' 未晚于当前提交推送，等新仓检查刷新批准标签')
    const latest = new Map()
    for (const review of await facts.reviews()) {
      const reviewer = review.user?.login
      if (reviewer && reviewer !== login && REVIEW_DECISIONS.has(review.state)) latest.set(reviewer, review)
    }
    const decisions = [...latest.values()]
    if (decisions.some((review) => review.state === 'CHANGES_REQUESTED')) return reject(APPROVAL_LABEL + ' 仍有要求修改的评审')
    const approved = decisions.some((review) => review.state === 'APPROVED' && review.commit_id === pr.head.sha && Date.parse(review.submitted_at) <= labeled)
    if (!approved) return reject(APPROVAL_LABEL + ' 没有对应的当前提交批准，等新仓检查刷新标签')
  } catch (error) {
    return reject('无法核对 ' + APPROVAL_LABEL + ' 是否对应当前提交（' + error.message + '）')
  }
  return { admin: false, permissionReason }
}
