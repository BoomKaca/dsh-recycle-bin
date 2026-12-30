# Changelog

All notable changes to **Recycle bin / 回收站** are documented here.

The project follows [Semantic Versioning 2.0.0](https://semver.org/) and the format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [1.0.7] - 2026-12-31

### 文档 / Documentation

- 将中英致谢压缩为 3 条简短说明，并移动到许可证章节之前；仅保留实际参考项的名称、维护者、许可证与官方链接，明确未复制或改编第三方代码、素材，因此无需单独的第三方许可文件。
  Condensed the Chinese and English acknowledgements into three short bullets placed immediately before the license section. They name only the references actually used, with maintainers, licenses, and official links, and clarify that no third-party code or assets were copied or adapted, so no separate third-party license file is required.

### 测试 / Tests

- 本次仅调整文档与版本元数据；`npm run check` 通过，41 项隔离回归测试全部通过。
  This release changes documentation and version metadata only. `npm run check` passes and all 41 isolated regression tests pass.

## [1.0.6] - 2026-12-31

### 文档 / Documentation

- **第三方引用与致谢**：中英 README 新增致谢段，列明 DeepSeek Harness（DSH）公共扩展点与官方文档、shields.io 动态徽章、Keep a Changelog 与 Semantic Versioning 的维护者、来源、许可证、使用方式；明确本项目未复制或打包第三方代码、素材、图标或数据。
  **Third-party references and acknowledgements**: both READMEs now include an acknowledgements section listing the maintainers, sources, licenses, and usage of DeepSeek Harness public extension points and official documentation, the shields.io badge service, Keep a Changelog, and Semantic Versioning. The notice also states that no third-party code, assets, icons, or data are copied or bundled.

### 测试 / Tests

- 本次仅更新文档和版本元数据；`npm run check` 通过，41 项隔离回归测试全部通过。
  This release changes documentation and version metadata only. `npm run check` passes and all 41 isolated regression tests pass.

## [1.0.5] - 2026-12-31

### 变更 / Changed

- **许可证**：项目采用 MIT License。新增 `LICENSE`，`package.json` 与中英 README 同步，README 顶部加入 MIT 徽章。
  **License**: the project is now licensed under the MIT License. Added `LICENSE`, synchronized `package.json` and both READMEs, and added the MIT badge.
- **文档与反馈**：中英 README 新增常见问题、3 步快速上手、参与反馈、AI 辅助声明；新增 Bug/功能建议表单、PR 模板、贡献指南与 `.editorconfig`。
  **Documentation and feedback**: both READMEs now include an FAQ, a three-step quick start, feedback guidance, and an AI-assistance statement. Added bug and feature-request forms, a PR template, a contributing guide, and `.editorconfig`.
- **合成数据界面截图**：新增主面板、移入预览、恢复/删除三张实机截图；截图仅保留插件界面，路径行替换为 `[合成路径已隐藏]` 占位，并清除了图片元数据。
  **Synthetic UI screenshots**: added real screenshots for the overview, move preview, and restore/delete views. They show only the plugin interface, replace path lines with the `[合成路径已隐藏]` placeholder, and contain no image metadata.
- **核心模块注释**：8 个核心源文件补充模块职责、输入输出、关键不变量与安全约束文件头，补充导出 JSDoc 和关键逻辑的“为什么”注释；不改变运行行为。
  **Core module documentation**: added module headers covering responsibility, inputs/outputs, invariants, and security constraints to eight core source files, along with exported JSDoc and focused rationale comments. Runtime behavior is unchanged.
- **账号与公开信息统一**：包名统一为 `@boomkaca/dsh-recycle-bin`，作者、仓库地址和 GitHub 链接统一指向 `BoomKaca`；全部 Git 提交、标签与发布使用 GitHub 私密邮箱 `101821782+BoomKaca@users.noreply.github.com`，历史中不保留个人邮箱或旧账号身份。
  **Unified account and public metadata**: the package is renamed to `@boomkaca/dsh-recycle-bin`, and the author, repository URLs, and GitHub links point to `BoomKaca`. Every Git commit, tag, and release uses the GitHub private address `101821782+BoomKaca@users.noreply.github.com`; the history keeps no personal email address or previous account identity.

### 测试 / Tests

- 41 项隔离回归测试全部通过；`npm run check` 通过。本版本仅调整许可证、文档、截图与注释，不改变运行行为。
  All 41 isolated regression tests and `npm run check` pass. This release changes only the license, documentation, screenshots, and code comments; runtime behavior is unchanged.

## [1.0.4] - 2026-12-30

### 修复 / Fixed

- **文件系统边界**：删除和揭示位置前重新解析真实路径，并逐级拒绝符号链接或 Windows 目录联接；扫描阶段同样过滤经过联接点或解析到工作区外的候选，防止看似位于工作区内的路径实际指向外部文件。
  **Filesystem boundary**: re-resolves real paths before deletion or reveal and rejects symlinks or Windows directory junctions at every component. Discovery also drops candidates routed through junctions or resolving outside the workspace, preventing an in-workspace-looking path from targeting an external file.
- **恢复与崩溃恢复**：恢复中断后重启会补齐缺失成员并完成工作区归属、归档、置顶和界面发布；部分失败会保留快照供再次恢复，且不会覆盖已存在的对话。移入流程在无法确认成员状态时不再误删快照。
  **Restore and crash recovery**: after an interrupted restore, startup recreates missing members and completes workspace membership, archive, pin, and UI publication. Partial failure keeps the snapshot for another attempt and never overwrites existing conversations. An interrupted move no longer discards its snapshot when member existence cannot be verified.
- **确认后变化**：永久删除令牌绑定确认时的选择集与空目录裁剪选项，选择变化后必须重新确认。预览后新增子对话、追加事件或开始运行会取消移入，避免删除未出现在确认预览中的内容。
  **Changes after confirmation**: permanent-deletion tokens are bound to the confirmed selection and empty-directory pruning option, so a changed selection must be confirmed again. New child sessions, new events, or a started turn after preview cancel the move and prevent deleting content not shown in the confirmation.
- **写入证据**：只有带成功结果的写入工具调用才产生默认候选；失败、被拒绝或没有结果记录的写入，以及名称相近的非写入工具（如 `create_note`），不会让已有文件被默认选中。
  **Write evidence**: only write-tool calls with a successful result produce default candidates. Failed, rejected, or unresolved writes, and similarly named non-writing tools such as `create_note`, no longer cause existing files to be selected by default.
- **重试与选项**：失败重试继续遵守其他回收站条目的共享路径保护；`pruneEmptyDirs: false` 在立即删除和重试时均被遵守，不再强制裁剪空目录。
  **Retry and options**: retrying a failed cleanup now honors shared-path protection from other recycle-bin entries. `pruneEmptyDirs: false` is honored by immediate deletion and retries instead of forcing empty-directory pruning.
- **Windows 大小写**：排除目录和候选去重按 Windows 不区分大小写处理，路径长度比较也使用同一规则。
  **Windows case handling**: excluded folders and candidate deduplication are case-insensitive on Windows, and path-prefix comparisons use the same rule.

### 安全 / Security

- **持久化损坏**：无法解析的 `state.json` 或 `meta.json` 会改名保留并记录提示，不阻塞插件启动，也不会删除原始对话、文件或快照；损坏的恢复快照会被安全跳过。
  **Corrupt persistence**: unreadable `state.json` or `meta.json` files are renamed aside with a warning instead of blocking startup, and original conversations, files, and snapshots are not deleted. A corrupt restore snapshot is skipped safely.
- **CI 供应链**：GitHub Actions 固定到官方操作的提交 SHA，并关闭检出步骤的持久凭证。
  **CI supply chain**: GitHub Actions are pinned to commit SHAs of the official actions, with persisted checkout credentials disabled.

### 测试 / Tests

- 回归测试增加到 41 项，新增联接点越界、恢复与移入中断续传、损坏持久化文件、确认计划变化、预览后会话变化、失败写入过滤、Windows 大小写、共享路径重试保护以及目录裁剪选项等覆盖；在 Windows 上全部通过。
  Regression tests increased to 41, adding junction escapes, interrupted move/restore continuation, corrupt persistence, confirmation-plan changes, post-preview session changes, failed-write filtering, Windows casing, shared-path retry protection, and directory-pruning options. All pass on Windows.

## [1.0.3] - 2026-12-29

### 变更 / Changed

- 提高分割线可见性：结构性分割线与中性控件轮廓改为 1px，并使用当前主题文字色混出的细线颜色；白底更清楚，深色主题同样保持适中对比。
  Improved divider visibility with true 1px structural lines and neutral control outlines tinted from the current theme's primary text color. They are clearer on white surfaces while remaining balanced in dark mode.
- 主要操作按钮统一到 36px 高、14px 字号，小按钮保持 28px 高、12px 字号；中性按钮文字改用主文字色，关闭按钮保留 32px 例外。
  Aligned primary action buttons to 36px height and 14px text, with compact buttons at 28px and 12px. Neutral button text now uses the primary label color; the close button keeps its 32px exception.
- 评估后保留带主题强调色的浏览器原生复选框；它在浅色、深色和右侧栏中显示清楚，避免替换自绘控件带来的键盘与可访问性风险。
  Kept native theme-accented checkboxes after review. They remain clear in light, dark, and right-rail layouts without introducing extra keyboard or accessibility risk from a custom control.

## [1.0.2] - 2026-12-29

### 变更 / Changed

- 统一中英文界面用词：文件状态改为“未修改”“有变化”“已不存在”“无法删除”，并在悬停提示中说明比较对象和不能删除的原因。
  Unified Chinese and English status wording: files now show **Unchanged**, **Changed**, **No longer exists**, and **Cannot delete**, with hover hints explaining what is compared and why deletion is unavailable.
- 来源标签改用常用表达；仅凭修改时间推测出的项目不再显示内部术语标签，只保留“需确认”。默认选择和空状态说明改为完整、易读的句子。
  Replaced source tags with plain descriptions. Items inferred only from modification times no longer show the internal estimate label and are simply marked **Needs review**. Default-selection notes and empty states now use complete, readable sentences.
- 永久删除流程统一使用“永久删除”“确认永久删除”“删除完成”；确认框不再显示与当前操作无关的保留期说明，并明确未勾选、发生变化、仍被其他条目选中的文件会保留。
  Unified destructive actions around **Delete permanently**, **Confirm permanent deletion**, and **Deleted**. The confirmation dialog no longer shows an unrelated retention note and now makes clear that unchecked, changed, or still-shared files are kept.
- 操作记录、恢复说明、待处理任务和错误提示同步改写，减少“快照”“句柄”“清理失败”等容易误解的内部用语。
  Rewrote activity messages, restore notes, pending-task hints, and errors to remove internal terms that were easy to misread.
- 多标题确认摘要与列表分隔符改为按当前语言显示；面板加载失败提示也支持中英文。
  Localized the multi-title confirmation summary, list separators, and panel load-failure message.

## [1.0.1] - 2026-12-29

### 修复 / Fixed

- **严格限制文件索引范围**：候选必须位于会话实际使用过的工作目录内；消息、工具输出、读取参数或命令中出现的目录外路径、DSH 数据目录（`.dsh` / `DSH_HOME`）、依赖目录与系统程序路径全部丢弃。
  **Strict file-index scope**: candidates must be inside a directory actually used by the session. Outside paths from messages, tool output, read arguments, or commands, DSH data (`.dsh` / `DSH_HOME`), dependency folders, and system executable paths are discarded.
- **默认只选择生成证据**：仅显式写入／补丁目标、工作区变更和运行期监听捕获默认勾选。读取、命令引用、工具输出、会话文本及时间窗推测全部标记“需确认”且默认不勾选。
  **Generation-evidence defaults**: only explicit write/patch targets, workspace changes, and runtime-watch captures are selected by default. Reads, command references, tool output, message text, and time-window guesses are marked **Needs review** and left unselected.
- **不再解析写入内容**：通过写入／编辑工具保存的代码、文档或补丁正文中的路径不会被当作候选；补丁只解析显式的 `*** Add/Update/Delete File` 与 `*** Move to` 头。
  **Written contents are not parsed**: paths inside code, documentation, or patch bodies saved by write/edit tools are no longer candidates. Patches only parse explicit `*** Add/Update/Delete File` and `*** Move to` headers.
- 修复 1.0.0 中任意文本路径可能进入默认清理清单的问题，避免把工作目录外的程序或 DSH 运行数据误列为删除目标。
  Fixed the 1.0.0 issue where arbitrary paths from text could enter the default cleanup list, preventing programs or DSH runtime data outside the working directory from becoming deletion targets.

### 变更 / Changed

- 新增 `includeReferencedFiles` 配置，默认 `false`。显式开启后才会把当前工作目录内的读取、命令引用、工具输出和消息提及作为扩展候选；扩展项仍需逐项确认且始终默认不勾选。
  Added `includeReferencedFiles`, default `false`. When explicitly enabled, in-workspace reads, command references, tool output, and message mentions become extended candidates; they still require per-item review and remain unselected by default.
- `.dsh` 加入监听、历史扫描和候选过滤的排除目录；写入内容不再参与路径扫描。
  Added `.dsh` to watch, history-scan, and candidate exclusions; written file contents no longer participate in path scanning.

### 安全 / Security

- 1.0.0 的文件索引范围过宽，可能包含工作目录之外的任意绝对路径并默认选中。**请先升级到 1.0.1，不要继续使用 1.0.0 执行清理。**
  1.0.0 indexed arbitrary absolute paths from tool output and messages, including paths outside the working directory, and could select them by default. **Upgrade to 1.0.1 before any cleanup; do not use 1.0.0 for deletion.**

### 测试 / Tests

- 回归测试增加到 25 项，新增严格工作目录边界、默认仅选择写入／监听产物、扩展引用需确认及写入内容不解析路径等覆盖。
  Regression tests increased to 25, adding strict workspace boundaries, default write/watch-only selection, opt-in reference review, and non-parsing of written contents.

## [1.0.0] - 2026-12-29

### 新增 / Added

- 72 小时固定保护期、完整会话快照、归档／置顶恢复、工作区归属与列表顺序恢复，以及子对话／旁支对话整体保护。
  Fixed 72-hour protection, complete conversation snapshots, archive/pin restoration, workspace membership and list order restoration, and grouped protection for subagent/branched conversations.
- 已归档对话管理：独立列表、手动移入后开始计时、恢复为原归档状态。
  Archived-conversation management: separate list, timer starts only after an explicit move, restore to the prior archived state.
- 三层文件发现：对话记录、活动轮次工作目录监听、旧对话实际轮次时间窗推测。
  Three-layer file discovery: conversation history, active-turn working-directory watch, and historical guesses based on actual turn windows.
- 可靠项默认勾选；时间窗推测项标记“需确认”并默认不勾选。
  Reliable candidates selected by default; time-window guesses marked **Needs review** and left unselected by default.
- 明确的工作目录范围、监听排除目录、扫描截断提示与 5000 项预览上限。
  Explicit working-directory scope, excluded watch folders, truncation notice, and a 5,000-candidate preview limit.
- 安全清理：原路径核对、移动文件不追逐、复制副本保留、内容变化拦截、共享路径保留、非递归空目录裁剪。
  Safe cleanup: original-path checks, no chasing moved files, preserved copies, changed-file interception, shared-path retention, and non-recursive empty-directory pruning.
- 立即永久清理的一次性摘要令牌与二次确认。
  One-time summary token and second confirmation for immediate permanent cleanup.
- 宽屏全局面板、右侧确认栏、左侧切换入口、对话行与标题栏操作入口。
  Wide global panel, right-rail confirmation tab, left-sidebar toggle entry, and conversation row/header actions.
- DSH 原生风格界面：中性表面、发丝边框、下划线页签、胶囊统计与状态标签，以及安全绿、危险红、提示琥珀、信息蓝语义色。
  DSH-native interface: neutral surfaces, hairline borders, underline tabs, capsule summaries and tags, with semantic green, red, amber, and information blue.
- 中英文插件元数据与双语说明文档。
  Chinese/English plugin metadata and bilingual documentation.

### 安全与兼容 / Security and compatibility

- 插件仅在本机运行，不发起网络请求；回收站快照不额外加密。
  Local-only plugin with no network requests; recycle-bin snapshots are not additionally encrypted.
- 仅启用 `engines.dsh = ^0.4.0-rc.1` 所声明的 DSH 范围；在 Windows 11 与 DSH 0.4.0-rc.1 上实机验证。
  Declares `engines.dsh = ^0.4.0-rc.1`; verified on Windows 11 with DSH 0.4.0-rc.1.
- 23 项隔离回归测试通过，包括真实递归文件系统监听。
  23 isolated regression tests pass, including native recursive filesystem watching.

### 已知限制 / Known limits

- 工作目录外或被移动到工作目录外的文件不发现、不清理。
  Files outside the working directory, or moved out of it, are neither discovered nor cleaned.
- 时间窗推测可能误报或漏报；上传附件不在候选范围。
  Time-window guesses can over-report or miss files; uploaded attachments are out of scope.
- 本版本未附开源许可证（`UNLICENSED`）。
  No open-source license is attached to this release (`UNLICENSED`).

[Unreleased]: https://github.com/BoomKaca/dsh-recycle-bin/compare/v1.0.7...HEAD
[1.0.7]: https://github.com/BoomKaca/dsh-recycle-bin/releases/tag/v1.0.7
[1.0.6]: https://github.com/BoomKaca/dsh-recycle-bin/releases/tag/v1.0.6
[1.0.5]: https://github.com/BoomKaca/dsh-recycle-bin/releases/tag/v1.0.5
[1.0.4]: https://github.com/BoomKaca/dsh-recycle-bin/releases/tag/v1.0.4
[1.0.3]: https://github.com/BoomKaca/dsh-recycle-bin/releases/tag/v1.0.3
[1.0.2]: https://github.com/BoomKaca/dsh-recycle-bin/releases/tag/v1.0.2
[1.0.1]: https://github.com/BoomKaca/dsh-recycle-bin/releases/tag/v1.0.1
[1.0.0]: https://github.com/BoomKaca/dsh-recycle-bin/releases/tag/v1.0.0
