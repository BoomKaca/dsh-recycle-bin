# Recycle bin user guide

Recycle bin is a local DSH plugin that moves temporary conversations and their potentially related script outputs out of the workspace while preserving time to undo. Moving a conversation does not delete files immediately.

## How it works

- Use the recycle-bin action on a conversation row, in the current conversation header, or in the bin's **Archived** list. Review related candidates in the preview before confirming the move.
- The retention window is fixed at 72 hours from moving a conversation to the bin. Opening DSH, viewing an entry, or refreshing the page does not extend it. DSH deletes expired entries automatically and catches up after a restart if DSH was not running.
- Restore recreates the same conversation ID, complete history, workspace membership, archive or pin state, and list order. If the original workspace is gone, the plugin tries a path-matched workspace and reports the result. Linked sub-conversations and branches are kept and restored as a group.
- The **Recycle bin** button at the bottom of the left sidebar opens and closes the wide global panel. Click it again, or use the **Close** button in the panel header, to collapse it. Open the right-rail **Recycle bin** tab manually only when you need to review a conversation in context; its close button removes just that tab.
- The wide panel is a single column of full-width cards and narrows on portrait screens. The right rail uses a compact vertical layout. The UI follows DSH's native neutral surfaces, hairline borders, underline tabs, capsule summaries, and status tags. Information actions use DSH's native blue; primary buttons and checkboxes use the native primary fill; green, red, and amber are reserved for restore, permanent deletion, and items that need another review.
- Archived conversations have a separate list and do not expire by themselves. Their 72-hour countdown starts only after moving one into the bin.

## File and folder discovery

By default, only generated or modified products inside the session working directory are discovered automatically:

1. **Explicit write targets and workspace changes**: target paths explicitly declared by write, edit, or patch tool arguments, plus workspace changes captured by DSH. File contents passed to a write tool are never parsed as path lists.
2. **Runtime watch**: while the plugin is enabled, each actually running turn watches that turn's session working directory. Newly created or modified files and empty subdirectories are persisted per turn, even if a script never prints their paths. The watcher starts at turn start and closes shortly after turn end once writes settle. It does not recurse into `.git`, `node_modules`, virtual environments, `.dsh`, and similar folders, and it does not follow symlinks. Enabling or reloading the plugin during a running turn starts watching known active turns immediately.
3. **Historical time-window guesses**: for older conversations without runtime captures, the plugin scans files and empty subdirectories whose modification time falls inside the actual turn boundaries plus a 2-minute margin on both sides. If no valid turn times exist, the first and last usable event times form the window. A historical scan inspects up to 20,000 entries per window, and a preview returns up to 5,000 candidates; the preview reports truncation.

**Only explicit writes, workspace changes, and runtime-watch captures are selected by default.** Files inferred only from modification times, and every item without generation evidence, are **unselected by default**; uncertain items are marked **Needs review** in the interface. Inferences based on modification times may include files produced by other programs, the system, or manual work in the same period; check them before selecting. Uncheck an item to keep it. Selection can also be adjusted after the conversation is in the bin, before expiry. Only items that remain checked enter the deletion scope.

**Strict working-directory boundary**: a candidate must be inside a directory actually used by the conversation group (initial working directory, directories after workspace-root changes, and directories recorded by watch captures). Paths outside those directories are discarded from messages, tool output, command arguments, and read references alike. DSH's `~/.dsh` / `DSH_HOME` data, `.git`, `node_modules`, virtual environments, and system executables never become candidates.

Read-only and merely referenced paths are not scanned by default. To opt in to reviewing such files inside the current working directory, set `includeReferencedFiles: true` in plugin configuration. Reads, command references, tool output, and message mentions then enter an extended index, still restricted to the working directory and always marked **Needs review**, unselected by default. Extended mode never includes paths outside the working directory or DSH-internal data.

## Safety checks

- Only the original path confirmed at consent time is processed. A cut-and-moved original is not chased to its new location.
- Copies elsewhere are unaffected. If the original path still exists, only the selected original is processed.
- If content, timing, or identity changes after consent, the path is not deleted automatically. It is kept for another review and requires confirmation of the current file.
- If another recycle-bin entry also explicitly selects the same path, the earlier entry retains it to avoid racing over shared files. Retries after failure honor the same protection.
- Only regular files and directories are handled. Symlinks, directory junctions, and special files are skipped; paths are resolved again at confirmation and deletion time, and any path that resolves outside the workspace or traverses a link is rejected.
- Directories are never deleted recursively. After removing files, only empty subdirectories inside the session working directory are pruned bottom-up; an individually selected directory is removed only when empty. The workspace root is never removed. With empty-directory pruning disabled (`pruneEmptyDirs: false`), neither immediate deletion nor retries remove parent folders.
- If a move or restore is interrupted, restart completes the parts that can continue safely. If completion is unsafe, the snapshot is kept with a warning, and restoring again never overwrites existing conversations.
- Unreadable run state, entry metadata, or snapshots are renamed aside and reported. They do not block plugin startup or cause original conversations or files to be deleted.

## Permanent deletion

**Permanent deletion** skips the remaining wait. Selecting it shows a one-time confirmation summary; deletion runs only after you confirm. The confirmation token is valid for two minutes and can be used once. It is bound to the selected items and pruning option confirmed by the user, so a changed selection requires a new confirmation flow. Unchecked files and folders that are still non-empty are not deleted. Moving a conversation into the bin requires only one confirmation at the file-selection layer; selected files are kept with the conversation and are checked again at expiry or permanent deletion, without another switch.

## Management

The panel provides search, counts and size summaries, bulk restore, bulk permanent deletion, per-item and select-all controls, retries for failures, and recent records for moves, restores, deletions, selection changes, and retries. Failures or changed files remain actionable; the plugin never reports a failed deletion as successful.

- The left-bottom entry toggles the wide global panel for management.
- The right rail is for in-conversation review and is opened manually; closing it removes only this tab.
- Each file row has **Open location** at the lower right to reveal the original path in the system file manager.
- Items inferred only from modification times and extended reference items both show **Needs review** and stay unselected; extended mode must be enabled explicitly in plugin configuration.

## Limits

- Recycle-bin snapshots are complete local copies. They are not additionally encrypted and do not amount to secure erasure. After expiry or permanent deletion, DSH conversation records and the plugin snapshot are removed; copies retained by the filesystem, backups, or sync tools are outside the plugin's control.
- Discovery only examines the session working directory. Explicit write targets and runtime-observed output enter the default index; older conversations can only be guessed from time windows. **No path outside the working directory can become a candidate**, even when it appears in messages, commands, read arguments, or tool output. The plugin does not scan script outputs, temp directories, system folders, or other disk locations outside the working directory. Historical guesses can miss or over-report; use **Open location** to inspect originals.
- Attachments uploaded to a conversation are outside the candidate-file scope.
- This release is verified on DSH 0.4.0-rc.1 on Windows 11. Other DSH versions and macOS/Linux are not verified in this release.

## Local data

Plugin data is stored under the current DSH Profile at `plugin-data/chat-recycle-bin` and is used only for that Profile's conversations and local files. The plugin makes no network requests and does not upload conversations, paths, or snapshots. Do not commit this directory, `state.json`, `entries`, or screenshots of real conversations to a public repository or public Issue.
