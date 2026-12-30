# Recycle bin

[简体中文](README.md) · [English](README.en.md) · [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A local-first recycle bin for DeepSeek Harness (DSH). It moves temporary conversations and their potentially related script outputs into a recoverable bin: **kept for 72 hours, full conversation restoration, and file/folder deletion only after your explicit selection**.

> Unofficial community plugin. Not affiliated with or endorsed by DeepSeek. This release is developed and tested against **DSH 0.4.0-rc.1**.

## Version and compatibility

- Current release: **v1.0.6** (2026-12-31), documentation patch adding third-party references and acknowledgements
- Display name: **回收站** / Recycle bin
- Package: `@boomkaca/dsh-recycle-bin`
- DSH plugin ID: `chat-recycle-bin`
- DSH range: `engines.dsh = ^0.4.0-rc.1`
- Verified environment: Windows 11, DSH Desktop 0.4.0-rc.1
- Other DSH versions and macOS/Linux are not verified in this release. The plugin uses public DSH Host/Client extension points and theme tokens without private dependencies.

## Features

- **Recoverable for 72 hours**: keeps the complete conversations, workspace membership, archive/pin state, and list order. Restore within that window; after expiry DSH deletes them permanently, including catch-up work after a restart.
- **Archived conversations**: lists DSH-archived conversations separately. They do not expire on their own; the countdown starts only after moving one into the bin.
- **Default file discovery**
  - Write products: explicit write, edit, and patch targets from tool arguments, plus workspace changes captured by DSH.
  - Runtime watch: during active turns, records newly created or modified files and empty subdirectories in the session working directory. VCS and dependency folders and symlinks are excluded.
  - Historical time window: for older conversations without runtime captures, scans entries whose modification time falls inside the actual turn windows with a 2-minute margin on both sides.
   - **Strict working-directory boundary**: every candidate must be inside the group's actual working directory. Paths outside it, even when mentioned in messages, tool output, or commands, are discarded. DSH data such as `.dsh`, dependency folders, and system executables are never indexed. Symlinks, Windows directory junctions, and paths resolving outside the workspace are rejected during both discovery and deletion.
- **Conservative defaults**: only write products, workspace changes, and runtime-watch captures are selected by default. Files inferred only from modification times, and anything without generation evidence, are not selected and are marked **Needs review** in the interface.
- **Optional extended index**: read paths, command references, tool output, and files mentioned in messages are ignored by default. Set `includeReferencedFiles` to opt in; extended items remain inside the working directory, marked **Needs review**, and unselected.
- **Safe deletion**
  - Deletes only the original path confirmed at consent time. Moved or renamed originals are not chased; copies elsewhere remain untouched.
  - A file that changed in content, time, identity, or type since consent is not deleted automatically; it becomes a review task.
  - A shared path still selected by another recycle-bin entry is retained, including during later retries.
  - Directories are never deleted recursively. Only empty directories are removed; the workspace root is protected.
  - Failed, rejected, or unresolved write calls are not treated as default-selection evidence, and `pruneEmptyDirs: false` is honored for both immediate deletion and retries.
- **Permanent deletion**: skips the remaining wait. You first see a one-time confirmation summary, and deletion runs only after you confirm. Confirmations expire after two minutes and cannot be reused.
- **Management**: search, counts, batch restore/permanent deletion, per-item selection, remaining time, retry for failures, activity log, and log clearing.
- **Native DSH interface**: wide global panel and a narrow in-conversation rail; neutral surfaces, hairline borders, underline tabs, capsule summaries, and status tags. Green restores, red means permanent deletion, amber asks for review, and native DSH information blue reveals locations.

## Installation

### From a release archive (recommended)

1. Download `dsh-recycle-bin-<version>.zip` from the repository **Releases** page and extract it.
2. In DSH open **Plugins**, choose **Add plugin** → **Install a third-party plugin**.
3. Enter the absolute path of the extracted directory in **Package name or address**, for example `D:\Tools\dsh-recycle-bin-1.0.6`.
4. Confirm the install and enable **Recycle bin** in the plugin list. Refresh DSH once if the interface does not update immediately.

When the repository is accessible, its URL may also be used as the source:

`https://github.com/BoomKaca/dsh-recycle-bin`

For the first install, a local extracted directory is easier to inspect and version-check.

### From source

```powershell
git clone https://github.com/BoomKaca/dsh-recycle-bin.git
```

Then use the **Add plugin** flow above with the absolute clone directory. There is nothing to build and no third-party runtime dependency to install.

Update from the same source when a new release is published. Recycle-bin data is stored in the DSH Profile and is not removed by replacing the source directory.

## Usage

### Quick start

1. Click **Move to recycle bin** from a conversation row or the current conversation header; a preview with the conversation and candidate files should appear.
2. Review the candidate files and confirm; the conversation should enter the bin's **Pending deletion** list and start its 72-hour countdown.
3. In **Recycle bin**, restore the conversation, adjust file selection, or delete permanently; permanent deletion should show a confirmation summary first.

### Full flow

1. Click **Move to recycle bin** from a conversation row, the current conversation header, or the bin's **Archived** list.
2. Review the conversation and candidate files. Only files written in the conversation or changed while it was running are selected by default. Other files are not selected; items marked **Needs review** must be selected explicitly.
3. Use **Open location** to inspect an original path in the system file manager. Confirming starts the 72-hour retention window.
4. During that window, open the wide panel from **Recycle bin** at the bottom of the left sidebar, or open the **Recycle bin** tab manually from the right-rail `+` menu. Clicking the left entry again closes the wide panel; the header also has a close button.
5. Restore conversations, adjust which files will be deleted, delete permanently, or wait for expiry. Permanent deletion shows a confirmation summary first.

### Screenshots

> The screenshots below come from the plugin's actual interface and use only a synthetic workspace, synthetic conversations, and synthetic files. Path lines have been replaced with the `[合成路径已隐藏]` placeholder, and the images contain no real conversations, accounts, email addresses, or personal local paths.

![回收站主面板，显示合成对话的待删除条目、统计与操作按钮 / Recycle bin overview showing synthetic entries, counts, and actions](docs/screenshots/overview.png)

*图 1 / Figure 1：回收站主面板与待删除条目。 / Recycle bin overview with pending entries.*

![移入回收站预览，显示合成对话及候选文件 / Move-to-recycle-bin preview with a synthetic conversation and candidate files](docs/screenshots/move-preview.png)

*图 2 / Figure 2：移入回收站前的预览与确认。 / Preview and confirmation before moving to the bin.*

![恢复与永久删除界面，显示恢复按钮与删除确认 / Restore and permanent-delete view with restore and confirmation controls](docs/screenshots/restore-or-delete.png)

*图 3 / Figure 3：恢复对话或调整选择后永久删除。 / Restore a conversation or permanently delete after reviewing the selection.*

### Entry points

- **Left-bottom Recycle bin**: toggles the wide global panel for management. Click again to close.
- **Right-rail Recycle bin tab**: opened manually when you need to review a conversation. Closing removes only this tab and leaves other DSH right-rail tabs intact.
- **Conversation row and header**: provide Move to recycle bin and open the preview before anything is moved.

## File discovery scope

Default candidates come only from explicit write targets, workspace changes, the active-turn watcher, and historical time windows. Every result first passes the working-directory boundary, then current filesystem state:

- Only existing regular files or empty directories are listed.
- Symlinks, directory junctions, and special files are skipped.
- `.git`, `.hg`, `.svn`, `node_modules`, `.venv`, `venv`, `__pycache__`, and DSH's `.dsh` data are excluded from watching, scanning, and candidate output.
- Historical scans inspect at most 20,000 entries per window. A preview returns at most 5,000 candidates and reports truncation in the UI.
- File contents written by a tool are never parsed as path lists. A path appearing inside code or documentation is not indexed because of that content.

**No path outside the working directory can become a candidate.** It is discarded even when it appears in messages, read arguments, commands, or tool output. The plugin does not scan script outputs, temp directories, system folders, or other disk locations outside the working directory, and it does not follow a cut-and-moved original.

## Safety model

- Moving to the bin stores a snapshot and hides the conversation from DSH lists; it does not immediately delete files.
- Only explicitly selected files enter deletion at expiry or when you choose permanent deletion.
- Before deletion, file identity, type, size, and timestamps are checked again. Changes become review tasks instead of automatic deletion.
- Shared paths are retained while another recycle-bin entry still selects them.
- Directories are never deleted recursively; only empty directories are removed, stopping at the workspace root.
- Permanent deletion requires a one-time confirmation token and a confirmation summary. Tokens expire and cannot be reused.
- Permanent-deletion tokens are bound to the confirmed selection and empty-directory pruning option; a selection changed after confirmation must be confirmed again.
- If conversation members or events change after preview, or a turn starts, moving to the bin is cancelled and the original conversations and files stay untouched.
- Restore never overwrites a conflicting conversation. If the original workspace is gone, a directory-matched workspace is used when available and the result is reported.
- An interrupted move or restore is resumed or kept as a retryable snapshot after restart; partial failure never overwrites existing conversations.
- Corrupt `state.json`, `meta.json`, or snapshot files are renamed aside with a warning. They do not block plugin startup or cause original data to be deleted.

## Privacy and data

- The plugin runs **only on this machine**. It makes no network requests and does not upload conversations, file paths, or snapshots.
- Recycle-bin data lives under the current Profile's `plugin-data/chat-recycle-bin`:
  - `state.json`: activity log, pending tasks, and captured-file index.
  - `entries/<id>/meta.json` and `snapshot.json`: complete local snapshots and deletion selections.
- Snapshots are not additionally encrypted. They contain conversation content, titles, workspace metadata, and file paths; protect them like DSH sessions.
- The plugin does not control copies retained by backups, sync tools, the filesystem, or other applications. Permanent deletion is not secure erasure.
- Attachments uploaded to a conversation are outside the candidate-file scope.

**Public repository warning**: the source repository contains no Profile, recycle-bin snapshots, logs, or local machine paths. Never commit `plugin-data`, `state.json`, screenshots of real conversations, or debug output. If the repository is made public, Git commit author names and email addresses also become public. Every commit, tag, and release in this repository uses `BoomKaca <101821782+BoomKaca@users.noreply.github.com>` and contains no personal email address.

## Configuration

Optional plugin-row settings; defaults suit most users:

```yaml
config:
  retentionHours: 72
  scanIntervalSeconds: 30
  includeReferencedFiles: false
```

- `retentionHours`: retention window in hours. Default `72`; minimum `72`.
- `scanIntervalSeconds`: expiry check interval in seconds. Default `30`; minimum `1`.
- `includeReferencedFiles`: whether to list in-workspace files that were only read, referenced in commands, shown in tool output, or mentioned in messages. Default `false`. When enabled they remain **Needs review**, unselected, and paths outside the working directory are still discarded.

## Known limitations

- Without runtime captures, old conversations are only guessed from time windows and may include files produced by other programs or manual work at the same time.
- Changes while DSH is closed, files outside the working directory, temp-directory outputs, and uploaded attachments are outside automatic discovery.
- Files inferred only from modification times stay unselected by default. The plugin cannot decide whether an uncertain file should be deleted for you.
- Read-only or merely referenced files are not indexed by default. Enable `includeReferencedFiles` explicitly if you need those candidates and review them one by one.
- Very large directories can hit scan or candidate limits; the UI reports truncation.
- Plugin endpoints rely on DSH host authentication and origin checks rather than their own login. Concurrent local filesystem replacement between validation and deletion, or shared-path aliases through hard links or short names, are outside the current security guarantees.
- This release is not verified on other DSH versions or on macOS/Linux.

## FAQ

### I cannot find Recycle bin in DSH after installation. What should I check?

Confirm that the plugin is enabled and that the DSH version satisfies `^0.4.0-rc.1`. Refresh the DSH page or restart DSH if the interface did not update immediately. If it is still missing, include the DSH version, plugin version, operating system, and reproduction steps in an Issue; do not include real conversations or local paths.

### Where is recycle-bin data stored, and how do I remove it completely?

Bin entries, activity records, and the captured-file index are stored under the current DSH Profile at `plugin-data/chat-recycle-bin`. To remove them completely, first restore or delete the entries you want to handle in the recycle-bin interface, then close DSH and delete that directory manually; back it up first. Uninstalling the plugin does not automatically remove existing recycle-bin data.

### Why are some files not selected by default?

Only successful write targets, DSH workspace changes, and runtime-watch captures are selected by default. Historical time-window guesses, read or command references, failed or unresolved writes, changed types, and paths outside the workspace are not selected; items marked **Needs review** must be selected explicitly.

### What happens after 72 hours, and can I delete earlier?

The 72-hour countdown starts after a conversation is moved into the bin, and restoration remains available during that window. At expiry, a background task permanently deletes the selected files and empty folders; expiry while DSH is closed is caught up on the next start. To clean up earlier, use **Delete permanently** in the panel after confirming the summary.

### Which DSH versions and systems are supported?

This release is verified on Windows 11 with DSH Desktop 0.4.0-rc.1, with `engines.dsh` set to `^0.4.0-rc.1`. Other DSH versions and macOS/Linux have not been verified on real hardware.

## Development and tests

Requires Node.js `>=22.3.0` (DSH 0.4 uses Node 24). There are no third-party runtime dependencies.

```powershell
npm run check
npm test
```

`tests/service.test.mjs` contains 41 isolated tests covering restore and interrupted-restore continuation, the 72-hour boundary, archive state, moved/copied/edited files, shared-path and retry protection, empty-directory pruning and its opt-out, immediate-deletion tokens and confirmation-plan validation, running conversations, conflict safety, corrupt persistence files, junction escapes, failed writes not becoming default candidates, Windows case handling, expired candidates, log clearing, strict working-directory boundaries, opt-in reference review, time-window defaults, runtime-watch persistence, and native recursive filesystem watching.

For behavior, boundaries, and UI details, see the [English user guide](docs/DETAIL.md) or the [Chinese guide](docs/DETAIL.zh.md).

## Feedback

- **Issues and suggestions**: use the [Issues](https://github.com/BoomKaca/dsh-recycle-bin/issues) bug-report or feature-request form and include reproduction steps, DSH version, plugin version, and operating system.
- **Security vulnerabilities**: report privately according to [SECURITY.md](SECURITY.md). Do not paste real conversations, snapshots, file paths, or credentials in a public Issue.
- **Changes and releases**: see [CHANGELOG.md](CHANGELOG.md) and [Releases](https://github.com/BoomKaca/dsh-recycle-bin/releases).

## AI assistance

AI was used to assist with code, tests, and documentation during development. All changes were reviewed and tested by a human, and the maintainer BoomKaca is responsible for the final content.

## Acknowledgements

This project relies on the following open interfaces, documentation, and conventions. Each actual reference is listed below without implying endorsement by its authors or official projects.

- **DeepSeek Harness (DSH)**: maintained by the DeepSeek Harness team. Source: <https://github.com/deepseek-ai/deepseek-harness>. License: MIT. This project uses DSH public Host/Client extension points, service APIs, theme tokens, and official documentation, and references DSH's session deletion grouping and Agent lifecycle behavior. No DSH source code, icons, or documentation content are copied or bundled, and DSH itself is not modified. Thank you to the DeepSeek Harness team for its extension mechanisms, documentation, and tools. DSH names and related rights belong to their respective owners; this is an unofficial community plugin and is not affiliated with DeepSeek.
- **Shields.io**: maintained by the badges/shields project and contributors. Source and documentation: <https://github.com/badges/shields>. License: Apache-2.0. The MIT badge at the top of the README is generated dynamically by shields.io and loaded by hotlink; no code or images are copied or bundled, and its content is not modified.
- **Keep a Changelog**: created by Olivier Lacan and designed by Tyler Fortune. Documentation: <https://keepachangelog.com/en/1.1.0/>. Source: <https://github.com/olivierlacan/keep-a-changelog>. License: MIT. The CHANGELOG categories and format are based on this convention; the content is written for this project and updated per release. No code or icons are copied.
- **Semantic Versioning 2.0.0**: created by Tom Preston-Werner. Specification: <https://semver.org/>. License: CC BY 3.0. This project follows its `MAJOR.MINOR.PATCH` versioning rules; no specification text or code is copied.

Except for the references above, no other third-party plugins, code, assets, icons, or data sources are used or copied. The plugin icon, source code, tests, documentation, and UI screenshots are original to this project. Because no third-party code, assets, or data are copied or bundled, no separate `THIRD_PARTY_NOTICES.md` is required; the names and rights above remain with their respective owners.

## Repository layout

```text
index.js                 Host entry, HTTP API, lifecycle, watcher wiring
client.js                DSH Client UI, styles, and localized strings
lib/service.js           Recycle-bin service, restore, cleanup, confirmation tokens
lib/store.js             Atomic persistence and snapshot storage
lib/files.js             File fingerprints, safe cleanup, empty-directory pruning
lib/scanner.js           Three-layer candidate discovery and evidence
lib/history.js           Historical turn-window scan
lib/watch.js             Active-turn working-directory watcher
locale/                  Chinese/English plugin metadata
docs/                    Detailed guides and release process
tests/service.test.mjs   Isolated regression tests
cordis.patch.yml         DSH bundle patch
icon.svg                 Plugin icon
```

## Versioning

Versions follow Semantic Versioning 2.0.0; Git tags use `vMAJOR.MINOR.PATCH`. Each release records changes in [CHANGELOG.md](CHANGELOG.md) and publishes source archives through GitHub Releases.

- **MAJOR**: incompatible data, behavior, or DSH baseline changes.
- **MINOR**: backward-compatible features.
- **PATCH**: backward-compatible fixes, documentation, and small UI corrections.

See [Releasing](docs/RELEASING.md) for the maintenance checklist.

## License and security

This project is licensed under the [MIT License](LICENSE).

Do not post real conversations, snapshots, file paths, or credentials in a public Issue. See [SECURITY.md](SECURITY.md) for disclosure guidance.

---

**Author**: BoomKaca · GitHub [@BoomKaca](https://github.com/BoomKaca)
**Repository**: [BoomKaca/dsh-recycle-bin](https://github.com/BoomKaca/dsh-recycle-bin)
