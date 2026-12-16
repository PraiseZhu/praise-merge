# praise-merge

用 GitHub App `praise-merge` 按各仓的合并标准，自动合并 PraiseZhu 负责的 PR。总 issue：PraiseZhu/praise-merge#1。项目约定见 [CLAUDE.md](./CLAUDE.md)，版本管理见 [VERSIONING.md](./VERSIONING.md)。

**先读这个**：[docs/how-it-works.md](docs/how-it-works.md) 用一页讲清合并伙伴现在的完整机制。

能不能合由本仓的脚本逐项判断，不交给模型。合并只用 App 令牌，失败就停下报错，不改用个人账号，也不调用 `gh`。

**现状（2026-11-08 起，PraiseZhu/praise-merge#30）**：伙伴只合 Mivo（`xindong/mivo-canvas-plugin`）。运行配置的 policy 里只有 Mivo 一个仓；个人仓改由说「合并」的会话自己合。个人仓车道的代码（`src/lanes/personal.mjs`、审查证据）保留，policy 里加回个人仓条目就照旧生效。praise-qa[bot] 开的 Mivo 修复 PR 由引擎每轮自己找出来接单，见「自动接单」。巡检入口是 Cindy 脚本调度 `12fe125a`（`scripts/cindy-tick.mjs`，每 1 分钟），见 [docs/operations.md](docs/operations.md)。

## 命令

```sh
bin/praise-merge enqueue --file request.json   # 接收一份合并请求，写进队列
bin/praise-merge tick                          # 跑一轮：逐仓检查门禁，满足才合
bin/praise-merge status                        # 列出队列和车道状态
bin/praise-merge unfreeze <owner/repo>         # base CI 红了以后人工确认，解冻车道
```

配置目录：`--config <dir>` 或 `$PRAISE_MERGE_CONFIG`，默认本仓 `config/`。需要 `app.json` 和 `policy.json`，示例见 `config/*.example.json`。真实配置和私钥不进仓库。

状态目录：`$PRAISE_MERGE_STATE`，默认 `~/.local/state/praise-merge/`，不要放在跨机同步目录里。

## 合并请求

skill「合并」生成这份请求，交给 Mini 上的合并伙伴：

```json
{
  "schema": "praise-merge/request@1",
  "session_id": "example-session",
  "session_title": "#12-示例任务丨1106",
  "notify_session": "<deviceId>::example-session",
  "machine": "Mini",
  "authorized_at": "2026-11-06T12:00:00Z",
  "authorization_text": "合并",
  "prs": [
    { "repo": "xindong/mivo-canvas-plugin", "number": 12, "head_sha_at_auth": "0123456789abcdef0123456789abcdef01234567" },
    { "repo": "xindong/mivo-canvas-plugin", "number": 13, "head_sha_at_auth": "89abcdef0123456789abcdef0123456789abcdef", "after": ["xindong/mivo-canvas-plugin#12"] }
  ]
}
```

- `after`：要等这些 PR 合进去之后才合。成环时整份请求拒收。
- 授权有效期 7 天，从 `authorized_at` 算起，过期还没合的 PR 退回。
- 入队时用 App 只读确认作者和状态。作者按车道认：Mivo 车道是 `PraiseZhu`、`praise-qa[bot]`（REST 的 `user.login` 写法，2026-11-08 起），以及同事 `huangkexin-commits`、`shaoshenze-rgb`、`zhanxinyi-lab`（2026-11-10 起，#44），个人仓车道只有 `PraiseZhu`；不在名单里就拒收，原因 `author 期望 <名单>，实际 <作者>`。PR 必须是 open 状态。
- `makecindy/cindy`、`xindong/mivo-canvas`、`xindong/XDMaker` 一律不处理。

## 个人仓门禁

以下全部满足才合，任何一项不满足就留在队列里，并记下原因：

| 门禁 | 要求 |
|---|---|
| `author` | 作者是 `PraiseZhu` |
| `not_draft` | 不是 Draft |
| `base_is_default` | base 是仓库默认分支 |
| `threads_resolved` | 没有未解决的讨论 |
| `required_checks` | policy 里列出的检查在当前 head 上全部通过；写 `"all"` 时见下一节 |
| `mergeable_clean` | App 看到的 `mergeable_state` 是 `clean` |
| `evidence` | 三样证据：PraiseZhu 的合并授权（7 天有效）与 GPT 单审必须有；policy 里 `e2e` 为 `required` 时 e2e 也必须有（见下一节） |

- **能直接合就直接合，不碰 PR**（2026-11-07 起）：落后 base 不算门禁失败。GitHub 判定可以合并（`mergeable_state=clean`）、其余门禁全过时直接合，不先 `update-branch`。
- 只有 GitHub 要求先同步（分支开了「必须是最新」，`mergeable_state=behind`），而且只差 `mergeable_clean`（以及随它变化的 `required_checks`）时，引擎才调用 `update-branch` 替 PR 追上 base，等新 head 的 CI 跑完再判断。
- 已知代价：PR 和 base 新改动之间的冲突，要合并后 base 的 CI 才能发现。兜底见下一条：base CI 红了车道就冻结。
- 合并命令带 `sha` = 本轮检查时读到的 head：检查之后有人推送，合并就会失败。
- 同一仓一次只合一个 PR。合并后要等 base 分支的 CI 出结论，才会合下一个；base 的 CI 红了，车道就冻结，直到执行 `unfreeze`。

## policy：逐仓条目与 `PraiseZhu/*` 默认条目

`policy.json` 的 `repos` 里可以写一个 `PraiseZhu/*` 默认条目（2026-11-07 起；2026-11-08 起运行配置里没有它，伙伴只合 Mivo，代码照旧支持）。没有逐仓条目的 PraiseZhu 仓（含 fork、以后新建的仓）都按它接单和判断，不用再逐个加仓：

```json
"PraiseZhu/*": { "lane": "personal", "required_checks": "all", "e2e": "required", "merge_method": "squash" }
```

- **优先级**：逐仓条目优先；没有逐仓条目才用默认条目；两者都没有就拒收（`repo_not_in_policy`）。`makecindy/cindy`、`xindong/mivo-canvas`、`xindong/XDMaker` 照旧一律拒收（`repo_excluded`）。
- **只限个人仓车道**：默认条目的 `lane` 只能是 `personal`，`e2e` 只能是 `required`（不写也按 `required`）。别的 owner 的通配条目（如 `xindong/*`）、`lane` 为 `mivo` 的通配条目，加载配置时直接报错，错误信息带条目名。
- **`"required_checks": "all"`**：当前 head 上除 `praise-merge/*` 证据 status 以外的全部 check run 和 commit status 都要通过；有一项失败或还在跑就不合，原因列出 `名字=状态`。逐仓的 `personal` 条目也可以这样写，`mivo` 车道不行。
- **一项检查都没有时**：可能是 CI 还没出现。head 提交推送到 PR 分支（按仓库活动接口里的推送时间）满 10 分钟才放行；不满 10 分钟就留在队列，原因写「head 上还没有任何检查，等 CI 出现」。读不到推送时间也不合。
- 门槛不比逐仓条目低：三样证据、作者、非 Draft、默认分支、讨论全解决、`mergeable_state=clean` 全部照旧。

## 审查证据

个人仓的合并条件是三样证据都在：你的合并授权、GPT 单审通过、e2e 通过（e2e 为 `required` 时）。2026-11-08 起运行配置里没有个人仓，这一节只在 policy 加回个人仓条目时生效。证据是写在 PR head 上的 commit status。用户在会话里说「合并」时，`pr-merge` skill 写授权证据，并把本会话已有的 GPT 单审、e2e 结论写成证据（没有结论就不写，PR 不会被合）。手动写用：

```sh
bin/praise-merge attest --repo PraiseZhu/project-keel --pr 12 --head <审查实际看的 40 位 SHA> \
  --kind gpt-review --result pass --by gpt-6.2-sol
```

- `attest` 是仅有的调用 `gh` 的地方，用的是调用者本机的 PraiseZhu 登录（证据门禁只认 PraiseZhu 写的证据），不碰 App 私钥。合入后补关 issue 的 `scripts/close-linked-issues.mjs`（见 docs/operations.md「合入后通知发起合并的会话」）2026-11-21 起改用 App 令牌（#55），App 为此加了 Issues 读写。合并本身只用 App 令牌。
- context 是 `praise-merge/authorization`、`praise-merge/gpt-review` 或 `praise-merge/e2e`。GPT 单审和 e2e 的 description 是 `patch:<patch-id> by:<执行者>`；授权的 description 是 `patch:<patch-id> pr:<owner/repo>#<号> by:<会话 id>`。超过 140 字时只截短 by，patch 和 pr 原样保留。
- PR 在 `--head` 之后又有新提交时，拒绝写入。
- 门禁从当前 head 往回找最新的一条证据，要求同时满足：结论是 success；写入方是 `PraiseZhu`；GPT 单审和 e2e 的 patch-id 等于当前 PR 的 patch-id（授权的规则见本节最后一条）。
- 写入方从逐条列表接口 `GET /commits/{sha}/statuses` 按 status id 读（汇总接口 `/status` 不返回 `creator`）；读不全就报错，门禁按失败处理。
- patch-id 只看 PR 自身改了什么，不看行号：只追了 base 时它不变，证据继续有效；PR 内容一变，或者追 base 时解决了冲突，它就变，要重新审。
- 空白照原样计入。
- 授权证据写入超过 7 天就过期，要重新说「合并」。
- 授权不绑定改动，GPT 单审和 e2e 绑定改动（2026-11-07 起，#24）：用户说过「合并」后，agent 再改 PR，授权仍然有效；但改过的这一版要重新做 GPT 单审和 e2e，新证据的 patch-id 等于当前 PR 的才合。授权写在说「合并」时的 head 上，门禁从当前 head 往回找到它。
- 授权只对写明的 PR 有效：commit status 挂在提交上，不属于哪个 PR，所以门禁要求授权里的 `pr:` 等于当前 PR（不分大小写），对不上就不合，原因是 `authorization: pr_mismatch（期望 <当前 PR>，实际 <授权里的 PR>）`。这样同一个提交出现在两个 PR 里（比如关掉 A 后用同一分支重开成 B）时，A 的授权不会让 B 合入。没有 `pr:` 的旧格式授权照旧绑定 patch-id，PR 内容一变就报 `authorization: patch_changed`。
## Mivo 车道

`xindong/mivo-canvas-plugin` 的 main 保留「只有名单里的人能更新」限制（`main-merge-allowlist` 与分支保护推送名单），不开合并队列：合并队列的机器人不在名单里，会被拒（2026-11-06 实测，xindong/mivo-canvas-plugin#1805、#1927）。所以门禁全过后，由 App 直接合并（App 在两份名单里）：

- `PUT /pulls/{n}/merge`，main 默认 squash，`sha` = 本轮检查的 head。新仓集成分支子 PR 按条目的 `mivo_integration_merge_method` 合并；把 main 同步进集成分支的 PR 标明 `sync_main` 后用 merge commit。
- **能直接合就直接合，不碰 PR**（2026-11-07 起）：App 看到的 `mergeStateStatus` 是 `CLEAN`、门禁全过时直接合并，即使 PR 落后 main 也不先 `update-branch`。Mivo main 没开 strict，落后的 PR 照样是 `CLEAN`；先追 main 会让 37 项 CI 和审查机在新 head 上白跑一遍（Mivo #1853）。
- 只有 GitHub 要求先同步（开了 strict 的分支，状态是 `BEHIND`）时，才 `update-branch`（带 `expected_head_sha`），等 CI 和审查机在新 head 上重新通过，下一轮再合。集成分支原来开着 strict，2026-11-12 用户定关掉（规则集 `integration-protect`）：每合一个，别的 PR 都要同步、重跑全部检查，5 个 PR 要排几个小时。现在落后的 PR 一般是 `CLEAN`，直接合；PR 之间的组合问题由合入后集成分支的 CI 发现。
- 已知代价（用户已接受）：PR 和 main 新改动之间的冲突，要合并后 main CI 才能发现（Mivo #1551 那类组合问题）。兜底照旧：合并后 main CI 不成功，车道就暂停；合并提交的父提交对不上检查时的 main，就冻结。
- 一轮只合一个；合完要等 main 新提交上的全部检查都绿，才处理下一个。
- GitHub 拒绝合并（405/409/422）时记 `merge_refused`，PR 留在队列里等下一轮。
- GitHub 的合并接口锁不住 base：从检查到合并的这一刻 main 若被别人推进，合入的组合就和检查时不同。这个窗口关不死（试过对 App 单开 strict：别人被拦下的 PR 会显示 `BEHIND`，审查机当成状态变化反复重审，2026-11-06 已撤）。车道能做的是发现就停：钉住本轮 CI 已确认成功的那个 main 提交（`BEHIND` 时的落后判断也对着它比）；合并后核对合并提交的父提交是不是它，不是就记 `lane_frozen`（`merged_on_moved_main`），读不到合并提交记 `merge_parent_unverified`，合并请求没拿到明确结果（网络错误、5xx）记 `merge_result_unknown`。三种都要人看过 PR 和 main CI 再 `unfreeze`。

每轮先看车道级条件：

- **规则集被改松就冻结车道**：main 上生效的必需检查少于 policy 列出的 8 项，或某项的 integration 不是 15368。冻结后要人工核实，再执行 `unfreeze`。
- **只暂停、不冻结**：main 当前提交不是全绿。每轮开头按顺序看两项，有一项不满足就暂停，条件恢复后自动继续：
  1. 这个提交最新的 `ci.yml` push run 已完成且结论是 `success` 或 `failure`。还没有 run、仍在跑、已取消或超时等情况仍以 `main_ci_not_success` 暂停。单独重跑失败项后，即使整次 run 仍是 `failure`，逐项最新结果全绿就放行（#57）。
  2. **全绿才合**（2026-11-08 起，#32）：这个提交被 push 时跑出来的检查都绿，不只看 `ci.yml`（之前 main 上 CodeQL 红着照样合了 #1997）。**只看 push 触发的检查**（#36）：GitHub Actions 的检查按所属 workflow run 的触发事件算，只有 `push` 算；CodeQL 默认配置的 workflow run 事件是 `dynamic`，只算名字是「Push on <分支>」（Code Quality 的带「Code Quality: 」前缀）的那次，定时的「Scheduled」不算。`workflow_dispatch`（如审查机审别的 PR 跑的 `review-pr`）、`schedule`、`issue_comment`、`workflow_run`（如 PR gate rerun）、`issues` 触发的检查也挂在 main 头提交上，但跟 main 本身无关，不算：#33 上线后 Mivo main `08b54b5f` 上 78 个工作流运行只有 3 个是 push，审查机几乎总在审某个 PR，车道因此连停 1 个多小时。别的 App（不是 GitHub Actions）写的检查照旧都算；按提交查到的列表里找不到所属 workflow run 的 Actions 检查，先按检查自带的运行编号直接查那次运行（核对 check suite 一致，同轮内同 suite 只查一次、main 与非 main 路径各自每轮最多查 10 个，成功记只进日志的 `check_suite_resolved`），仍查不到才不知道来源、按不绿（#74）。检查先按来源筛，再按写入的 App 和名字分组取最新一次（id 最大；同名检查来自不同 App 时各自算，别的 App 的成功盖不掉这个 App 的失败；定时重跑的同名 CodeQL 也盖不掉 push 那次的结果），必须是 completed（或 GitHub 脏记录虽 `status` 留在 `in_progress` 但 `conclusion` 与有效 `completed_at` 都已有值，#64）且结论是 `success`、`skipped` 或 `neutral`（缺任一仍按未跑完）；commit status 有条目时，合并状态必须是 `success`（没有条目不算不绿）；一个 push 触发的 check run 都没有也不算绿。check run 和 workflow run 都读完全部分页，读取失败或读不全都按不绿。不满足时原因是 `main_checks_not_green: <提交> <检查名=状态>`，失败的排在还没跑完的前面，最多列 10 个。
- 暂停时不合并、不 `update-branch`、不入队。同一提交在一次暂停期间只发一次 `main_ci_not_success` 类的 `lane_paused`，`queued` 和 `in_progress` 来回变化时只更新状态。进入 `main_checks_not_green` 时会通知伙伴，之后检查明细变了才再发一次 `lane_paused`。同一提交暂停超过 30 分钟会发一次 `lane_pause_reminder`（#64、#82，只有换提交或恢复后再暂停才重新计时），复用飞书「Mivo」机器人发给用户，并由伙伴通知队列里带 `notify_session` 的 lead 会话，写清仓库、暂停原因、开始时间和等待中的 PR。先看 `ci.yml` 再看全部检查，CI 跑着的那段时间原因保持 `main_ci_not_success` 不变，不会因为检查陆续跑完反复叫醒伙伴。
- **恢复时机**：main 转全绿后的下一轮巡检（脚本调度每 1 分钟一轮，最多约 1 分钟）发 `lane_resumed`，同一轮接着处理队列。
- **已知代价**：main 上任何一项 push 触发的检查长期红（包括非必需检查，以及 GitHub 下载 CodeQL 包 504 这类外部故障），车道就一直暂停，伙伴会收到 `lane_paused`；要人去重跑或修好那项检查，车道才会恢复。
- 集成分支（`integration/*`）的 PR 用同一条全绿规则检查该集成分支的头，不满足只让合进它的 PR 留在队列（原因 `base_ci_not_success` 或 `base_checks_not_green: <分支> <提交> <检查名=状态>`），不暂停整条车道，main 的 PR 照常合。
- **CI 变红飞书通知**（2026-11-12 起，#48）：每轮先看 `main` 和在用的集成分支（开放 PR 的目标分支或同仓源分支是 `integration/*` 的）。`ci.yml` 已结束且结论是 `success` 或 `failure` 时，按各项最新检查或 commit status 的明确失败判红；逐项全绿就不报红。已结束但被取消、超时或没有结论等情况仍报红。红灯发 `main_ci_red` / `integration_ci_red`（带 `branch`），同一分支同一提交只发一次；集成分支转绿发 `integration_ci_recovered`。巡检脚本收到红灯后用飞书「Mivo」机器人发私聊（应用密钥在 Mini 钥匙串，和审查机熔断通知共用）。2026-12-10 起 app.json 配了 `cindy_group` 后，`main_ci_red`、`lane_pause_reminder` 和 main 转绿后的 `lane_resumed` 改发 Cindy 群「Mivo插件开发」（脚本把群播报写进给伙伴的消息，由伙伴发；集成分支变红仍发飞书私聊；没配时照旧），见运维手册「Cindy 群播报」。
- **红灯归因**（#53、#57）：沿第一父提交往回找最早确认变红的提交（限 10 步、20 秒）。父提交的整次 CI 即使仍是 `failure`，逐项全绿也按绿处理，不把新红灯算给已恢复的旧 PR。红灯事件带 `cause`（弄红它的 PR）和 `owners`（集成分支负责人）；main 通知弄红它的 PR 作者，集成分支通知负责人和该 PR 作者。GitHub 账号按 `feishu.roster_files` 的名册对到公司邮箱；没通知到或没查到是谁弄红的，才转给兜底收件人 `feishu.to_email` 并说明原因。配置和原因码见运维手册「CI 变红飞书通知」。

单个 PR 的门禁：作者在 Mivo 车道名单里（`PraiseZhu`、`praise-qa[bot]`、`huangkexin-commits`、`shaoshenze-rgb`、`zhanxinyi-lab`）；自动接单的条目还要满足接单时的可信标签或维护者自动放行路径（见下一节）；授权没过期；不是 Draft；base 是 `main`；8 项必需检查在 head 上全部通过，且都由 integration 15368 写入；没有未解决的讨论；App 看到的 `mergeStateStatus` 是 `CLEAN`。有 `after` 依赖的 PR，要等依赖真正合进 main 才处理。

## 自动接单（praise-qa[bot]、PraiseZhu 本人和同事的 Mivo PR）

2026-11-08 用户定：praise-qa bot 开的 Mivo 修复 PR 满足标准就自动合，不用用户说「合并」。同日起 PraiseZhu 本人的 Mivo PR 也自动接单，但要按 PR 正文里的「合并顺序：」排队（见下文「本人 PR 按正文合并顺序」，#38）；用户说「合并」照样有效。审查机已定 praise-qa App 开的 PR 与 PraiseZhu 本人同权（PraiseZhu/Review-PR#223）。2026-11-10 起同事 `huangkexin-commits`、`shaoshenze-rgb`、`zhanxinyi-lab` 的 Mivo PR 也自动接单（#44；`zhanxinyi-lab` 见 #46），合并标准和 bot PR 一样，不要求正文「合并顺序」（他们的 PR 没有这一行）；要排先后时用户说「合并」给依赖。policy 的 Mivo 条目上写：

```json
"auto_intake": { "authors": ["praise-qa[bot]", "PraiseZhu", "huangkexin-commits", "shaoshenze-rgb", "zhanxinyi-lab"], "label": "review:merge-ready", "base": ["main", "integration/*"], "label_actors": ["praisebuild[bot]", "PraiseZhu"], "order_line_authors": ["PraiseZhu"] }
```

- **只能写在 `lane: mivo` 的条目上**：写在个人仓条目或 `PraiseZhu/*` 通配条目上，加载配置时报错，错误信息带条目名。`authors` 只能是 Mivo 车道名单里的作者；`base` 写一个分支或数组，每项只能是 `main`、具体的 `integration/<名>` 或通配 `integration/*`（全部一层集成分支，2026-11-09 起，#42），写错或空数组加载时报错；`label_actors` 至少一项，这四项都必须写；`order_line_authors` 可选，只能是 `authors` 里的账号；`order_line_evidence_authors` 可选，每项是非空账号名（见下文 `order_line_head`）；`order_line_grace_minutes` 可选，合并顺序补写宽限时长（分钟，非负数字，默认 `15`）。
新仓 `xindong/cindy-mivo-plugin` 收 `main` 和一层 `integration/*`，自动接单只收 `PraiseZhu` 的 PR（2026-12-08 用户定，同事以后再加），且只认新仓配置的 `praisebuild[bot]` 打的就绪标签。老仓的标签、作者及集成分支规则照旧。迁移配置见 [运维手册](docs/operations.md#迁到-mivo-新仓)。

- **受保护路径的维护者自动放行（#50、#70）**：只有配置为 Mivo 车道、作者 `PraiseZhu` 的 PR 可走这条例外。当前 head 上的 `review-pr`（集成分支为 `review-pr (integration)`）必须由 GitHub Actions App 15368 写入 `success`，head 必须对上，检查输出标题必须是 `受保护路径:作者为维护者,自动放行`，并带 `author-maintainer:praisezhu` 凭据；还要有 `praisebuild[bot]` 在同一 PR 发的明确自动放行说明（带同仓 `review-pr:product-gate kind=arch` 通知链接），或它创建的对应「维护者确认 · PR #」issue（`protected`、关联同一 PR、`review-pr:signoff-mode=notice`）。普通成功检查、人工待确认通知、其他账号复制的说明都不能替代标签。处理和写合并请求前按当前 head 重新核对放行证据（审查机放行本身不绑定接单时的旧提交，同步目标分支换 head 后仍按新 head 的放行检查重判；新 head 无有效放行检查、写前 head 改变、证据撤掉、读取失败或分页不全均不合）。必需检查、合并状态、讨论和依赖顺序要求照旧。

- **接单条件**（普通标签路径）：每轮处理队列前，用 App 令牌只读列一次这个仓 open 的 PR（一轮一次列表请求，不翻页，按更新时间倒序取 100 个；取满 100 个时日志记一条 `auto_intake_page_full`；`base` 只写一个具体分支时请求按它过滤，否则不过滤、逐个比），全部满足才接：open、非 Draft、作者在 `auto_intake.authors` 里、目标分支在 `auto_intake.base` 里、带 `auto_intake.label` 标签，且这个标签是 `label_actors` 里的账号挂的（见下一条）。
- **标签必须是审查机挂的**（2026-11-08 起）：只有 Triage 权限的人补挂标签，不能触发有合并权限的 App；审查机在核对员推翻全部卡点时会把 `review-pr` 写绿、但故意不挂标签，要人工看。所以对其余条件都满足的 PR，再用 `GET /repos/{repo}/issues/{n}/events` 读完全部分页（最多 10 页），找这个标签最近一次 `labeled` 事件，操作者必须在 `label_actors` 里（审查机挂标签的身份是 `praisebuild[bot]`，写入关闭时退回 `PraiseZhu`）。读不到、分页没读完、没有 `labeled` 事件、操作者不在名单，都按不满足：接单时不接，已在队列的处理时不合，原因 `auto_intake_label_actor`。操作者不对只记日志（`auto_intake_skipped`）；读不到算出错，见「接单出错」。
- **合进集成分支的 PR 也接**（2026-11-09 用户定：「我要的是伙伴对我和我的 bot 都自动接单」，#42）：`base` 写了 `integration/*` 时，合进集成分支的本人 PR 和 bot PR 同样自动接单，条目记 PR 实际的目标分支，之后按集成分支的门禁合；新仓子 PR 用 squash，把 main 同步进集成分支的 PR 用 merge。本人 PR 照旧按正文「合并顺序」等依赖。
- **接单记录**：`session_id` 是 `auto-intake`，`authorization_text` 是「2026-11-08 用户定：praise-qa bot 的 Mivo PR 满足标准自动合」（同事 PR 是「2026-11-10 用户定：同事 huangkexin-commits、shaoshenze-rgb、zhanxinyi-lab 的 Mivo PR 满足标准自动合」），授权时间是接单时间（照样 7 天有效）。每接一个 PR 产生一条 `auto_intake` 事件，叫醒伙伴通知用户。
- **不重复接单**：队列里这个 PR 已有未完成的条目时跳过；已 `merged` / `closed` 的跳过；`expired` 的重新接单；`dequeued` / `rejected` / `blocked_by_dependency` 的只有 head 变了（当前 head 不在这条记录见过的 head 里）才重新接单。
- **标签被摘掉就不合**：普通标签路径的自动接单的条目处理时还要求 PR 当前仍带接单时的标签；审查机摘掉标签后不合，留在队列里等，原因 `auto_intake_label_missing`。写合并请求前重读 PR 时也再查一次标签。用户说「合并」接的条目不查标签。
- **门禁不放松**：必需检查和写入方、讨论全部解决、`mergeStateStatus`、Draft、base、main CI 成功才合下一个，一条不少。
- **接单出错不中断本轮**：列表请求失败（5xx、限流）、接单时读不到标签操作者，或已在队列的自动接单条目处理时读不到标签操作者（条目照旧不合），都照常处理队列里已有的条目，本轮最后合成一条原因，记一条 `auto_intake_failed`（叫醒伙伴）。原因按 PR 号排序，列表换了顺序不算原因变了。同一原因接着失败只记日志 `auto_intake_still_failing`，不再叫醒；恢复时记一条 `auto_intake_recovered`（叫醒伙伴）。已入队条目这一轮没轮到处理时沿用上次的结果，不算恢复。
- Mivo 车道冻结时不列 PR、不接单，解冻后下一轮再接。
- **本人 PR 按正文合并顺序**（#38，2026-11-08 起）：`order_line_authors` 里的作者（PraiseZhu）开的 PR，正文必须有一行 `合并顺序：…`，由写 PR 的会话填，伙伴不盲合。`合并顺序：无`（或 `无依赖`）表示没有依赖；否则这一行里每个 `#号`（本仓）或 `owner/repo#号` 都是依赖，例如 `合并顺序：等 #12、xindong/mivo-canvas-plugin#13 合入后`。HTML 注释里的不算。
  - 可选的 `auto_intake.order_line_head` 默认关闭。打开后，行末还要写 `（自检 <40 位 sha>）`，这个 sha 必须等于当前 PR head，并且正文里 `任务 issue：owner/repo#号` 行（整篇按行找，允许唯一或同值多行；多行指向不同 issue 视为缺少）指向的任务 issue 上要有同一 PR、同一 head 的 `verdict_pass` 或 `prereview` 判定记录；判定记录由 PR 作者或可选的 `auto_intake.order_line_evidence_authors` 里的账号写入，例如 `"order_line_evidence_authors": ["praisebuild[bot]"]`。缺少行内版本号、版本号不匹配或判定记录不可读时不接单，分别记 `merge_order_head_missing`、`merge_order_head_mismatch`、`merge_order_evidence_unavailable`。写入前会再次核对，开关默认关闭，回滚时关闭开关即可。
  - 没有这一行、有多行、既不是「无」也找不出 PR 号、依赖了自己，或缺少/不匹配自检版本号：照旧不接单；同一 PR、同一 head 首次被拦起不满宽限时长（默认 15 分钟，可用 `auto_intake.order_line_grace_minutes` 覆盖）时不发事件，满宽限仍未补好才按当时原因发一次（`merge_order_invalid` / `merge_order_head_missing` / `merge_order_head_mismatch`，叫醒伙伴），之后同一 head 同一原因不再重发；head 变化才重新计时；会话补好正文后下一轮就接。`merge_order_evidence_unavailable` 不受宽限影响，立即发事件。
  - 接单后每轮处理前重新读正文，以最新的「合并顺序」为准。依赖在队列里已合入、或 GitHub 上已合入 → 满足；还开着 → 等，原因 `等依赖合入: …`，依赖不必在队列里；依赖关闭但没合入、读不到（不在 App 安装范围或请求失败）、正文变成无效 → 不合，记一条 `merge_order_blocked`（叫醒伙伴，原因不变不重复报）。
  - 接单记录的 `authorization_text` 是「2026-11-08 用户定：本人 Mivo PR 按正文「合并顺序」自动合」。其余规则（标签由审查机挂、门禁、main 全绿、一次合一个）和 bot PR 一样。bot PR 不要求这一行。
  - 用户说「合并」接的条目照旧按请求里的 `after` 排队，不读正文。这种条目因依赖关闭变成 `blocked_by_dependency` 后，PR 有了新 head 被自动重接单时，请求里的依赖会保留，记在条目的 `pinnedAfter`，之后再换 head 重接单也一直带着：本人 PR 和正文依赖合在一起算，正文写「无」也清不掉；bot PR 直接作为条目的 `after`，照旧要在队列里找到并合入。

## 安全开关

- **影子模式**：`app.json` 里的 `shadow` 默认为 true。这时引擎只记录 `would_merge`、`would_update_branch` 和 `would_enqueue`（Mivo main 开着合并队列时）；自动接单照常写进队列，但事件记成 `would_auto_intake`，不叫醒伙伴，任何写请求在发出前就会被拒绝。只有显式写 `"shadow": false` 才会真的合并。
- **停止开关**：存在 `$PRAISE_MERGE_STATE/DISABLED` 文件时，`tick` 不发任何请求。这个检查先于读取配置，所以配置坏了开关照样有效。
- 日志在 `$PRAISE_MERGE_STATE/logs/events-YYYY-MM-DD.jsonl`。

## 部署与运维

Mini 上的部署、Cindy 定时任务、合并伙伴、影子模式切换、停止与回滚：见 [docs/operations.md](docs/operations.md)。

## 开发

```sh
npm test
```

测试里用的私钥在运行时现生成。仓里不放 PEM、安装令牌或 JWT 形态的字面量，`tests/no-secrets.test.mjs` 和 CI 会检查。

门禁和车道按目录自动加载：在 `src/gates/` 或 `src/lanes/` 下加一个文件就能注册，不用改 `index.mjs`。
