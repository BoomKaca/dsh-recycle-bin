# Changelog

All notable changes to **Recycle bin / 回收站** are documented here.

The project follows [Semantic Versioning 2.0.0](https://semver.org/) and the format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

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

[Unreleased]: https://github.com/BoomKaca/dsh-recycle-bin/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/BoomKaca/dsh-recycle-bin/releases/tag/v1.0.0
