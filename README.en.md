# Recycle bin

[简体中文](README.md) · [English](README.en.md)

A local-first recycle bin for DeepSeek Harness (DSH). It moves temporary conversations and their potentially related script outputs into a recoverable bin: **72 hours of protection, full conversation restoration, and file/folder cleanup only after your explicit selection**.

> Unofficial community plugin. Not affiliated with or endorsed by DeepSeek. This release is developed and tested against **DSH 0.4.0-rc.1**.

## Version and compatibility

- Current release: **v1.0.0** (2026-12-29)
- Display name: **回收站** / Recycle bin
- Package: `@boomkaca/dsh-recycle-bin`
- DSH plugin ID: `chat-recycle-bin`
- DSH range: `engines.dsh = ^0.4.0-rc.1`
- Verified environment: Windows 11, DSH Desktop 0.4.0-rc.1
- Other DSH versions and macOS/Linux are not verified in this release. The plugin uses public DSH Host/Client extension points and theme tokens without private dependencies.

## Features

- **72-hour protection**: keeps the complete conversations, workspace membership, archive/pin state, and list order. Restore within the window; after expiry the Host cleans up automatically, including catch-up work after a restart.
- **Archived conversations**: lists DSH-archived conversations separately. They do not expire on their own; the countdown starts only after moving one into the bin.
- **Three-layer file discovery**
  - Conversation history: existing paths written, read, referenced in commands, shown in tool output, mentioned in messages, and captured workspace changes.
  - Runtime watch: during active turns, records newly created or modified files and empty subdirectories in the session working directory. VCS and dependency folders and symlinks are excluded.
  - Historical time window: for older conversations without runtime captures, scans entries whose modification time falls inside the actual turn windows with a 2-minute margin on both sides.
- **Conservative defaults**: reliable candidates from history, workspace changes, and runtime watch are selected by default. Time-window guesses are marked **Needs review** and are **not selected by default**.
- **Safe cleanup**
  - Deletes only the original path confirmed at consent time. Moved or renamed originals are not chased; copies elsewhere remain untouched.
  - A file that changed in content, time, identity, or type since consent is not deleted automatically; it becomes a review task.
  - A shared path still selected by another recycle-bin entry is retained.
  - Directories are never deleted recursively. Only empty directories are removed; the workspace root is protected.
- **Immediate permanent cleanup**: requires a fresh one-time summary token and a second confirmation. Tokens expire after two minutes and cannot be reused.
- **Management**: search, counts, batch restore/purge, per-item consent, remaining time, retry for failures, activity log, and log clearing.
- **Native DSH interface**: wide global panel and a narrow in-conversation rail; neutral surfaces, hairline borders, underline tabs, capsule summaries, and status tags. Green restores, red warns for destructive cleanup, amber asks for review, and native DSH information blue reveals locations.

## Installation

### From a release archive (recommended)

1. Download `dsh-recycle-bin-<version>.zip` from the repository **Releases** page and extract it.
2. In DSH open **Plugins**, choose **Add plugin** → **Install a third-party plugin**.
3. Enter the absolute path of the extracted directory in **Package name or address**, for example `D:\Tools\dsh-recycle-bin-1.0.0`.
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

1. Click **Move to trash** from a conversation row, the current conversation header, or the bin's **Archived** list.
2. Review the conversation and candidate files. Reliable items are selected by default. Items marked **Time-window guess** and **Needs review** are unselected until you choose them.
3. Use **Open location** to inspect an original path in the system file manager. Confirming starts the 72-hour protection period.
4. During protection, open the wide panel from **Recycle bin** at the bottom of the left sidebar, or open the **Recycle bin** tab manually from the right-rail `+` menu. Clicking the left entry again closes the wide panel; the header also has a close button.
5. Restore conversations, adjust which files follow the conversation, clean immediately, or wait for expiry. Immediate cleanup requires a second confirmation.

### Entry points

- **Left-bottom Recycle bin**: toggles the wide global panel for management. Click again to close.
- **Right-rail Recycle bin tab**: opened manually when you need to review a conversation. Closing removes only this tab and leaves other DSH right-rail tabs intact.
- **Conversation row and header**: provide Move to trash and open the preview before anything is moved.

## File discovery scope

Candidates come from conversation history, the runtime watcher, and historical time windows. All three layers are checked against current filesystem state:

- Only existing regular files or empty directories are listed.
- Symlinks, directory junctions, and special files are skipped.
- `.git`, `.hg`, `.svn`, `node_modules`, `.venv`, `venv`, and `__pycache__` are excluded from watching or scanning.
- Historical scans inspect at most 20,000 entries per window. A preview returns at most 5,000 candidates and reports truncation in the UI.

**Files moved outside the session working directory are not discovered or cleaned.** The plugin does not scan script outputs, temp directories, or other disk locations outside that working directory, and it does not follow a cut-and-moved original to its new path.

## Safety model

- Moving to the bin stores a snapshot and hides the conversation from DSH lists; it does not immediately delete files.
- Only explicitly selected files enter deletion at expiry or immediate cleanup.
- Before deletion, file identity, type, size, and timestamps are checked again. Changes become review tasks instead of automatic deletion.
- Shared paths are retained while another recycle-bin entry still selects them.
- Directories are never deleted recursively; only empty directories are removed, stopping at the workspace root.
- Immediate cleanup requires a one-time token and a second confirmation. Tokens expire and cannot be reused.
- Restore never overwrites a conflicting conversation. If the original workspace is gone, a directory-matched workspace is used when available and the result is reported.

## Privacy and data

- The plugin runs **only on this machine**. It makes no network requests and does not upload conversations, file paths, or snapshots.
- Recycle-bin data lives under the current Profile's `plugin-data/chat-recycle-bin`:
  - `state.json`: activity log, pending tasks, and captured-file index.
  - `entries/<id>/meta.json` and `snapshot.json`: complete local snapshots and cleanup selections.
- Snapshots are not additionally encrypted. They contain conversation content, titles, workspace metadata, and file paths; protect them like DSH sessions.
- The plugin does not control copies retained by backups, sync tools, the filesystem, or other applications. Permanent cleanup is not secure erasure.
- Attachments uploaded to a conversation are outside the candidate-file scope.

**Public repository warning**: the source repository contains no Profile, recycle-bin snapshots, logs, or local machine paths. Never commit `plugin-data`, `state.json`, screenshots of real conversations, or debug output. If the repository is made public, Git commit author names and email addresses also become public. The commits in this repository use the author identity `BoomKaca <101821782+BoomKaca@users.noreply.github.com>` as requested.

## Configuration

Optional plugin-row settings; defaults suit most users:

```yaml
config:
  retentionHours: 72
  scanIntervalSeconds: 30
```

- `retentionHours`: protection length in hours. Default `72`; minimum `72`.
- `scanIntervalSeconds`: expiry check interval in seconds. Default `30`; minimum `1`.

## Known limitations

- Without runtime captures, old conversations are only guessed from time windows and may include files produced by other programs or manual work at the same time.
- Changes while DSH is closed, files outside the working directory, temp-directory outputs, and uploaded attachments are outside automatic discovery.
- Time-window guesses stay unselected by default. The plugin cannot decide whether an uncertain file should be deleted for you.
- Very large directories can hit scan or candidate limits; the UI reports truncation.
- This release is not verified on other DSH versions or on macOS/Linux.

## Development and tests

Requires Node.js `>=22.3.0` (DSH 0.4 uses Node 24). There are no third-party runtime dependencies.

```powershell
npm run check
npm test
```

`tests/service.test.mjs` contains 23 isolated tests covering restore, the 72-hour boundary, archive state, moved/copied/edited files, shared paths, empty-directory pruning, immediate-cleanup tokens, running conversations, conflict safety, crash recovery, expired candidates, log clearing, time-window defaults, runtime-watch persistence, excluded folders, and native recursive filesystem watching.

For behavior, boundaries, and UI details, see the [English user guide](docs/DETAIL.md) or the [Chinese guide](docs/DETAIL.zh.md).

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

No open-source license is attached to this release (`UNLICENSED`, all rights reserved). The author should choose a license before public redistribution.

Do not post real conversations, snapshots, file paths, or credentials in a public Issue. See [SECURITY.md](SECURITY.md) for disclosure guidance.

---

**Author**: BoomKaca · GitHub [@BoomKaca](https://github.com/BoomKaca)
**Repository**: [BoomKaca/dsh-recycle-bin](https://github.com/BoomKaca/dsh-recycle-bin)
