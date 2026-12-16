# 运维手册

合并引擎跑在 Mini 上。一共三样东西：

| 东西 | 在哪 | 作用 |
|---|---|---|
| 运行目录 | `~/praise-merge-runtime/`（不在 Syncthing 同步目录里） | 代码 + 真实配置 `config/app.json`、`config/policy.json` |
| 状态目录 | `~/.local/state/praise-merge/` | 队列、车道、心跳、日志、停止开关 |
| 私钥 | `~/.config/mivo-github-apps/praise-merge.pem`（600） | App `praise-merge`（ID 5642127）的私钥，只在 Mini 上 |

Cindy 里还有一个伙伴「合并伙伴」（主力电脑 Mini）。它负责接收合并请求和通知用户。

**伙伴只合 Mivo**（2026-11-08 起，PraiseZhu/praise-merge#30）：运行配置 `config/policy.json` 里只有 `xindong/mivo-canvas-plugin`（改前的备份是 `policy.json.bak-20261108-personal`）。个人仓改由说「合并」的会话自己合；个人仓车道的代码保留，policy 里不放个人仓。praise-qa[bot] 开的 Mivo PR 由引擎自动接单，见下文「bot PR 自动接单」。

**巡检入口是 Cindy 脚本调度 `12fe125a-3088-45aa-a021-d9420d30e698`**（2026-11-08 起）：`scripts/cindy-tick.mjs`，每 1 分钟一轮，零 token。每轮跑一次 `praise-merge tick` 并写心跳 `state/heartbeat.json`；有要人看的事件或健康告警时，才用 `sessions.dispatch` 叫醒合并伙伴，否则安静结束。伙伴的模型例行任务「合并引擎巡检」已停用。

## 部署与更新

```sh
cd <本仓>
scripts/deploy.sh                 # 演练：列出会改什么
scripts/deploy.sh --apply         # 真的拷到 ~/praise-merge-runtime/
node ~/praise-merge-runtime/scripts/doctor.mjs --config ~/praise-merge-runtime/config
```

- 从干净的 Git 工作树部署。脚本只同步受管文件；根据运行目录 `VERSION` 对应的源提交，只清理上一版受管、当前提交已移除且仍存在的文件。预览逐个列出 `deleting …`，没有旧文件要清理时不会列删除。不会递归删除目录或清理非受管文件。
- 不同步或清理整个 `config/`（包括示例和备份）、`state/`、`DISABLED`、`*.bak` / `*.bak-*` 备份，以及宿主管理的调度前置检查目录 `scripts/schedule-checks/`。首次部署时从源仓 `config/*.example.json` 参考创建运行配置；已有配置无需重建。
- 已有部署但缺少 `VERSION`、或源仓找不到 `VERSION` 对应提交时，预览和正式部署都会报错，不改运行目录。先核实实际部署的版本、取回相应源提交，再重新预览；不要用当前提交猜填。正式部署成功后才写入新的 `VERSION`。
- 正在跑的一轮不受影响，下一轮起就用新代码。
- `doctor` 必须全部 pass 才算部署完成。它检查：私钥存在且权限是 600、私钥不在 `~/AI-Agent` 下、两个安装都能换到令牌、令牌权限与期望的 10 项完全一致（2026-11-21 加了 `issues: write`，2026-11-22 用户确认 `discussions: write` 也是有意加的，#55）、policy 里的仓都在安装范围内。App 设置里改了权限后，两份安装（PraiseZhu 个人、xindong 组织）都要点同意，令牌才带上新权限；没同意时 `doctor` 会写明差在哪项。xindong 那份要组织管理员同意。

## 迁到 Mivo 新仓

迁移当天，由 [换仓脚本](https://github.com/PraiseZhu/Review-PR/issues/265) 在 Mini 的 `~/praise-merge-runtime/config/policy.json` 的 `repos` 加入 `config/policy.example.json` 里的 `xindong/cindy-mivo-plugin` 条目。

- 新仓收 `main` 和一层 `integration/*`：`mivo_integration: true`，`auto_intake.base: ["main", "integration/*"]`；集成分支不要求 `checks.yml` 的 push run，按分支头现有检查判定。集成分支子 PR 用 `mivo_integration_merge_method: "squash"`，把 `main` 同步进集成分支的 PR 用 merge commit。
- 新仓集成分支规则不限定 `integration_id`，所以条目写 `mivo_integration_id: null`。PR 自身仍按 `checks_integration_id: 15368` 核对 `mivo-verify` 和 `review-pr (integration)`，`checks_status_creators` 登记 `mivo-policy` 和 `review-pr (integration)` 的 `github-actions[bot]` 写入方。
- 新仓自动接单只认 PraiseBuild（`praisebuild[bot]`）在当前提交推送后打的 `mivo-review:merge-ready`；接单和写入前都核验，读不到推送时间时不采用标签并报告原因。新仓的作者白名单只有 `PraiseZhu`（2026-12-08 用户定：合并伙伴只做用户小范围的自动合并，各人 PR 的依赖和合并顺序在各自的 agent 里；以后再把小范围内的同事加进 `auto_intake.authors`）；老仓名单不变。维护者放行仍可代替自动接单标签，但不代替下述批准门槛；手动接单也不跳过批准门槛。
- 启用 `mivo_require_non_admin_approval: true` 后，Praise Merge App 读取**目标仓**作者的权限。查实是 admin 时不要求批准；其他作者（包括权限读不到、会记录原因的情况）需要当前提交的批准，以及当前提交推送后由 `github-actions[bot]` 打的 `review:merge-ready`。标签与批准在写入前复核；读不到推送时间或批准证据时不合并。
- GitHub 明确按规则拒合时，会记录原始原因和被挡住的提交，下一轮不会重试同一提交。同一 PR 推新提交后重新走门槛；同一提交修掉阻塞后，由操作者确认并重新发出明确的合并请求。

部署本 PR 不会自动改线上配置。换版后在合并伙伴运行配置 `~/praise-merge-runtime/config/policy.json` 的新仓条目同步以下字段：`mivo_integration` 改为 `true`，`mivo_integration_id` 写 `null`，`mivo_integration_ci_required` 写 `false`，新增 `mivo_integration_merge_method` 并写 `squash`，`auto_intake.base` 改为 `["main", "integration/*"]`，并在 `checks_status_creators` 登记 `review-pr (integration): github-actions[bot]`。切换前保留旧仓原有条目；两段并存时，各按自己的规则接单。启用新条目前，确认 App 已获新仓权限（包括读取作者权限所需的 Administration: read），且新仓 main 与 `integration/*` 的生效规则已要求这三项检查。缺一项必需检查时，合并伙伴会冻结新仓，不影响老仓。

管理员作者无批准时，直接合并依赖[换仓脚本](https://github.com/PraiseZhu/Review-PR/issues/265)在迁移当天把 Praise Merge App 加入新仓 B 套规则集的绕过名单。本 PR 不设置绕过名单；评审讨论、CodeQL、代码质量等仍由生效的其他规则集拦截。

## 合并伙伴（Cindy 伙伴）

| 项 | 取值 |
|---|---|
| 伙伴 | 「合并伙伴」，botId `bot_1793971930675_jl0cwg`，主力电脑 Mini |
| 模型 | 主模型 `deepseek/deepseek-v4.1-flash`（Pi，档位 medium）；备用 `claude-sonnet-5-5`（档位 medium），主模型不可用时自动接上。理由：工作只是跑命令、转述结果；2026-11-06 实测主模型每轮巡检约 $0.005、4 秒，入队和巡检都按手册做对了 |
| 关联项目 | Project PraiseMerge |
| 例行任务 | 见下表；巡检不在这里，由脚本调度 `12fe125a` 跑 |
| skill 投递地址 | live skill 目录 `pr-merge/partner.json` 里写的是伙伴主聊天的会话 id |

### 例行任务

都只跑脚本、转述结果，不让模型自己去 GitHub 查数据。命令都在 `~/praise-merge-runtime` 下执行，带上 `PRAISE_MERGE_CONFIG=~/praise-merge-runtime/config`。

| 例行任务 | 触发 | 跑什么 | 什么时候通知用户 |
|---|---|---|---|
| ~~合并引擎巡检~~ | 已停用（2026-11-08） | 改由脚本调度 `12fe125a` 跑 `scripts/cindy-tick.mjs`，每 1 分钟 | 脚本发现要人看的事件（自动接单、合入、入队、移出队列、过期、拒收、冻结、暂停）或健康告警时叫醒伙伴；伙伴按下文「巡检发现事件时」回复。只有 `would_*` 或没有事件时不叫醒 |
| 影子对账日报 | 每天 21:30 | `node scripts/shadow-report.mjs` | 每天都发：原样转述脚本输出。第一行带 ⚠️ 时放在最前面醒目提示 |
| 每日自检 | 每天 09:00 | `node scripts/daily-check.mjs` | 输出 `ok` 时安静结束；否则逐条转述 |

脚本调度的运行记录在 Cindy 定时任务列表里看（调度 `12fe125a` 的最近一次 run 的状态和结果）。

## 合并伙伴怎么工作

伙伴的人设里写着：每次处理前先读本节，以本节为准。

### 收到「praise-merge 合并请求」

消息由 skill「合并」发来：第一行是 `praise-merge 合并请求`，后面是一个 JSON 代码块。把 main 同步进 `integration/*` 的 PR 对应 `prs` 项写 `"sync_main": true`，引擎会用 merge commit 保留集成分支祖先关系。

1. 把 JSON 原样写进 `~/.local/state/praise-merge/requests/<时间戳>.json`。
2. 执行 `node ~/praise-merge-runtime/bin/praise-merge enqueue --file <那个文件>`，配置目录用 `PRAISE_MERGE_CONFIG=~/praise-merge-runtime/config`。
3. 把输出里的 `accepted`、`rejected` 回复给用户，每个 PR 一行，带链接。

不改请求内容，不替用户补 PR，也不自己合并任何 PR。

### 收到「praise-merge 通知登记」（2026-11-08 起）

消息由「批准执行」的 lead 发来（PraiseZhu/praise-merge#40）：第一行是 `praise-merge 通知登记`，后面是一个 JSON 代码块，例如：

```json
{ "schema": "praise-merge/notify@1", "notify_session": "<deviceId>::<lead 会话 id>", "prs": [{ "repo": "xindong/mivo-canvas-plugin", "number": 2017 }], "registered_at": "2026-11-08T15:00:00.000Z" }
```

本人 Mivo PR 正文写了「合并顺序」就自动合入，没有「合并」请求带 `notify_session`。lead 在 PR 转正式时发这条登记，伙伴合入后才知道该叫醒谁（见「合入后通知发起合并的会话」）。

1. 把 JSON 原样写进 `~/.local/state/praise-merge/requests/<时间戳>-notify.json`。文件名以 `.json` 结尾，合入后查地址的命令才读得到。
2. 不执行 `enqueue`，不改队列：这条登记不是合并请求，也不是合并授权。
3. 回复用户一句：哪个 PR（带链接）合入后会通知哪个会话。

### 授权和改动（2026-11-07 起）

授权不绑定改动，GPT 单审和 e2e 绑定改动（#24）。用户说过「合并」后，agent 又改了 PR，授权仍然有效，不用请用户重新说「合并」；授权写入超过 7 天、写入方不是 PraiseZhu、结论不是 success 时照旧不合。授权绑定 PR：它的 description 是 `patch:<patch-id> pr:<owner/repo>#<号> by:<会话 id>`，`pr:` 和当前 PR 对不上时不合，原因是 `authorization: pr_mismatch`，这时要用户在这个 PR 的会话里重新说「合并」。没有 `pr:` 的旧格式授权仍绑定改动：PR 改过就报 `authorization: patch_changed`，也要重新说「合并」。改过的这一版要重新做 GPT 单审和 e2e：`status` 里的原因是 `gpt-review: patch_changed` 或 `e2e: patch_changed` 时，缺的是新一版的审查或 e2e 证据，不是授权，转告用户时不要让用户重新说「合并」。

### 哪些仓能接单（2026-11-07 起）

2026-11-08 起运行配置里只有 Mivo：个人仓的请求会被拒收，原因 `repo_not_in_policy`。这是预期结果，回复用户「个人仓由发起合并的会话自己合」，不要去改 policy。以下是 policy 里加回个人仓时的规则。

运行配置 `config/policy.json` 里写上 `PraiseZhu/*` 默认条目后，PraiseZhu 名下全部仓（含 fork、以后新建的仓）都能接单，不用再逐个加仓。写法和含义见 README「policy：逐仓条目与 `PraiseZhu/*` 默认条目」，要点：

- 逐仓条目优先；没有逐仓条目才用 `PraiseZhu/*`；两者都没有才拒收，原因 `repo_not_in_policy`。排除仓照旧拒收，原因 `repo_excluded`。
- 默认条目只能走个人仓车道，`e2e` 必须是 `required`，`required_checks` 一般写 `"all"`：head 上除 `praise-merge/*` 证据以外的全部检查都要通过。
- head 上一项检查都没有的 PR，推送满 10 分钟才会合。不满 10 分钟时 `status` 里的原因是「head 上还没有任何检查，等 CI 出现」，这是正常等待，不用转告用户。
- `doctor` 只核对逐仓条目里的仓是否在 App 安装范围内；默认条目覆盖的仓不在核对范围里，App 没装到的仓在 `enqueue` 读 PR 时就会报错，把报错原样回给用户。

### Mivo 接受的目标分支（2026-11-07 起）

Mivo（`xindong/mivo-canvas-plugin`）的 PR 只收两种目标分支：`main` 和 `integration/*`（只认一层，如 `integration/cindy-media-phase2`）。其他目标（如 `release/x`、`integration/a/b`）在 `enqueue` 时直接拒收，原因写成 `base 期望 main 或 integration/*，实际 <分支>`，伙伴按上面第 3 步回给用户。引擎记下接单时的目标分支；之后 PR 被改到别的分支，就留在队列、不合，原因写 `base: 期望 <接单时的分支>，实际 <现在的分支>`。

合进集成分支的条件不低于 main，每轮按 PR 的目标分支分别检查：

| 条件 | main | `integration/*` |
|---|---|---|
| 生效规则里的必需检查 | 规则集 `main-required-checks`，少了一项就冻结 Mivo 车道 | 规则集 `integration-protect`（26050842），审查检查叫 `review-pr (integration)`，其余和 main 同名；少了一项同样冻结 Mivo 车道 |
| 分支头 CI | main 当前头满足工作流门槛且全部检查都绿（见下文「目标分支全绿才合」），否则暂停整条车道 | 同一条规则看该集成分支当前头，不满足只让这个 PR 留在队列（`base_ci_not_success` / `base_checks_not_green`），不挡 main 的 PR |
| PR 自身 | 作者 PraiseZhu、praise-qa[bot]、huangkexin-commits 或 shaoshenze-rgb 或 zhanxinyi-lab（自动接单的条目还要仍带接单时的标签）、非 Draft、当前 head 的必需检查全过（写入方是 integration 15368）、讨论全解决、合并状态 CLEAN | 同左，审查检查换成 `review-pr (integration)` |
| 落后时 | 合并状态 `CLEAN` 就直接合，不追 main（main 没开 strict，落后的 PR 一般是 `CLEAN`）；只有 `BEHIND` 才 `update-branch` 追 main | 同一条规则：`CLEAN` 直接合。集成分支 2026-11-12 起也关了 strict（用户定），落后的 PR 一般是 `CLEAN`；万一是 `BEHIND`，才 `update-branch` 追该集成分支，对着该分支本轮钉住的头比 |
| 合并 | squash，锁定检查过的 head | merge（旧仓保持 merge）；新仓按条目的 `mivo_integration_merge_method`，子 PR 用 squash，把 main 同步进集成分支的 PR 用 merge commit，锁定检查过的 head |
| 合并后核对 | 合并提交唯一的父提交是检查时的 main 头，对不上就冻结（`merged_on_moved_main`） | 子 PR 的 squash 提交唯一父提交是检查时的集成分支头；同步 main 的 merge commit 有集成分支头和 PR head 两个父提交，对不上就冻结（`merged_on_moved_base`） |

冻结范围不变：只冻结 Mivo 车道。main 和各集成分支的头分开记在车道状态里（`checkedMainSha`、`checkedBaseShas`），一个分支前进不会让另一个分支的 PR 被误判。main 不全绿时整条车道暂停，集成分支的 PR 也一起等。

### 目标分支全绿才合（2026-11-08 起）

用户 2026-11-08 定：「main 上红了但伙伴还在合并，加 1 个条件限制，要等 main 全绿后才恢复，main 上转绿要让伙伴第一时间恢复」（PraiseZhu/praise-merge#32）。之前引擎只看 `ci.yml`，main 上 CodeQL 失败时照样合了 #1997。

- **工作流门槛**（PraiseZhu/praise-merge#57）：当前提交最新的 `ci.yml` push run 必须已完成，结论为 `success` 或 `failure`。还没有 run、仍在跑、已取消或超时等情况继续拦住。整次 run 仍是 `failure`，但重跑后逐项最新结果已全绿时，照常放行。
- **全绿才合**：目标分支（main 和 `integration/*`）当前提交被 push 时跑出来的检查都绿，车道才合并、追分支或入队。检查先按来源筛（见下一条），再按写入的 App 和名字分组取最新一次（id 最大；同名检查来自不同 App 时各自算，别的 App 的成功盖不掉这个 App 的失败；定时重跑的同名 CodeQL 也盖不掉 push 那次的结果），必须是 completed（或 GitHub 脏记录虽 `status` 留在 `in_progress`，但 `conclusion` 与有效 `completed_at` 都已有值，#64）且结论是 `success`、`skipped` 或 `neutral`（两者缺任一仍按未跑完）；commit status 有条目时，合并状态必须是 `success`，没有条目不算不绿；一个 push 触发的 check run 都没有也不算绿。check run 和 workflow run 都读完全部分页，读取失败或读不全按不绿处理。
- **只看 push 触发的检查**（2026-11-08 起，PraiseZhu/praise-merge#36）：GitHub Actions 的检查按所属 workflow run 的触发事件算，只有 `push` 算；CodeQL 默认配置的 workflow run 事件是 `dynamic`，只算名字是「Push on <分支>」（Code Quality 的带「Code Quality: 」前缀）的那次，定时的「Scheduled」不算。`workflow_dispatch`（如审查机审别的 PR 跑的 `review-pr`）、`schedule`、`issue_comment`、`workflow_run`（如 PR gate rerun）、`issues` 触发的检查也挂在 main 头提交上，但跟 main 本身无关，不算：#33 上线后 Mivo main `08b54b5f` 上 78 个工作流运行只有 3 个是 push，审查机几乎总在审某个 PR，车道因此连停 1 个多小时。别的 App（不是 GitHub Actions）写的检查照旧都算；找不到所属 workflow run 的 Actions 检查不知道来源，按不绿。用户原意是「main 红了就停」，别的 PR 的审查在跑不算 main 红。
- **暂停**：main 不满足时车道暂停（不冻结）。工作流门槛不满足时用 `main_ci_not_success`；逐项检查不全绿时用 `main_checks_not_green: <提交> <检查名=状态>`，失败的排在还没跑完的前面，最多列 10 个。同一提交在一次暂停期间只发一次 `main_ci_not_success` 类的 `lane_paused`。CI 运行状态变化时只更新原因。进入 `main_checks_not_green` 时也发一次，之后检查明细变了才再发 `lane_paused`。
- **暂停超时提醒**（2026-12-07 起，PraiseZhu/praise-merge#64）：同一车道因同一提交暂停超过 30 分钟时发一次 `lane_pause_reminder`（带 `repo`、`reason`、`since`、`prs` 和按 `requests/*.json` 解析去重后的 `notifySessions`），原因变化时保留开始时间与已提醒标记。只有换提交或恢复后再暂停才重新计时。巡检脚本复用飞书「Mivo」机器人私聊直接发给用户（`feishu.to_email`），并叫醒伙伴转告用户及通知带 `notify_session` 的 lead 会话。
- **恢复**：转全绿后的下一轮巡检就恢复（脚本调度每 1 分钟一轮，最多约 1 分钟），发 `lane_resumed`，同一轮接着处理队列。不用人执行 `unfreeze`。
- **集成分支**：同一条规则，不满足只让合进这个分支的 PR 留在队列，原因 `base_ci_not_success` 或 `base_checks_not_green: <分支> <提交> <检查名=状态>`，不暂停车道。
- **已知代价**：main 上任何一项 push 触发的检查长期红（包括非必需检查，以及 GitHub 下载 CodeQL 包 504 这类外部故障），车道会一直暂停，伙伴会收到 `lane_paused`。这时要人去重跑或修好那项检查。反过来，定时 CodeQL 等非 push 触发的检查红了不挡合并，它发现的问题要靠下一次 push 的 CodeQL 或人去看。
- 调度 `12fe125a` 上曾挂过前置检查 `scripts/schedule-checks/token.mjs`（同一条规则的止血版，main 不全绿就跳过整轮 tick）。2026-11-08 本规则部署后已摘掉（不摘的话 main 不全绿的那几轮 tick 不跑，引擎发不出 `lane_paused`，伙伴收不到通知）；脚本文件留在运行目录作回退，`deploy.sh` 不删这个目录。

### bot PR 自动接单（2026-11-08 起）

用户 2026-11-08 定：praise-qa bot 的 Mivo PR 满足标准自动合，不用用户说「合并」。运行配置里 Mivo 条目带上 `auto_intake`（现行写法：`{ "authors": ["praise-qa[bot]", "PraiseZhu", "huangkexin-commits", "shaoshenze-rgb", "zhanxinyi-lab"], "label": "review:merge-ready", "base": ["main", "integration/*"], "label_actors": ["praisebuild[bot]", "PraiseZhu"], "order_line_authors": ["PraiseZhu"] }`，bot、本人和同事（#44、#46，2026-11-10 起）都在里面；写法见 README「自动接单」）后，引擎每轮处理队列前自己接单：

- **受保护路径的维护者自动放行（#50、#70）**：只有配置为 Mivo 车道、作者 `PraiseZhu` 的 PR 可走这条例外。当前 head 上的 `review-pr`（集成分支为 `review-pr (integration)`）必须由 GitHub Actions App 15368 写入 `success`，head 必须对上，检查输出标题必须是 `受保护路径:作者为维护者,自动放行`，并带 `author-maintainer:praisezhu` 凭据；还要有 `praisebuild[bot]` 在同一 PR 发的明确自动放行说明（带同仓 `review-pr:product-gate kind=arch` 通知链接），或它创建的对应「维护者确认 · PR #」issue（`protected`、关联同一 PR、`review-pr:signoff-mode=notice`）。普通成功检查、人工待确认通知、其他账号复制的说明都不能替代标签。处理和写合并请求前按当前 head 重新核对放行证据（审查机放行本身不绑定接单时的旧提交，同步目标分支换 head 后仍按新 head 的放行检查重判；新 head 无有效放行检查、写前 head 改变、证据撤掉、读取失败或分页不全均不合）。必需检查、合并状态、讨论和依赖顺序要求照旧，不改运行配置即可生效。

- **接单条件**（普通标签路径）：open、非 Draft、作者在 `auto_intake.authors` 里、目标分支在 `auto_intake.base` 里、带 `auto_intake.label` 标签。一轮只发一次只读列表请求。
- **合进集成分支的也接**（2026-11-09 起，#42）：`base` 带 `integration/*`，合进集成分支（如 `integration/cindy-media-phase2`）的 bot PR 和本人 PR 同样自动接单，按上文「Mivo 接受的目标分支」里集成分支的条件合。用户问「为什么没接」时，先看 `auto_intake` 的作者和目标分支，不要只凭本节标题说「只接 bot」。
- **标签必须是审查机挂的**：对其余条件都满足的 PR，读 issue events 找这个标签最近一次 `labeled` 事件，操作者必须在 `label_actors` 里（审查机是 `praisebuild[bot]`，写入关闭时退回 `PraiseZhu`）。只有 Triage 权限的人补挂标签不会触发自动合并。读不到、分页没读完、不在名单都按不满足：不接单；已在队列的不合，原因 `auto_intake_label_actor`，`status` 里看得到，不用转告用户，除非用户问起这个 PR。
- **接单出错不中断本轮**：列表请求失败（5xx、限流）、接单时读不到标签操作者，或已在队列的自动接单条目处理时读不到标签操作者，都照常处理已有队列（读不到的条目照旧不合），本轮最后合成一条原因，产生 `auto_intake_failed` 叫醒伙伴。原因按 PR 号排序（列表请求失败排最前），和列表返回顺序无关；同一原因接着失败只记日志（`auto_intake_still_failing`），恢复时产生 `auto_intake_recovered`。已入队条目这一轮没轮到处理（比如 main CI 还在跑）时，沿用它上次的结果，不算恢复。
- **不重复接单**：队列里已有这个 PR 的未完成条目就跳过；已 merged / closed 的跳过；expired 的重新接单；dequeued / rejected / blocked_by_dependency 的只有 head 变了才重新接单；merge_blocked 同理，被拒的 head 不重试，换了新 head 后重新接单（#70）。
- **标签被摘掉就不合**：普通标签路径处理时 PR 已没有这个标签，留在队列里，原因 `auto_intake_label_missing`。审查机重新挂上标签后照常合。
- 接单记录的会话是 `auto-intake`，队列里看得到；它没有合并请求文件。「批准执行」的 lead 在 PR 转正式时发过「praise-merge 通知登记」的，合入后按登记的地址通知 lead（见「合入后通知发起合并的会话」）；没登记过的（如 bot PR）查不到地址，不发通知是正常的（补关 issue 照做）。
- 授权按接单时间算 7 天。过期后引擎下一轮会重新接单，`expired` 事件照常转告，但要写明它会自动重新接单，不用用户说「合并」。
- Mivo 车道冻结时不接单，解冻后下一轮再接。

### 本人 PR 按正文合并顺序自动接单（2026-11-08 起）

用户 2026-11-08 定：本人的 Mivo PR 也自动合，但合并顺序由写 PR 的会话写进正文，伙伴不盲合（PraiseZhu/praise-merge#38）。运行配置的 `auto_intake` 写 `"authors": ["praise-qa[bot]", "PraiseZhu", "huangkexin-commits", "shaoshenze-rgb", "zhanxinyi-lab"]` 和 `"order_line_authors": ["PraiseZhu"]` 后生效。

- **正文写法**：一行 `合并顺序：无`（没有依赖），或 `合并顺序：等 #12、xindong/mivo-canvas-plugin#13 合入后`（这一行里每个 `#号` / `owner/repo#号` 都是依赖）。会话开 PR 和转 Ready 前跑的 `check-pr-body.sh` 会要求这一行。
  - `auto_intake.order_line_head` 是默认关闭的仓级开关。打开后，正文行使用 `合并顺序：无（自检 <40 位 sha>）` 或 `合并顺序：等 #12 合入后（自检 <40 位 sha>）`，且正文里 `任务 issue：owner/repo#号` 行（整篇按行找，允许唯一或同值多行；多行指向不同 issue 视为缺少）指向的任务 issue 上必须有同一 PR、同一 head 的 `verdict_pass` 或 `prereview` 记录，记录由 PR 作者或 `auto_intake.order_line_evidence_authors` 里的账号写入（例如 `"order_line_evidence_authors": ["praisebuild[bot]"]`，可选）。缺少版本号、版本号不等于当前 head、判定记录没有或读取失败时拒绝接单，记 `merge_order_head_missing`、`merge_order_head_mismatch`、`merge_order_evidence_unavailable`。接单后写入前会再次复核。关闭开关即可回滚。
  - `auto_intake.order_line_grace_minutes` 是合并顺序补写宽限时长（分钟，非负数字，可选，默认 `15`）。同一 PR、同一 head 首次因缺少或写错「合并顺序：」行、缺少「自检 <40 位 sha>」或自检 head 不一致被拦起，不满宽限时长照旧不接单但不发事件；满宽限时长仍未补好才按当时原因发一次（`merge_order_invalid` / `merge_order_head_missing` / `merge_order_head_mismatch`），之后同一 head 同一原因不再重发；head 变化才重新计时。`merge_order_evidence_unavailable` 不受宽限影响，立即发事件。
- **接单**：条件和 bot PR 一样（open、非 Draft、base main、审查机挂了 `review:merge-ready`），另要求正文的「合并顺序」有效。无效就不接，满宽限时长仍未补好时记一条 `merge_order_invalid` 叫醒伙伴；同一 PR 同一 head 同一原因只报一次。
- **排队**：每轮处理前重新读正文。依赖都已合入才合；依赖还开着就等（不叫醒）；依赖关闭没合、读不到、正文变无效就不合，记 `merge_order_blocked` 叫醒伙伴，原因不变不重复报。
- 用户说「合并」接的条目照旧按请求里的 `after` 排队。

### 巡检发现事件时

按事件类型回复用户：

| 事件 | 回复 |
|---|---|
| `auto_intake` | 一句话：自动接了哪个 PR（带链接；bot 的还是本人的，合进集成分支的写明分支）；事件里有 `reason` 时说明是重新接单 |
| `auto_intake_failed` | 自动接单出错的原因（列表请求失败，或读不到某个 PR 的标签操作者）；说明已有队列照常在处理。原因里是 403 时附上 `doctor` 的输出 |
| `auto_intake_recovered` | 一句话：自动接单恢复了 |
| `merge_order_invalid` | 哪个本人 PR（带链接）没被自动接单、原因；提醒负责它的会话在正文补好「合并顺序：」一行，或者用户直接说「合并」 |
| `merge_order_blocked` | 哪个本人 PR 卡在合并顺序上、原因（依赖关闭没合、读不到依赖、正文无效）；要用户或负责的会话改正文 |
| `merged` / `enqueued` | 一句话：哪个 PR 合入了，或者进了合并队列 |
| `dequeued` / `merge_refused` | PR 号和原因，提醒用户看 CI 或冲突 |
| `merge_retryable` | PR 号和原因（必需检查未提供 / 排队 / 进行中等可恢复拒合），说明条目留在队列里、下一轮自动重判（同 head 同原因后续不再重复叫醒） |
| `expired` / `blocked_by_dependency` / `rejected` / `closed` | PR 号和原因：这个 PR 已退回给用户，需要的话重新说「合并」 |
| `lane_frozen` | **醒目提示**：哪个仓的车道冻结了、原因是什么。原因是 `merged_on_moved_main` / `merged_on_moved_base` / `merge_parent_unverified` / `merge_result_unknown` 时，附上 PR 链接和目标分支（main 或原因里写的集成分支）最新一次 `ci.yml` 的结论；用户确认没问题后，执行 `praise-merge unfreeze <owner/repo>` |
| `lane_paused` / `lane_resumed` | 一句话说明原因。原因是 `main_checks_not_green` 时列出原因里的检查名，说明 main 转全绿后约 1 分钟内自动恢复、不用用户操作；同一项检查一直红着时，提醒用户去重跑或修。消息里有「【群播报】」段（只有之前因 main 检查没全绿暂停且暂停期间发过红灯或超时告警的恢复才有）时，用 `cindy_helper` 的 `call_tool` 调 `send_group_message` 发到群：`group_id`、`idempotency_key`、`mention_actor_ids` 照段里的值，`text` 照正文原样（不改写、不加字），`as_teammate: true`；发成功后在会话里一句话告诉用户发到了群。发失败在会话里写明错误码，**不改用用户身份发、不改发飞书**；超时或结果不明时用同一个 `idempotency_key` 重试一次。没有「【群播报】」段时按原来的说明 |
| `lane_pause_reminder` | **醒目提示**：同一提交暂停超过 30 分钟，写明哪个仓（`repo`）、暂停原因（`reason`）、从几点开始（`since`）、哪些 PR 在等（`prs`），以及消息末尾的飞书发送结果（巡检脚本已复用飞书「Mivo」机器人发给用户，伙伴不自己发飞书）。**配了 `cindy_group` 时消息里改带「【群播报】」段、没有飞书结果**：用 `cindy_helper` 的 `call_tool` 调 `send_group_message` 发到群，`group_id`、`idempotency_key`、`mention_actor_ids` 照段里的值，`text` 照正文原样（不改写、不加字），`as_teammate: true`；发成功后在会话里一句话告诉用户发到了群；发失败写明错误码，**不改用用户身份发、不改发飞书**；超时或结果不明时用同一个 `idempotency_key` 重试一次。若事件带有 `notifySessions`，对其中每个 `session` 用 Cindy 的 `send_to_session` 发一条提醒（写清仓库、暂停原因、开始时间、该 lead 对应的等待 PR），离线或投递未知回执按「合入后通知发起合并的会话」第 4 步处理 |
| `main_ci_red` / `integration_ci_red` | **醒目提示**：哪个分支变红、失败了什么、弄红它的 PR 是哪个（事件里的 `cause`；`null` 就说没查到）。飞书由巡检脚本发给弄红它的 PR 作者和集成分支负责人，消息末尾逐条写了发给了谁、发没发出去、没通知到谁：照着说一遍；没发出去或转给了用户的，写明原因和处理办法（见下一节）。伙伴自己不发飞书。**配了 `cindy_group` 时 `main_ci_red` 不发飞书，消息里带「【群播报】」段**：用 `cindy_helper` 的 `call_tool` 调 `send_group_message` 发到群，`group_id`、`idempotency_key`、`mention_actor_ids` 照段里的值，`text` 照正文原样（不改写、不加字），`as_teammate: true`；发成功后在会话里一句话告诉用户发到了群；发失败写明错误码，**不改用用户身份发、不改发飞书**；超时或结果不明时用同一个 `idempotency_key` 重试一次；段里有「没 @ 到」时一并告诉用户。`integration_ci_red` 照旧只走飞书。没有「【群播报】」段时按上面说明 |
| `integration_ci_recovered` | 一句话：哪个集成分支转绿了，在等它的 PR 会照常往下合。不发飞书 |
| `health_alert` | **醒目提示**：心跳中断或连续失败。附上 `doctor` 的输出 |

要看现状时，执行 `praise-merge status`。

### Cindy 群播报（2026-12-10 起）

用户 2026-12-10 定的原则：**所有人都要看的信息发 Cindy 群「Mivo插件开发」，个人的事发个人飞书。**

脚本模式的 Cindy 任务自己发不了群消息，所以由巡检脚本把群消息原文、目标群、幂等键、要 @ 的人写进给伙伴的消息，伙伴调 Cindy 工具发。

- **发群的事件**：`main_ci_red`（main 变红）；`lane_pause_reminder`（同一提交暂停超过 30 分钟，仅一次）；`lane_resumed`（只有之前的暂停原因是 `main_ci_not_success` 或 `main_checks_not_green`，**且这次暂停期间确实发过红灯或暂停超时告警**，才发一句「main 已转全绿，合并通道恢复」；正常合入跑完绿色 CI 的恢复不刷屏）。
- **照旧发飞书私聊**：`integration_ci_red`（分支负责人加弄红它的人，兜底转给用户），完全不变。`lane_pause_reminder` 里的 `notifySessions` 照旧由伙伴用 `send_to_session` 通知 lead。
- **配置**：`config/app.json` 加可选段（写法见 `config/app.example.json`）：`cindy_group.group_id`（必填，群的 UUID）、`name`（可选，群名）、`mentions`（可选，键是 GitHub 账号，不分大小写，值是群成员的 `actor_id` UUID）。格式不对加载时报错并写明是哪个键。不写这一段就是原来的行为：`main_ci_red` 和暂停超时发飞书，恢复不通报。
- **群播报段**（每条一段，在给伙伴的消息末尾）：

```
【群播报】发到 Cindy 群「Mivo插件开发」
group_id: <UUID>
idempotency_key: pm.main-red.<仓>.<head 前 12 位>
mention_actor_ids: ["<actor_id>"]
没 @ 到：@xxx（群成员表里没有）
正文：
~~~text
<原文>
~~~
```

- **怎么发**：`cindy_helper` 的 `call_tool`，name 为 `send_group_message`，args：`group_id`、`text`（正文原样，不改写、不加字）、`as_teammate: true`、`idempotency_key`、`mention_actor_ids`（段里是 `[]` 就传空数组或不传）。发成功后在会话里一句话告诉用户发到了群。
- **幂等键**：只含 `[a-zA-Z0-9_.:-]`，`/` 等换成 `.`，最长 160。main 变红 `pm.main-red.<仓>.<head 前 12 位>`，暂停超时 `pm.pause.<仓>.<since>`，恢复 `pm.resumed.<仓>.<这次暂停的 since>`。同一事件每次生成的键相同。
- **@ 谁**：只有 main 变红 @ 弄红它的 PR 作者（`cause.author`；机器人账号跳过），按 `mentions` 对到 `actor_id`；对不上的账号写在「没 @ 到」一行。暂停超时和恢复不 @ 人。
- **发送失败怎么办**：在会话里写明错误码告诉用户，**不改用用户身份发、不改发飞书**。超时或结果不明时，用同一个 `idempotency_key` 重试一次（键相同，不会发重）。如果是脚本叫醒伙伴（`sessions.dispatch`）本身失败，巡检脚本会把未发送的 `main_ci_red` 和 `lane_pause_reminder` 立即改走飞书兜底，并把心跳记为失败。飞书送达按事件逐条判断（兜底收件人那条发出去、或不用兜底时通知对象全发出去才算）：没送达的事件保留在状态目录 `pending-dispatch.json` 下一轮重派；送达了但带 `notifySessions` 的暂停超时也保留，只为让伙伴通知 lead，文件里记为飞书已送达，之后每轮不再发飞书、也不再进群播报，伙伴消息里会写一行「飞书上一轮已发给用户」。
- **通知配置写坏或读不到**：`cindy_group` 或 `feishu` 写坏时，主引擎（`bin/praise-merge tick`）、`close-linked-issues`、`daily-check`、`shadow-report` 都照常运行不中断（它们不用这两段；`doctor` 仍会报配置错）。巡检脚本也不吞通知：群配置坏时 `main_ci_red` 和暂停超时仍按飞书发，给伙伴的消息里写一行「Cindy 群播报没配好（原因）」，这一轮的恢复没有群播报；`feishu` 坏时合法的 `cindy_group` 群播报照发，只有要走飞书的那几条记 `config-unreadable`。

### CI 变红飞书通知（2026-11-12 起，PraiseZhu/praise-merge#48）

> 2026-12-10 起：app.json 配了 `cindy_group` 后，**main 变红改发 Cindy 群，不再发飞书**（见下一节「Cindy 群播报」）；集成分支变红仍按本节发飞书私聊，不变。没配 `cindy_group` 时本节全部照旧。

用户 2026-11-12 定：「我的集成分支 CI 变红时 给我发飞书通知；主 main 红时也给我发飞书通知」。起因：`integration/file-line-limit` 的 CI 失败后约 1.5 小时没人知道，合进它的 5 个 PR 一直卡着。

- **看哪些分支**：Mivo 的 `main`，以及在用的集成分支：Mivo 开放 PR 的目标分支，或同仓 PR 的源分支，是 `integration/*` 的。没有开放 PR 在用的集成分支不看；源仓库已删除的 fork PR（`head.repo` 为空）不算同仓。`main` 暂停、或某个集成分支上没有排队条目时也照看。车道冻结期间不看（冻结本身已醒目提示，`unfreeze` 后下一轮照常看）。
- **什么算红**：分支当前提交被 push 时跑的 `ci.yml` 已结束且结论为 `success` 或 `failure` 时，main 和集成分支都按逐项最新结果判断。最新检查已结束、结论不是 `success` / `skipped` / `neutral`，或 commit status 有 `failure` / `error`，就报红（明细第 1 页只看到 `pending`、聚合状态却是 `failure` / `error` 时也算；暂停原因文字不变）。没有明确失败时，还在跑、读不到、来源未知都不算红。若 `ci.yml` 已结束但被取消、超时或没有结论等，分支头仍报红。
- **只发一次**：同一分支同一提交只发一次 `main_ci_red` / `integration_ci_red`。换了新提交又红再发。集成分支之后转绿（同一提交重跑，或新提交）发一次 `integration_ci_recovered`；`main` 转绿照旧是 `lane_resumed`。
- **读失败**：列开放 PR 或读某个分支失败时，这一轮不发红灯，只在日志记 `ci_watch_failed`，不叫醒伙伴，队列照常处理。
- **省请求**：开了自动接单、列表又不按目标分支过滤时（线上配置），复用自动接单这一轮拉到的开放 PR 列表。分支判过绿以后，同一提交每轮只读一次分支头。

**发给谁**（2026-11-20 起，PraiseZhu/praise-merge#53）：用户 2026-11-20 定：「谁的 pr 让 main 红了飞书通知谁；谁的集成分支红了飞书通知谁」，「通报到 pr 负责人，而不是都到我这里」。起因：当天 `integration/generation-recovery` 变红只通知了用户，用户要自己查是谁的分支再转告。

- **`main` 变红**：发给弄红它的 PR 的作者。
- **集成分支变红**：发给集成分支负责人，和弄红它的 PR 的作者。同一个人只发一条。
- **弄红它的 PR**（事件里的 `cause`）：从红的分支头沿第一父提交往回找，最多 10 步、最多 20 秒。父提交在同一分支上逐项检查明确失败，或 `ci.yml` 启动失败（`startup_failure`），才继续往回。父提交逐项全绿时，即使整次 `ci.yml` 仍是 `failure`，也确认当前提交是变红的起点，不把新红灯算给已恢复的旧 PR（#57）。父提交没法确认（还在跑、被取消、超时、被跳过、没有结论、没有运行记录、读不到）、走满 10 步或超过 20 秒也停，这时正文写「最早确认变红的 PR」，并说明不一定是它弄红的。父提交确认失败、但它的提交对象读不到时，停在这个父提交上，同样写「最早确认变红的 PR」。按最新提交找人会找错：2026-11-20 那次是 #2599 合入后变红的，之后 #2612 又合进来，分支头是 #2612 的提交。
- **提交对应的 PR**：读「提交关联的 PR」（限时 8 秒），取合并提交就是这个提交的那个 PR；没有就取已合并、目标分支是这个分支的；都没有算直接推送，找提交的 GitHub 作者账号。应答不是列表按读失败处理，不当成直接推送。
- **集成分支负责人**（事件里的 `owners`）：同仓、源分支是这个集成分支、目标分支是 `main` 的开放 PR（合回 `main` 的阶段 PR）的作者；没有这种 PR 时，取目标分支是它的开放 PR 的作者。多个人都算。源分支是它、但合进别的集成分支的 PR 不算阶段 PR。
- **找飞书账号**：GitHub 账号 → 名册里的公司邮箱 → 飞书。名册读 `feishu.roster_files` 列出的本地文件（见下面「名册」）。
- **转给用户**：通知对象里有任何一个没通知到，或没查到是谁弄红的（`cause` 为 `null`，或没有 PR 且提交没有 GitHub 作者账号），另发一条给兜底收件人 `feishu.to_email`（用户），第一行写明没通知到谁、原因。没查到是谁弄红的时，集成分支负责人通知到了也照样转。人都通知到了、也查到了是谁弄红的，就不抄送用户；用户本人是通知对象时只收一条。
- **去重不变**：同一分支同一提交只发一次。同一轮红里换了新提交仍然红，再发一次，收件人照上面的规则找，不发给后合进来的 PR 的作者。
- **查不到不挡通知**：找弄红它的 PR 时读 GitHub 失败、请求卡住超时或应答异常，红灯照发，`cause` 为 `null`，飞书转给用户；日志另记一条 `ci_watch_failed`。往回找的途中读失败或超时，只是停在已经确认的提交上（找不准），不算查不到。这些请求（连同换令牌的请求）都限时，同一轮里找弄红它的 PR 合计最多 45 秒，用完以后剩下的红灯直接按查不到处理，GitHub 卡住不会把整轮巡检拖到超时。

**谁发、怎么发**（2026-11-12 用户定用飞书「Mivo」机器人，就是审查机熔断私聊用的那个）：巡检脚本 `scripts/cindy-tick.mjs` 在这一轮有红灯时直接发，不经模型。

1. 读 `config/app.json` 的 `feishu` 段：`app_id`（Mivo 机器人的应用 ID）、`keychain_service` / `keychain_account`（应用密钥所在的 Mini 钥匙串条目）、`to_email`（兜底收件人，就是用户的公司邮箱）、`roster_files`（名册文件）。
2. 读名册文件，把事件里的 GitHub 账号（`cause.author`、`owners`）对到公司邮箱。
3. 用 `security find-generic-password -a <keychain_account> -s <keychain_service> -w` 读应用密钥。和审查机熔断通知共用同一条目 `mivo-feishu-app` / `mivo-review`，不用另存。
4. 取 tenant token → 全部收件人的邮箱一次查完 open_id → 每个收件人发一条文本私聊。同一轮多个分支变红，各发各的。整个过程最多 15 秒。
5. 发送结果写进本轮结果的 `feishu` 字段，每个收件人一条：`to` 是 GitHub 账号（转给兜底收件人、且他不是通知对象时是 `null`，带 `fallback: true`），`status` 是 `sent` 或 `failed`，失败带原因码 `code`，`missed` 是这一条替谁转的，没查到是谁弄红的带 `culpritUnknown: true`。整轮都没发出去时每条红灯一条，`to` 是 `null`，`targets` 写明本该通知哪些账号。给伙伴的消息末尾每条一行。不重发：红灯事件本身已按提交去重。

正文（`src/feishu.mjs` 的 `toCiRedText`）：

```
Mivo CI 变红：integration/generation-recovery
提交：b8c674ab
失败：CI=failure
弄红它的 PR：#2599（aj0928，从提交 01930d3e 起一直红） https://github.com/xindong/mivo-canvas-plugin/pull/2599
分支负责人：aj0928
影响：合进这个分支的 PR 先不合（在用的 PR：#2613）
查看：https://github.com/xindong/mivo-canvas-plugin/actions?query=branch%3Aintegration%2Fgeneration-recovery
（合并伙伴自动通知，在这里回复没人收得到）
```

`main` 变红时没有「分支负责人」一行，影响一行写「合并通道已暂停，main 转全绿后约 1 分钟自动恢复」。转给用户的那一条，正文前多一行，例如 `没通知到 @someone（名册里没有），这条先转给你。`；没查到是谁弄红的时是 `没查到是谁弄红的，这条先转给你。`，两种同时出现就用分号连成一行。找不准时那一行写成 `最早确认变红的 PR：#N（作者）（没法确认更早的提交是绿的，不一定是它弄红的）`。

**配置**：在 Mini 的 `~/praise-merge-runtime/config/app.json` 加 `feishu` 段（写法见 `config/app.example.json`）。兜底收件人邮箱 `feishu.to_email` 只写在 Mini 上，不进仓库；仓库、日志、事件、本轮结果、给伙伴的消息里都不出现邮箱和密钥，只出现 GitHub 账号。不写 `feishu` 段就不发飞书。

**名册**（`feishu.roster_files`）：绝对路径的数组，可以不写。Mini 上写 `~/.cindy/org-rosters/xindong-org/README.md` 的绝对路径：它是审查机（PraiseZhu/Review-PR）维护的 `xindong/org` 本地副本，审查机用到名册时先 `git pull`。合并伙伴的 App 只装在 `xindong/mivo-canvas-plugin`，读 `xindong/org` 返回 404（2026-11-20 在 Mini 实测），所以不走 GitHub 接口读名册，也不用个人账号去读。不写 `roster_files`、或文件一份都读不到时，通知对象全部按「名册读不到」转给用户。名册每行的格式是 `| [@GitHub 账号](链接) | 姓名 | 公司邮箱 | 角色 |`，按账号精确匹配，不分大小写。

**原因码和处理办法**（伙伴在会话里转告）。整轮都没发出去时，每条红灯记一条、没有收件人，消息里写「本该通知 @账号」：

| 原因码 | 意思 | 怎么办 |
|---|---|---|
| `not-configured` | `app.json` 没有 `feishu` 段 | 按上面的「配置」加上 |
| `config-unreadable` | `app.json` 读不到或格式不对 | 检查 Mini 上的配置文件 |
| `no-credential` | 钥匙串里读不到应用密钥 | 按 Review-PR `mivo/README.md`「飞书凭证」在 Mini 上存一次 |
| `token-<code>` / `lookup-<code>` | 飞书接口返回错误 | 把原因码告诉用户；常见是应用权限没开 |
| `timeout` / `network` | 超时或网络错误 | 下一次变红会再发；一直这样就查 Mini 的网络 |

某个人没通知到时（结果的 `missed`，消息里写成「没通知到 @账号（原因）」），或没查到是谁弄红的（消息里写「没查到是谁弄红的」，看当天日志里的 `ci_watch_failed` 找原因），这一条已转给用户：

| 原因 | 意思 | 怎么办 |
|---|---|---|
| 机器人账号（`bot`） | PR 作者是 `praise-qa[bot]` 这类机器人 | 正常，由用户处理 |
| 名册里没有（`not-in-roster`） | 这个 GitHub 账号不在名册里，或那一行没有邮箱 | 请对方在 `xindong/org` 名册补一行 |
| 名册读不到（`roster-unavailable`） | `roster_files` 没配，或文件都读不到 | 检查 Mini 上的 `app.json` 和名册副本是否还在 |
| 名册里的邮箱飞书查不到（`feishu-user-not-found`） | 邮箱在飞书查不到人 | 核对名册里的邮箱；兜底收件人自己查不到时核对 `feishu.to_email` |
| 飞书没发出去（`send-<code>`、`timeout`、`network`） | 飞书拒收或没连上 | 把原因码告诉用户；常见是机器人的可用范围不包含这个人 |

### main 提前判红、叫醒 BUILD、nightly 只通知与 main-fix 放行（2026-12-13 起，PraiseZhu/praise-merge#80）

- **提前判红**：main 上主检查工作流还在跑（`status !== 'completed'`）时，引擎按运行号和尝试号读取该次尝试的作业列表（`GET /repos/{repo}/actions/runs/{id}/attempts/{n}/jobs`）；任一作业结论为 `failure`、`timed_out` 或 `startup_failure` 时，本轮立即产出 `main_ci_red`（附带运行号、尝试号、运行链接、工作流名、失败作业名）并暂停车道，不等整轮运行结束。没有失败作业时仍只暂停、不产出 `main_ci_red`。同一提交同一尝试只报一次；重跑新尝试若再次失败会再报。
- **群播报软封提示**：配了 `cindy_group` 时，`main_ci_red` 群播报首行固定为「main 的检查红了，合并伙伴已暂停自动合并。请大家先别手动合并 PR，原因稍后在这条下面补上，转绿后会再通知。」，其后接原因、弄红它的 PR 与链接，照常 `@` 弄红它的作者。
- **叫醒 BUILD**：在运行机 `config/app.json` 增加可选段 `build_notify`（写法见 `config/app.example.json`；不写则保持原行为，仓库里不写私有仓名、会话 ID 或本机路径）：
  - `session`：BUILD 会话地址。`main_ci_red`、`main_nightly_red` 和带 `alerted` 的 main `lane_resumed` 出现时，巡检脚本直接调 `sessions.dispatch` 叫醒 BUILD，与叫醒合并伙伴是两次独立调用，一边失败不影响另一边。同一「运行号 + 尝试号」在状态目录 `build-notify-sent.json` 去重，只发一次。没配 `build_notify.session` 时不发、不报错。
  - 变红消息首行为 `[事故] Mivo main 变红 <8 位提交号>`（nightly 为 `[事故] Mivo nightly 变红 <8 位提交号>`），包含运行链接、工作流名、失败作业名、运行号与尝试号、最后一次绿的提交号、之间合入的 PR 号与 `来源：合并伙伴`；转绿首行为 `[事故] Mivo main 已转绿 <8 位提交号>`，第二行为 `运行号：<运行号> 尝试：<尝试号>`。
- **nightly 只通知、不暂停**：配了 `build_notify.nightly_workflow`（如 `plugin-nightly.yml`）时，每轮查 main 上最新一轮 nightly；失败时产出 `main_nightly_red` 并只叫醒 BUILD（不发群、不发飞书、不叫醒伙伴、不暂停车道），同一轮里满足条件的 PR 照常合并。
- **`main-fix` 放行**：配了 `build_notify.main_fix_label`（如 `main-fix`）和 `build_notify.main_fix_actors`（如 `["praisebuild[bot]"]`）时，车道**仅在因 main 变红暂停期间**放行指向 `main`、带有该标签且最近一次 `labeled` 事件操作者在名单里的 PR。放行只跳过「main 红暂停」这一条，其余全部门禁、写前复核和合并后父提交核对照旧；无标签或名单外账号打标签的 PR 仍不处理；`main_not_checked`、CI 仍在跑无失败作业或车道冻结等其他暂停/阻断状态下不放行。
- **回放演练命令**：在 Cindy script 调度环境（`CINDY_SCRIPT_PROTOCOL=1`）下执行：

  ```sh
  node scripts/cindy-tick.mjs --replay-red <运行号> --attempt <n> [--repo <owner/repo>] [--config <配置目录>]
  ```

  只读取该次尝试的运行与作业信息并按约定的事故消息格式叫醒 BUILD 1 次；不发群、不发飞书、不叫醒伙伴，也不改写 `lanes.json` 等任何车道或队列状态文件。

### 合入后通知发起合并的会话（2026-11-07 起）

`merged` 事件除了告诉用户，还要通知发起这次合并的会话：「批准执行」的 lead 收到通知才会派下一批（用户 2026-11-07 定）。合并请求或通知登记里的 `notify_session` 就是这个会话的地址（`<deviceId>::<会话 id>`），伙伴把它们原样存在 `requests/` 下。自动接单合入的本人 PR 没有合并请求，地址来自 lead 发的通知登记（2026-11-08 起，PraiseZhu/praise-merge#40）。对每条 `merged` 事件按顺序做：

1. 补关 PR 声明要关闭的 issue：`node scripts/close-linked-issues.mjs <owner/repo> <号>`（在运行目录 `~/praise-merge-runtime` 下跑，读那里的 `config/app.json`，用合并伙伴的 App 身份，不用个人 `gh` 登录；2026-11-21 起，#55）。Mivo 仓合并后 GitHub 不会按「Closes」自动关 issue（2026-11-07：#1949 合入后 #1464 一直开着），所以由伙伴补关；留言和关闭在 GitHub 上显示为 `praise-merge[bot]`。先关再通知：lead 收到通知后按 issue 是否关闭判断子 issue 做完没有、放不放行下一批。输出里 `closed` 非空时，在给用户的回复里写一句关了哪些 issue；`failed` 非空或退出码不是 0 时，列出 issue 号和错误，请用户手动关。
2. 查通知地址，把 `<owner/repo>` `<号>` 换成事件里的 `repo` 和 `pr`：

   ```sh
   node -e 'const fs=require("fs"),p=require("path");const d=p.join(process.env.PRAISE_MERGE_STATE||p.join(require("os").homedir(),".local/state/praise-merge"),"requests");const [r,n]=process.argv.slice(1);const files=fs.existsSync(d)?fs.readdirSync(d).filter(f=>f.endsWith(".json")).map(f=>p.join(d,f)).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs):[];for(const f of files){let q;try{q=JSON.parse(fs.readFileSync(f,"utf8"))}catch{continue}if((q.prs||[]).some(x=>String(x.repo).toLowerCase()===String(r).toLowerCase()&&Number(x.number)===Number(n))){if(q.notify_session)console.log(q.notify_session);break}}' <owner/repo> <号>
   ```

   只看最新一份包含这个 PR 的请求或登记：它带 `notify_session` 就输出，不带就输出为空（不通知），不回退去用更旧请求里的地址。
3. 有地址就用 Cindy 的 `send_to_session` 发给它（`target_session_id` 填这个地址），正文只有一行：`praise-merge 已合并 <owner/repo>#<号>`。
4. 回执是 `REMOTE_DEVICE_OFFLINE` / `REMOTE_DISABLED` / `REMOTE_UNAVAILABLE`：给用户的回复里加一句「没通知到发起合并的会话，请在那个会话里说『继续』」。`DELIVERY_UNKNOWN`：先用 `get_chat_history` 查对方收到没有，确认没收到再重发一次。

## 影子模式与真实合并

现状：2026-11-07 起 `shadow` 为 `false`（PraiseZhu 定），「影子对账日报」例行任务已暂停。

`config/app.json` 里 `"shadow": true` 是影子模式：照常判断，但只记录 `would_merge`、`would_update_branch`、`would_enqueue`，不发任何写请求。

打开真实合并之前，以下三件事都要先满足：
1. 影子运行满 7 天。
2. 每条 `would_*` 都和人工合并的结果一致，并且没有出现过「本来会合并」但实际不该合的 PR。
3. App 在 Mivo main 的 `main-merge-allowlist` 豁免名单和分支保护推送名单里（2026-11-06 已加）。Mivo 不开合并队列，App 直接合并，见 README「Mivo 车道」。

打开方法：把 `config/app.json` 的 `shadow` 改成 `false`，下一轮就生效。改回 `true` 就立刻回到影子模式。

## 停止与回滚

- **全停**：`touch ~/.local/state/praise-merge/DISABLED`。下一轮起不发任何请求，配置坏了也照样有效。删掉这个文件即可恢复。
- **只停合并、保留判断**：把 `shadow` 改回 `true`。
- **停巡检**：在 Cindy 定时任务里暂停脚本调度 `12fe125a`（`scripts/cindy-tick.mjs`）。
- **轮换私钥**：在 GitHub App 设置里生成新私钥，替换 Mini 上的 pem 文件（权限 600），跑一次 `doctor`，然后删掉旧私钥。

## 看日志

```sh
tail -n 50 ~/.local/state/praise-merge/logs/events-$(date +%F).jsonl
node ~/praise-merge-runtime/bin/praise-merge status
```

## 已知限制

- 脚本调度彻底停了时，没有一轮能去发告警。这时要看 Cindy 定时任务列表里调度 `12fe125a` 的运行记录。
- `mergeable_state` / `mergeStateStatus` 是按 App 自己的身份读的。影子期间要和 PraiseZhu 看到的值对一遍，见总 issue「上线后验证」。
