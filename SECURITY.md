# Security and privacy / 安全与隐私

## Supported versions / 支持的版本

| Version | Supported |
| --- | --- |
| 1.0.4+ | Yes / 是 |
| < 1.0.4 | No / 否（请升级 / upgrade） |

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

If the repository is made public, Git commit metadata in the full history is public too. All commits, tags, and releases in this repository use the GitHub private address `BoomKaca <101821782+BoomKaca@users.noreply.github.com>`; no personal email address is stored in the history.

源码仓库只应包含插件代码、测试、构建元数据和说明文档。不要把 DSH Profile、`plugin-data`、回收站快照、日志、真实路径或凭证加入 Git。若将仓库公开，全部历史提交的作者姓名和邮箱也会公开；本仓库的全部提交、标签与发布统一使用 GitHub 私密地址 `BoomKaca <101821782+BoomKaca@users.noreply.github.com>`，历史中不包含个人邮箱。

## Data boundary / 数据边界

- The HTTP endpoints under `/api/chat-recycle-bin` rely on the DSH host's authentication and origin checks; the plugin does not implement a separate login or listen on its own port.
- The plugin makes no outbound network requests and has no telemetry.
- Conversation snapshots are stored locally under the active DSH Profile. They contain conversation content, titles, workspace metadata, and file paths and are not additionally encrypted.
- File cleanup is governed by explicit consent, original-path verification, real-path and per-component link checks, fingerprint checks, shared-selection protection, and non-recursive folder removal. Permanent deletion is not secure erasure.
- Permanent-deletion confirmations are single-use, short-lived, and bound to the selected candidates and pruning option confirmed by the user.
- Backups, sync tools, filesystem copies, and external programs are outside the plugin's control.

插件通过 `/api/chat-recycle-bin` 提供的接口依赖 DSH 宿主的认证与来源校验，不另行实现登录，也不监听独立端口。插件不发起外联网络请求，不收集遥测。删除流程要求明确选择、原路径与真实路径核对、逐级链接检查、文件指纹、共享选择保护和非递归目录移除；永久删除不等同于安全擦除。永久删除确认一次性有效、短时过期，并绑定用户确认的选择集与空目录裁剪选项。

## Known security boundaries / 已知安全边界

- A local process able to replace filesystem paths concurrently between validation and the final unlink/rmdir can still create a time-of-check/time-of-use window. The plugin narrows this window and deletes the resolved real path, but does not provide atomic handle-relative deletion.
- Shared-path protection compares normalized path strings (case-insensitive on Windows). Hard links, short-name aliases, or other filesystem aliases that resolve to the same object under different names are not detected as shared.
- Corrupt persistence files are renamed aside and reported, not automatically reconstructed. A corrupt snapshot can be inspected and kept, but the plugin cannot restore conversations from it.
- An authenticated local caller can create previews, confirmation tokens, and captured-file entries within their normal lifetime. The plugin does not impose a separate global quota beyond bounded preview candidates, request size, and log size.
- The plugin is verified on Windows with DSH 0.4.0-rc.1. Other platforms and DSH versions have not received the same runtime validation.

如果本地进程能在校验与最终 `unlink`/`rmdir` 之间并发替换文件系统路径，仍存在一个很窄的检查与使用时间窗；插件会缩小该窗口并删除解析后的真实路径，但不提供基于句柄的原子删除。共享路径保护按规范化后的字符串比较（Windows 不区分大小写），不会识别通过硬链接、短文件名别名等映射到同一对象的不同名字。损坏的持久化文件只会改名保留并提示，不会自动重建；损坏的快照无法用于恢复对话。通过认证的本地调用者可在正常生命周期内创建预览、确认令牌和文件捕获条目，除预览候选、请求体与日志的既有上限外没有额外全局配额。当前仅在 Windows 与 DSH 0.4.0-rc.1 上完成实机验证。

## 1.0.0 indexing defect / 1.0.0 索引缺陷

Version 1.0.0 could index arbitrary absolute paths mentioned in tool output or session messages, including paths outside the conversation working directory, and could select them by default. Upgrade to 1.0.1 or newer before running any cleanup. Version 1.0.1 enforces the working-directory boundary, excludes DSH and dependency data, and selects only explicit write targets, workspace changes, and runtime-watch captures by default.

1.0.0 会把工具输出或会话消息中出现的任意绝对路径列入索引，可能越过会话工作目录并默认选中。**在执行任何清理前，请先升级到 1.0.1 或更高版本。** 1.0.1 强制限制工作目录边界、排除 DSH 与依赖数据，并只默认选择显式写入目标、工作区变更和运行期监听捕获。
