# Security and privacy / 安全与隐私

## Supported versions / 支持的版本

| Version | Supported |
| --- | --- |
| 1.0.1+ | Yes / 是 |
| 1.0.0 | No / 否 |
| < 1.0.0 | No / 否 |

## Reporting a vulnerability / 报告安全问题

**Do not** post real conversations, recycle-bin snapshots, `state.json`, `entries/`, logs, file paths, credentials, or screenshots containing private content in a public Issue.

When the repository is public, use **Security → Report a vulnerability** (GitHub Security Advisories) for a private report. Otherwise contact the repository owner through GitHub and share only the minimum information needed.

Include the plugin version, DSH version, operating system, a minimal reproduction using synthetic data, and the observed impact. Never include a live snapshot or personal path in a report.

仓库公开后，请通过 **Security → Report a vulnerability** 私密报告。无论仓库状态如何，都不要在公开 Issue 中粘贴真实对话、回收站快照、`state.json`、`entries/`、日志、本机路径、凭证或含隐私内容的截图。请使用合成数据复现问题。

## Public repository checklist / 公开仓库检查

The source repository may contain only plugin code, tests, build metadata, and documentation. Never commit:

- a DSH Profile or `plugin-data/`
- `state.json`, `entries/`, `meta.json`, or `snapshot.json`
- captured workspace paths, real conversation titles, or debug logs
- credentials, tokens, cookies, or authentication files
- screenshots of real conversations or file listings

If the repository is made public, Git commit metadata is public too. Commits in this repository use the author identity `BoomKaca <101821782+BoomKaca@users.noreply.github.com>` as requested by the repository owner. Change the local Git identity and rewrite commit metadata before publishing if that address should not be public.

源码仓库只应包含插件代码、测试、构建元数据和说明文档。不要把 DSH Profile、`plugin-data`、回收站快照、日志、真实路径或凭证加入 Git。若将仓库公开，提交作者姓名和邮箱也会公开；如不希望公开该邮箱，应在公开前更换 Git 身份并重写提交。

## Data boundary / 数据边界

- The plugin makes no outbound network requests and has no telemetry.
- Conversation snapshots are stored locally under the active DSH Profile. They contain conversation content, titles, workspace metadata, and file paths and are not additionally encrypted.
- File cleanup is governed by explicit consent, original-path verification, fingerprint checks, shared-selection protection, and non-recursive folder removal. Permanent deletion is not secure erasure.
- Backups, sync tools, filesystem copies, and external programs are outside the plugin's control.

## 1.0.0 indexing defect / 1.0.0 索引缺陷

Version 1.0.0 could index arbitrary absolute paths mentioned in tool output or session messages, including paths outside the conversation working directory, and could select them by default. Upgrade to 1.0.1 or newer before running any cleanup. Version 1.0.1 enforces the working-directory boundary, excludes DSH and dependency data, and selects only explicit write targets, workspace changes, and runtime-watch captures by default.

1.0.0 会把工具输出或会话消息中出现的任意绝对路径列入索引，可能越过会话工作目录并默认选中。**在执行任何清理前，请先升级到 1.0.1 或更高版本。** 1.0.1 强制限制工作目录边界、排除 DSH 与依赖数据，并只默认选择显式写入目标、工作区变更和运行期监听捕获。
