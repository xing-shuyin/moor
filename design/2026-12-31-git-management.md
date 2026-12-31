# Git 管理升级（参考 Orca 的 hosted review 工作流）

- 日期：2026-12-31
- 状态：已实现
- 涉及层：protocol / server / web / docs

## 1. 背景与目标

现状（`modules/scm` + `features/scm`）：只能看分支/ahead-behind、暂存/取消暂存、提交、diff、30 条历史、切换/新建分支、stash、merge/rebase 冲突处理。参考 Orca 的 GitHub 工作流（https://orca.dev/docs/review/github），把本项目 Git 管理升级成「一个入口做完本地版本控制 + 托管评审 + CI + 议题」：

1. **本地 Git 更像专业客户端**：分支上下文行常驻；分支清单带上游/领先落后/最近提交；删除/重命名分支；amend 提交；撤销上次提交（保留更改）；revert / cherry-pick；push `--force-with-lease`；pull `--rebase`；冲突「两者都保留」；文件级 +/- 行数；历史按文件过滤；提交详情带文件级 diff；stash 内容预览。
2. **diff 查看器**：统一/并排、忽略空白、上下文行数、按块 stage/unstage/discard、文件「已查看」标记（行内置灰）。
3. **托管评审（GitHub）**：工作区自动关联远端仓库；当前分支的 PR 状态常驻在分支行（open / draft / merged / closed + checks 汇总）；PR 列表（open/closed/all、按分支过滤）；PR 详情（状态条 + 概览 / 对话 / 检查 / 文件四个子页）；提交评审（Comment / Approve / Request changes）；合并（merge / squash / rebase、删除分支、自动合并/合并队列）；关闭 / 重开 / 标记 ready；评论（对话评论 + 行内评审线程回复）与 GitHub 八种表情反应；checks 列表与失败日志内联查看。
4. **议题**：列表（状态过滤 + 搜索）、详情（正文 + 评论流）、评论、关闭/重开、标签增删、从议题创建分支。
5. **连接与降级**：复用工作区执行后端（本地 bash / SSH 远端）跑 `gh` CLI；没有 `gh`、未登录、非 GitHub 远端时展示明确原因与操作指引，不阻塞本地 Git 功能。

## 2. 不做什么（范围边界）

- 不做 GitLab / Bitbucket / Azure DevOps 提供者（本仓库只有 GitHub 使用场景；协议结构留出 provider 字段但不实现）。
- 不做 GitHub Projects 看板拖拽、stacked PR、GitLab 子流水线、merge queue 底层 GraphQL `enqueuePullRequest`。
- 不做内置浏览器标签；「在浏览器打开」用 `window.open` 打开外部地址。
- 不改 `packages/engine`（八端口不变，不加 Git 工具插件），不改审批策略。
- 不做行级（单行）暂存——块级已经够用，避免在服务端实现补丁行号重算。

## 3. 方案

### 3.1 协议（`packages/protocol/src/index.ts`）

- 扩展 `ScmStatus`：`detached`、`headHash`、`headSubject`、`headDate`、`stagedCount`、`unstagedCount`、`conflictCount`（由服务端一次算好，前端不再重复统计）。
- 扩展 `ScmFileChange`：`additions` / `deletions`（`git diff --numstat`，未跟踪文件按行数估算，二进制为空）。
- 新增 `ScmBranchInfo`（`name / current / remote / upstream / ahead / behind / hash / subject / date`）、`ScmStashDiff`。
- 输入：`ScmCommitInput` 增加 `amend?`；`ScmSyncInput` 增加 `force?`（`--force-with-lease`）；新增 `ScmPullInput`（`rebase?`）、`ScmBranchDeleteInput`、`ScmBranchRenameInput`、`ScmCommitRefInput`、`ScmLogQuery` 查询参数（`path` 过滤用）、`ScmResolveInput` 增加 `"both"`。
- GitHub：`GitHubStatus`（`available / reason / code / ghVersion / login / host / repo`）、`GitHubRepoInfo`、`GitHubPull`、`GitHubPullDetail`（含 `checks / reviews / threads / comments / commits / files / autoMerge / viewerReview / actions`）、`GitHubCheck`、`GitHubReview`、`GitHubComment`、`GitHubCheckLog`、`GitHubIssue`、`GitHubIssueDetail`、`GitHubActionResult`。
- GitHub 输入：`GitHubCreatePullInput`、`GitHubPullRefInput`、`GitHubPullMergeInput`、`GitHubPullReviewInput`、`GitHubPrCommentInput`、`GitHubThreadReplyInput`、`GitHubReactionInput`、`GitHubIssueListQuery`（query）、`GitHubIssueRefInput`、`GitHubIssueCommentInput`、`GitHubIssueStateInput`、`GitHubIssueLabelsInput`、`GitHubIssueCreateInput`、`GitHubBranchFromIssueInput`、`GitHubCheckLogInput`。

### 3.2 服务端

- `modules/scm/service.ts`（仍通过 `WorkspaceService.getBackend`，本地 / SSH 同一套）：
  - `status` 额外返回 HEAD 信息、`branchInfo` 用的 numstat、detached 判定。
  - 新增：`branchInfo()`、`deleteBranch()`、`renameBranch()`、`amend`（`commit(msg, {amend})`）、`undoLastCommit()`（`reset --soft HEAD~1`）、`revert()`、`cherryPick()`、`stashShow()`、`continueOperation()` / `skipOperation()` / `abortOperation()`（统一覆盖 merge / rebase / cherry-pick / revert）。
  - 注意：`git for-each-ref --format` 必须用 `%1f` 十六进制转义（`git log --pretty` 的 `%x1f` 在 for-each-ref 里不生效，会让命令失败返回空列表）。
  - `diff()` 支持 `staged / context / ignoreWhitespace`；`log()` 支持 `path` 过滤；`push()` 支持 `force`；`pull()` 支持 `rebase`。
  - `resolveConflict()` 增加 `both`：`git merge-file --union` 合并 `:1:`（base）/`:2:`（ours）/`:3:`（theirs）三段，再 `git add`。
- `modules/github/`（新模块，组合根 `start-app.ts` 注入 `GitHubService(workspaces)`）：
  - 所有命令经工作区执行后端执行：`GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 gh …`，cwd 即工作区根（本地 bash / SSH 远端一致）。
  - `status()`：`git remote get-url <remote>` → `parseGitRemote`（https / ssh / scp-like）→ `gh --version` / `gh auth status` / `gh api user` / `gh repo view --json`。失败映射为稳定 `code`：`no_repo / no_remote / unsupported_host / gh_missing / gh_not_authed / gh_error`，`message` 是可直接展示的中文原因 + 修复指引。
  - PR：`listPulls`（`gh pr list --json`，可按 `head` / `state` / `search`）、`pull`（`gh pr view --json` + GraphQL `reviewThreads` / `comments` 取 node id 与 reactionGroups）、`createPull`、`closePull`、`reopenPull`、`markPullReady`、`mergePull`（merge/squash/rebase + `--auto` + `--delete-branch`）、`disableAutoMerge`（GraphQL 取消自动合并）、`submitReview`、`commentPull`、`replyThread`（REST replies）、`setReaction`（GraphQL add/removeReaction，按 `viewerHasReacted` 切换）。
  - 检查：`listChecks`（`gh pr checks --json`，注意失败/等待时退出码非 0，不能当致命错误）、`checkLog`（从 `detailsUrl` 解析 `runId/jobId` → `gh run view --job … --log`，非 Actions 检查回退为提示 + 链接）。
  - 议题：`listIssues`、`issue`、`commentIssue`、`setIssueState`、`editIssueLabels`、`createIssue`、`branchFromIssue`（`git checkout -b issue-<n>-<slug>`）。
  - 纯映射函数导出（`parseGitRemote` / `mapPullSummary` / `mapPullDetail` / `mapChecks` / `summarizeCheckRollup` / `parseActionsUrl` / `mapIssue` / `mapReviewThreads` / `describeGhFailure`），单测覆盖。
  - **安全**：所有参数 `shellQuote`；PR/issue 编号 `^[0-9]+$`、评论 id `^[A-Za-z0-9_+/=-]+$`（GraphQL node id）或数字；JSON body 走 base64 管道 `--input -`，绝不拼进命令行；分支名复用 `assertRefName`。
- `modules/github/routes.ts`：`/api/workspaces/:wid/github/*`（status / repo / pulls / pulls/:n / merge / review / comments / reactions / checks / checks/log / issues* ）。全部走 `handle()` 统一错误体。

### 3.3 前端（`apps/web/src/features/scm/`）

- 拆分 `ScmView`（931 行单体）为：`ScmView.tsx`（弹窗壳 + 状态与同步 + 标签切换）、`ChangesTab.tsx`、`HistoryTab.tsx`、`BranchesTab.tsx`、`ReviewTab.tsx`、`IssuesTab.tsx`、`DiffView.tsx`、`BranchContextBar.tsx`、`git-utils.ts`（纯函数：状态标签/统计/PR 状态派生/相对时间/行数格式化）、`diff-utils.ts`（保留并扩展：忽略空白、上下文裁剪、hunk 计数）。
- 右侧 `RightGitPanel`：分支上下文 + PR 徽标（当前分支 PR 状态 + 一键打开评审标签）、提交框保留、文件列表显示 +/- 行数、冲突时给「去解决」入口。
- 复用现有 `Modal` / `Dropdown` / `Icon` / `api`；不新增基础组件（`Dropdown` 用于分支选择与 PR 操作菜单）。
- 新样式放 `styles/54-git.css`（`styles.css` 末尾按顺序 `@import`），只用主题 token。
- 图标：复用 `Icon.tsx` 现有语义名（`git` / `globe` / `eye` / `trash` / `external` / `clock` / `file` / `chat` / `edit` / `undo` / `rotate-ccw` / `upload` / `download` / `more` / `refresh` 等），本轮没有新增图标映射；表情反应用 emoji 文本而不是图标库。

## 4. 备选方案与取舍

- **直接调用 GitHub REST（node fetch + PAT）vs `gh` CLI**：选 `gh`——与项目已有 `gh pr create`（自动模式 `autoPush`）一致，凭证由用户本机 `gh auth login` 管理，不新增密钥存储；且经工作区执行后端可直接在 SSH 主机上跑（远端仓库权限与远端一致）。
- **把 Git 能力做成引擎工具给模型用**：不做。用户要的是管理界面；模型本来就能 `bash` 里调 git（审批策略已覆盖危险命令）。
- **行级暂存**：不做，块级 + 整文件覆盖 95% 场景，行级需要在服务端重算补丁 hunk 头。
- **GraphQL 单查询取全部 PR 详情**：保留 `gh pr view --json` 取元数据/状态（字段稳定、CLI 负责计算 `mergeable/mergeStateStatus/reviewDecision`），只用 GraphQL 补 CLI 不提供的 review 线程与 reactionGroups。

## 5. 风险与边界情况

- `gh` 不存在 / 未登录 / 非 GitHub 远端：`status` 返回 `available:false` + 原因；前端「评审」「议题」页显示连接指引，本地 Git 页不受影响。
- `gh pr checks` 在失败/等待时退出码非 0：只解析 stdout，非 JSON 才报错。
- `gh` 输出非 JSON（如警告混入 stdout）：先尝试解析整体，失败时取首个 `[`/`{` 起始位置解析。
- 大 diff / 大日志：沿用 `MAX_DIFF_CHARS` 截断；检查日志截断 200k 字符并标注。
- 追加式落盘：不新增持久化数据，全部实时查询。
- Windows：`base64 -d` 与 git bash 一致（`applyHunk` 已是同一写法）；路径参数统一 `assertSafePath`。

## 6. 验证计划

- `npm run typecheck` / `npm run test` / `npm run build`。
- 新增单测：`apps/server/src/modules/scm/service.test.ts`（分支管理、amend、撤销、revert/cherry-pick、stash show、both 冲突、numstat、历史 path 过滤）+ `apps/server/src/modules/github/service.test.ts`（远端解析、PR/检查/议题映射、gh 失败映射、命令编排与 body 传输、needs 注入的假 backend）。
- 前端单测：`features/scm/git-utils.test.ts`（PR 状态/检查汇总派生、状态文案）、`features/scm/diff-utils.test.ts`（忽略空白、上下文裁剪）。
- 临时数据一律 `os.tmpdir()` + `afterEach` 清理。

## 7. 实施记录

已实现，与设计的偏差 / 补充：

- 协议：没有加 `ScmTagEntry`（本轮不做标签管理），新增 `ScmStashDiff` 代替；`GitHubPullDetail.mergeMethods` 由仓库能力的 `mergeCommitAllowed` / `squashMergeAllowed` / `rebaseMergeAllowed` 在服务端算好下发。
- 服务端：`GitHubService.status` 加 20 秒连接缓存（`?refresh=1` 强制重探），避免每个 PR/议题请求都重跑 4 个 gh 探测；`pullForBranch` 路由返回 `{ pull }`（`handle()` 会把裸 `null` 结果换成 `{ ok: true }`）；`setReaction` 在 REST 短名（`+1` / `heart`）与 GraphQL 枚举（`THUMBS_UP` / `HEART`）之间互转；`gh pr checks` 在失败/等待时退出码非 0，只认 stdout。
- 前端：`ScmView` 从 931 行单体拆成 `ScmView` + 5 个标签组件 + `DiffView` + `git-utils`；「已查看」做成行内标记 + 置灰（不做自动折叠，因为 diff 是单文件视图）；Pull `--rebase` 与 `--force-with-lease` 收进下拉菜单而不是独立按钮；`ReviewTab` 的所有 hook 必须在 `!available` 早返回之前（否则连接状态变化会触发 hook 数量变化）。
- 未做（同 §2）：GitHub 议题时间线（Activity 用「正文 + 评论流 + 状态/标签」近似）、stacked PR、Projects 看板、GitLab / Bitbucket。
- **迭代（2026-12-31 二轮）**：右侧 Git 栏不再是最初的紧凑面板，而是完整的 `ScmWorkbench`（五标签全部内联）；`ScmView` 退化为只把同一个工作台装进 `Modal`（放大 = 换画布，不是换功能），「放大/收起」按钮在手机端隐藏。为此把 `.scm-workbench` 设为容器查询容器：宽度 ≥700px 两栏、窄于此单列；侧栏像终端一样在 Git 标签自动加宽（`git-active`，用户拖动过的宽度仍优先）；同步修掉两处真实布局问题——`.files-body`/`.files-preview` 从未有 CSS（旧版两栏其实一直没生效）、移动端 `.modal` 半透明导致弹窗透出下层内容。
- 二轮修正：diff 工具条的上下文行数从原生 `<select>` 换成 `Dropdown` chip（`scm-context-select`）——移动端全局 `select { font-size: 16px }` 规则会把 24px 高的下拉文字裁成一半，`max-width:108px` 又会截断「上下文 3 行」；「忽略空白」改成 `white-space: nowrap` 的 chip 标签，diff 工具条选项包在 `.scm-diff-options` 里整体换行。
- 三轮修正：①**GraphQL 查询拼接 bug**——三条查询数组用 `.join("")` 把 `viewerPermission` 与 `mergeCommitAllowed` 粘成一个字段名，GitHub 直接报 `Field 'viewerPermissionmergeCommitAllowed' doesn't exist`，UI 于是永远显示「未连接」（即使 gh 已登录）；改为 `.join(" ")` 并加回归断言（真实仓库上已验证三条查询都能被 GitHub 解析）。②**一键登录**：`startLogin`/`pollLogin` 实现 GitHub OAuth 设备流（gh 公开 client id，device_code 仅存服务端内存、会话单次使用），token 经 stdin 交给 `gh auth login --with-token`，不落盘不出现在命令行；`ReviewTab` 的 `GitHubConnectPanel` 展示验证码/授权页并自动轮询，连接成功后自动重探测。③**gh 缺失指引**：`detectPlatform` + `ghInstallCommand` 在状态里给出当前主机平台的安装命令供复制；`gh_error`（例如令牌权限/过期）也提供「重新登录 GitHub」走同一设备流。
- 四轮修正（手机端详情空间）：评审 / 议题在窄容器里不再「列表在上 46% + 详情在下」上下分屏（手机上详情只剩两三百像素）。改为像文件管理器那样**分页**：`.files-body.git-paged` 在 `@container (max-width:700px)` 下把列表列与详情列轮流占满，靠 `has-selection` 类切换（有选中项 → 只显示详情；无选中项 → 只显示列表），详情头加返回按钮 `GitDetailBack`（宽屏 `display:none`，只在窄容器出现）；切走时列表是 `display:none`，会丢滚动位置，所以两个标签各记一个 `listScrollRef`，返回时还原；容器变窄时仍会从「分支上下文条 → 切换」打开新建 PR 编辑器，所以 `initialComposerOpen` 会顺带清空选中项（composer 在列表列里）。同时重做了详情头：原来的 `git-pr-head` + `git-pr-status-strip` 两行挤在一起（`#1288` 会被压成 `#128` / `8` 两行、按钮和 `⋯` 各自换行），现在是 `git-detail-head` = 标题行（返回 / `#编号` chip / 可折两行的标题 / 状态徽标 / GitHub + `⋯`）+ 元信息行（作者头像+名字 / `来源分支 → 目标分支` chip / `+N -M 文件数` / 评审与检查徽标 / 阻塞原因），`.git-detail-back` 宽屏隐藏。
- 验证：`npm run typecheck` 0 错误；`npm run build` 通过；`npm run test:it` 20/20 通过；新增单测 `scm/service.test.ts`（+4 例）、`github/service.test.ts`（20 例）、`features/scm/{diff-utils,git-utils}.test.ts`、`ReviewTab.test.tsx` 全部通过。
