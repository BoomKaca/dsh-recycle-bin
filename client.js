/**
 * Recycle Bin — DSH client plugin (browser half).
 *
 * Responsibility: registers the recycle-bin UI in the DSH client (main page,
 * right sidebar, footer/row/header entry points and global dialogs) and renders
 * Host state. It never deletes, moves or restores sessions/files itself: every
 * mutation is a request to the Host HTTP API under `/api/chat-recycle-bin`
 * (`state`, `preview`, `trash`, `restore`, `selection`, `prepare-purge`, `purge`,
 * `reveal`, `retry`, `dismiss-task`, `clear-logs`). The Host owns authorization,
 * path revalidation, confirmation tokens and the 72-hour retention window; it
 * answers with `{ ok: true, data }` or `{ ok: false, error }`.
 *
 * Inputs: the ModuleLoader `require` (React only), the Cordis plugin `ctx`
 * (slots, locale, sidebarRight, sidebarRightTabs, layout) and Host responses.
 * Outputs: React elements registered into client slots, localized zh/en copy and
 * an injected `<style>` sheet. Side effects are limited to the Host API above,
 * UI notifications and window/timer listeners that are cleaned up on unload.
 *
 * Invariants: UI state is refreshed from the Host after every mutation; file
 * selection and reconfirm ids are sent together so the Host keeps the deletion
 * snapshot consistent; preview/purge tokens are used once and never cached; a
 * `changed`, `missing` or `protected` candidate is never deleted automatically.
 *
 * Security: all data is rendered through React text children and attributes
 * (never `innerHTML` or `dangerouslySetInnerHTML`), so titles, paths and Host
 * error messages stay escaped; requests are same-origin with credentials and
 * only target the fixed relative API base.
 */
window.__ModuleLoader__.load({
  id: '@boomkaca/dsh-recycle-bin',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo, useSyncExternalStore, useRef } = React
    // ── Constants, copy & evidence labels ──
    const NS = 'chatRecycleBin'
    const API = '/api/chat-recycle-bin'

    const zh = {
      title: '回收站',
      subtitle: '保留 72 小时，期间可恢复；取消勾选的项不会被删除',
      tabTrash: '待删除',
      tabArchived: '已归档',
      tabLogs: '操作记录',
      searchTrash: '搜索标题、工作区或文件路径',
      searchArchived: '搜索已归档对话',
      refresh: '刷新',
      loading: '正在加载…',
      loadFailed: '加载失败：{error}',
      noneSelected: '未选择文件',
      filesSelected: '已选择 {n} 项，将随对话一起删除',
      selectedForCleanup: '已选 {n} 项待删除',
      selectedUnavailable: '另有 {n} 项无法删除',
      defaultKeepNote: '默认只选中对话中写入或运行期间检测到修改的文件，其他文件请核对后手动选择。',
      emptyTrashTitle: '回收站里没有对话',
      emptyTrashBody: '在对话列表或“已归档”中点击“移入回收站”即可。',
      emptyArchivedTitle: '暂无已归档对话',
      emptyArchivedBody: '已归档的对话会显示在这里，移入回收站后才开始计时。',
      emptyLogs: '暂无操作记录',
      emptySearch: '没有找到匹配结果',
      workspaceFallback: '未归入工作区',
      deletedAt: '移入时间：{time}',
      remaining: '剩余 {time}',
      expiring: '即将删除',
      dayHour: '{d} 天 {h} 小时',
      hourMinute: '{h} 小时 {m} 分钟',
      minute: '{m} 分钟',
      members: '包含 {n} 个关联对话',
      wasArchived: '移入前已归档',
      expand: '展开详情',
      collapse: '收起',
      restore: '恢复对话',
      restoring: '正在恢复…',
      purgeNow: '永久删除',
      clearTrash: '清空回收站',
      clearLogs: '清空记录',
      logsCleared: '操作记录已清空',
      filesMaster: '全选可删除项（{n}）',
      selectAll: '全选',
      clearAll: '取消全选',
      candidatesTitle: '文件（{n}）',
      dirsGroup: '空文件夹（{n}）',
      candidatesEmpty: '没有找到相关文件或文件夹',
      candidatesTruncated: '最多显示前 5000 项，其余项目不会自动删除。',
      dirNote: '文件夹只会在为空时删除，不会连同其中的文件一起删除。',
      openLocation: '打开位置',
      unavailable: '不可选',
      statusMissing: '已不存在',
      statusChanged: '有变化',
      statusProtected: '无法删除',
      statusAvailable: '未修改',
      statusAvailableHint: '与上次确认或发现时相比没有修改。',
      statusChangedHint: '与上次确认或发现时不同，删除时不会自动处理。',
      statusMissingHint: '原来的位置已经找不到这个文件或文件夹。',
      statusProtectedHint: '它现在不是普通文件或文件夹，或无法读取，因此不能删除。',
      reconfirm: '重新确认',
      selected: '已选',
      evidenceWrite: '对话中写入',
      evidenceRead: '对话中读取',
      evidenceShell: '命令中提到',
      evidenceChanged: '工作区检测到修改',
      evidenceReference: '工具输出中提到',
      evidenceOther: '无法确定来源',
      evidenceWatch: '运行期间检测到修改',
      evidenceTimeWindow: '按修改时间判断',
      uncertainTag: '需确认',
      select: '选择',
      restoreSelected: '恢复所选对话',
      purgeSelected: '永久删除所选',
      selectedCount: '已选 {n} 个对话',
      tasksTitle: '需要处理（{n}）',
      taskNeedsReview: '需要重新确认',
      taskFailed: '删除失败',
      taskRetry: '重试',
      taskReconfirm: '确认当前文件并删除',
      taskDismiss: '保留文件',
      archivedNote: '已归档的对话不会自动删除，移入回收站后才开始计时。',
      archivedUpdated: '更新于 {time}',
      moveToTrash: '移入回收站',
      previewTitle: '移入回收站',
      previewLoading: '正在查找相关文件…',
      previewIntro: '移入回收站后保留 72 小时，期间可以恢复对话。',
      previewGroup: '包含 {n} 个关联对话，将一起移入回收站，并一起恢复。',
      previewFilesFound: '找到 {n} 个可能相关的文件或文件夹',
      previewFilesHint: '默认只选中对话中写入或运行期间检测到修改的文件，其他文件请核对后手动选择。',
      previewNoFiles: '没有找到相关文件，只将对话移入回收站。',
      previewKeepOnly: '只移入对话，保留全部文件',
      previewWithFiles: '移入回收站，已选 {n} 项待删除',
      previewScanNote: '删除文件时会再次检查；已发生变化或已不存在的文件不会自动删除。',
      previewExpired: '确认已过期，请重新打开预览。',
      previewConflict: '文件有变化，请重新确认。',
      trashDone: '已移入回收站，72 小时内可恢复',
      moving: '正在移入回收站…',
      restoreDone: '对话已恢复',
      restoreDoneNotes: '对话已恢复。{notes}',
      restoreFailed: '恢复失败：{error}',
      selectionFailed: '更新选择失败：{error}',
      purgePrepared: '永久删除所选对话',
      purgeSubtitle: '此操作无法撤销',
      purgeWarn: '将永久删除回收站中的对话记录和已选文件，删除后无法恢复。',
      purgeSummary: '共 {entries} 个对话；已选择 {files} 个文件、{dirs} 个文件夹，约 {size}。',
      purgeUnselected: '未勾选的文件会保留。',
      purgeFolders: '文件夹只会在为空时删除，不会连同其中的文件一起删除。',
      purgeCancel: '取消',
      purgeConfirm: '确认永久删除',
      purgeBusy: '正在删除…',
      purgeDone: '删除完成',
      purgePartial: '部分项目未完成，请查看回收站中的提示。',
      purgeMoreTitles: ' 等，共 {n} 个',
      listSeparator: '、',
      prepareFailed: '无法开始删除：{error}',
      close: '关闭',
      backToConversation: '返回对话',
      footerLabel: '回收站',
      rowActionLabel: '移入回收站',
      guideDescription: '查看回收站、已归档对话和相关文件',
      retention: '保留 72 小时',
      logTrash: '移入回收站',
      logRestore: '恢复对话',
      logPurge: '永久删除',
      logSelection: '更新选择',
      logRetry: '重试删除',
      logStatusSuccess: '成功',
      logStatusWarning: '需要注意',
      logStatusError: '失败',
      logStatusInfo: '信息',
      statTrash: '待删除',
      statArchived: '已归档',
      statFiles: '已选文件',
      statPending: '待处理',
      statSelected: '已选项目',
      cancel: '取消',
      selectedForDeletion: '将删除',
      sizeBytes: '{size}',
      refreshFailed: '刷新失败：{error}',
      panelOpenFailed: '无法打开回收站：{error}',
      panelRenderFailed: '回收站面板加载失败',
      refreshPage: '请刷新页面重试。',
    }

    const en = {
      title: 'Recycle bin',
      subtitle: 'Kept for 72 hours and recoverable. Unchecked items are not deleted.',
      tabTrash: 'Trash',
      tabArchived: 'Archived',
      tabLogs: 'Activity',
      searchTrash: 'Search title, workspace, or file path',
      searchArchived: 'Search archived conversations',
      refresh: 'Refresh',
      loading: 'Loading…',
      loadFailed: 'Could not load: {error}',
      noneSelected: 'No files selected',
      filesSelected: '{n} selected for deletion with the conversation',
      selectedForCleanup: '{n} selected for deletion',
      selectedUnavailable: '{n} more cannot be deleted',
      defaultKeepNote: 'By default, only files written in the conversation or changed while it was running are selected. Review and select any other files yourself.',
      emptyTrashTitle: 'The recycle bin is empty',
      emptyTrashBody: 'Use “Move to recycle bin” from a conversation row or from Archived.',
      emptyArchivedTitle: 'No archived conversations',
      emptyArchivedBody: 'Archived conversations appear here. The timer starts only after you move one to the recycle bin.',
      emptyLogs: 'No activity yet',
      emptySearch: 'No matches',
      workspaceFallback: 'No workspace',
      deletedAt: 'Moved: {time}',
      remaining: '{time} left',
      expiring: 'Deleting soon',
      dayHour: '{d}d {h}h',
      hourMinute: '{h}h {m}m',
      minute: '{m}m',
      members: '{n} linked conversations',
      wasArchived: 'Archived before move',
      expand: 'Show details',
      collapse: 'Hide details',
      restore: 'Restore conversation',
      restoring: 'Restoring…',
      purgeNow: 'Delete permanently',
      clearTrash: 'Empty recycle bin',
      clearLogs: 'Clear history',
      logsCleared: 'History cleared',
      filesMaster: 'Select all deletable items ({n})',
      selectAll: 'Select all',
      clearAll: 'Clear selection',
      candidatesTitle: 'Files ({n})',
      dirsGroup: 'Empty folders ({n})',
      candidatesEmpty: 'No related files or folders found',
      candidatesTruncated: 'Only the first 5,000 items are shown. The rest will not be deleted automatically.',
      dirNote: 'Folders are deleted only when empty. Their contents are never deleted recursively.',
      openLocation: 'Open location',
      unavailable: 'Unavailable',
      statusMissing: 'No longer exists',
      statusChanged: 'Changed',
      statusProtected: 'Cannot delete',
      statusAvailable: 'Unchanged',
      statusAvailableHint: 'This file or folder has not changed since it was last confirmed or discovered.',
      statusChangedHint: 'This file or folder differs from the last confirmation or discovery. It will not be deleted automatically.',
      statusMissingHint: 'The original location no longer contains this file or folder.',
      statusProtectedHint: 'This is no longer a regular file or folder, or it cannot be read, so it cannot be deleted.',
      reconfirm: 'Reconfirm',
      selected: 'Selected',
      evidenceWrite: 'Written in chat',
      evidenceRead: 'Read in chat',
      evidenceShell: 'Mentioned in a command',
      evidenceChanged: 'Changed in the workspace',
      evidenceReference: 'Shown in tool output',
      evidenceOther: 'Source unknown',
      evidenceWatch: 'Changed while running',
      evidenceTimeWindow: 'Inferred from modified time',
      uncertainTag: 'Needs review',
      select: 'Select',
      restoreSelected: 'Restore selected conversations',
      purgeSelected: 'Delete selected permanently',
      selectedCount: '{n} conversations selected',
      tasksTitle: 'Needs attention ({n})',
      taskNeedsReview: 'Needs another review',
      taskFailed: 'Delete failed',
      taskRetry: 'Retry',
      taskReconfirm: 'Confirm current file and delete',
      taskDismiss: 'Keep file',
      archivedNote: 'Archived conversations are not deleted automatically. The timer starts after you move one to the recycle bin.',
      archivedUpdated: 'Updated {time}',
      moveToTrash: 'Move to recycle bin',
      previewTitle: 'Move to recycle bin',
      previewLoading: 'Looking for related files…',
      previewIntro: 'After moving, the conversation is kept for 72 hours and can be restored during that time.',
      previewGroup: 'Includes {n} linked conversations. They are moved to the recycle bin and restored together.',
      previewFilesFound: 'Found {n} possibly related files or folders',
      previewFilesHint: 'By default, only files written in the conversation or changed while it was running are selected. Review and select any other files yourself.',
      previewNoFiles: 'No related files found. Only the conversation will be moved to the recycle bin.',
      previewKeepOnly: 'Move conversation only; keep all files',
      previewWithFiles: 'Move to recycle bin · {n} selected for deletion',
      previewScanNote: 'Files are checked again before deletion. Files that changed or no longer exist will not be deleted automatically.',
      previewExpired: 'Confirmation expired. Reopen the preview.',
      previewConflict: 'A file has changed. Please confirm again.',
      trashDone: 'Moved to the recycle bin. You can restore it within 72 hours.',
      moving: 'Moving to the recycle bin…',
      restoreDone: 'Conversation restored.',
      restoreDoneNotes: 'Conversation restored. {notes}',
      restoreFailed: 'Restore failed: {error}',
      selectionFailed: 'Could not update selection: {error}',
      purgePrepared: 'Permanently delete selected conversations',
      purgeSubtitle: 'This cannot be undone',
      purgeWarn: 'This permanently deletes the conversation records and selected files in the recycle bin. They cannot be recovered.',
      purgeSummary: '{entries} conversations; {files} files and {dirs} folders selected, about {size}.',
      purgeUnselected: 'Unchecked files are kept.',
      purgeFolders: 'Folders are deleted only when empty; their contents are never deleted recursively.',
      purgeCancel: 'Cancel',
      purgeConfirm: 'Delete permanently',
      purgeBusy: 'Deleting…',
      purgeDone: 'Deleted',
      purgePartial: 'Some items were not completed. Check the notice in the recycle bin.',
      purgeMoreTitles: ' and others ({n} total)',
      listSeparator: ', ',
      prepareFailed: 'Could not start deletion: {error}',
      close: 'Close',
      backToConversation: 'Back to conversation',
      footerLabel: 'Recycle bin',
      rowActionLabel: 'Move to recycle bin',
      guideDescription: 'Review conversations and related files in the recycle bin and Archived.',
      retention: 'Kept for 72 hours',
      logTrash: 'Moved to recycle bin',
      logRestore: 'Conversation restored',
      logPurge: 'Permanently deleted',
      logSelection: 'Selection changed',
      logRetry: 'Delete retry',
      logStatusSuccess: 'Success',
      logStatusWarning: 'Needs attention',
      logStatusError: 'Failed',
      logStatusInfo: 'Info',
      statTrash: 'Trash',
      statArchived: 'Archived',
      statFiles: 'Files selected',
      statPending: 'Needs attention',
      statSelected: 'Selected items',
      cancel: 'Cancel',
      selectedForDeletion: 'Will delete',
      sizeBytes: '{size}',
      refreshFailed: 'Refresh failed: {error}',
      panelOpenFailed: 'Could not open the recycle bin: {error}',
      panelRenderFailed: 'Could not load the recycle bin panel',
      refreshPage: 'Refresh the page and try again.',
    }

    const DICTS = { zh, en }
    const EVIDENCE = {
      write: ['evidenceWrite'], read: ['evidenceRead'], shell: ['evidenceShell'], changed: ['evidenceChanged'],
      watch: ['evidenceWatch'], 'time-window': ['evidenceTimeWindow'],
      reference: ['evidenceReference'], other: ['evidenceOther'],
    }

    // ── Styles ──
    const CSS = `
.crb-root { position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; height: 100%; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font: inherit; }
.crb-root.crb-page { height: auto; min-height: 100%; overflow: auto; }
.crb-inner { width: 100%; max-width: 920px; margin: 0 auto; padding: 22px; box-sizing: border-box; }
.crb-root.crb-right .crb-inner { max-width: none; height: 100%; padding: 14px; display: flex; flex-direction: column; overflow: hidden; }
.crb-right .crb-scroll { overflow-y: auto; overflow-x: hidden; padding-right: 4px; margin-right: -4px; }
.crb-header { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 14px; }
.crb-mark { width: 36px; height: 36px; border-radius: 11px; display: flex; align-items: center; justify-content: center; flex: none; color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); }
.crb-heading { min-width: 0; flex: 1; }
.crb-title { margin: 0; font-size: 17px; font-weight: 650; line-height: 1.3; letter-spacing: -.01em; }
.crb-subtitle { margin: 3px 0 0; font-size: 12px; line-height: 1.45; color: var(--dsw-alias-label-secondary); }
.crb-header-actions { display: flex; gap: 4px; align-items: center; flex: none; }
.crb-stats { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.crb-stat { display: inline-flex; align-items: center; gap: 5px; padding: 4px 8px; border-radius: 7px; font-size: 11px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); }
.crb-stat strong { color: var(--dsw-alias-label-primary); font-weight: 620; }
.crb-tabs { display: flex; align-items: center; flex-wrap: nowrap; gap: 2px; border-bottom: 1px solid var(--dsw-alias-border-l1); margin-bottom: 12px; flex: none; overflow-x: auto; }
.crb-tab { appearance: none; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12.5px; padding: 8px 10px 7px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; border-radius: 6px 6px 0 0; transition: color .15s ease, background .15s ease, border-color .15s ease; white-space: nowrap; flex: none; }
.crb-tab:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); }
.crb-tab[aria-selected="true"] { color: var(--dsw-alias-brand-primary); border-bottom-color: var(--dsw-alias-brand-primary); font-weight: 600; }
.crb-tab-count { font-size: 10px; min-width: 16px; padding: 1px 4px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); text-align: center; }
.crb-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
.crb-search { flex: 1; min-width: 150px; display: flex; align-items: center; gap: 6px; padding: 0 9px; height: 32px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); transition: border-color .15s ease; }
.crb-search:focus-within { border-color: var(--dsw-alias-brand-primary); }
.crb-search input { flex: 1; min-width: 0; appearance: none; border: 0; outline: 0; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; }
.crb-search input::placeholder { color: var(--dsw-alias-label-secondary); opacity: .8; }
.crb-btn { appearance: none; font: inherit; font-size: 12px; line-height: 1.2; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); padding: 6px 10px; display: inline-flex; align-items: center; justify-content: center; gap: 5px; cursor: pointer; white-space: nowrap; transition: background .15s ease, border-color .15s ease, transform .12s ease, opacity .15s ease; }
.crb-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-1); }
.crb-btn:active:not(:disabled) { transform: translateY(1px); }
.crb-btn:disabled { opacity: .46; cursor: not-allowed; }
.crb-btn.primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); font-weight: 600; }
.crb-btn.primary:hover:not(:disabled) { background: var(--dsw-alias-brand-primary); opacity: .9; }
.crb-btn.danger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-border-l2); background: transparent; }
.crb-btn.danger:hover:not(:disabled) { border-color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-1); }
.crb-btn.ghost { border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary); }
.crb-btn.ghost:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); border-color: transparent; }
.crb-btn.small { padding: 4px 7px; font-size: 11px; border-radius: 6px; }
.crb-icon-btn { appearance: none; width: 28px; height: 28px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; transition: background .15s ease, color .15s ease; }
.crb-icon-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.crb-icon-btn:disabled { opacity: .4; cursor: not-allowed; }
.crb-card { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; margin-bottom: 8px; overflow: hidden; transition: border-color .18s ease, transform .18s ease; animation: crb-rise .2s ease both; }
.crb-card:hover { border-color: var(--dsw-alias-border-l2); }
.crb-entry-head { display: flex; align-items: flex-start; gap: 8px; padding: 11px 10px 9px 11px; }
.crb-entry-main { flex: 1; min-width: 0; }
.crb-entry-title-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.crb-entry-title { margin: 0; font-size: 13.5px; font-weight: 620; line-height: 1.35; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.crb-badge { display: inline-flex; align-items: center; gap: 3px; padding: 2px 5px; border-radius: 5px; font-size: 10.5px; font-weight: 550; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); white-space: nowrap; }
.crb-badge.warn { color: var(--dsw-alias-state-warn-primary); }
.crb-badge.error { color: var(--dsw-alias-state-error-primary); }
.crb-badge.success { color: var(--dsw-alias-state-success-primary); }
.crb-badge.brand { color: var(--dsw-alias-brand-primary); }
.crb-meta { margin: 3px 0 0; font-size: 11px; color: var(--dsw-alias-label-secondary); line-height: 1.45; display: flex; flex-wrap: wrap; gap: 3px 8px; }
.crb-retention { display: flex; align-items: center; gap: 8px; margin: 6px 0 0; }
.crb-retention-track { flex: 1; height: 3px; border-radius: 3px; overflow: hidden; background: var(--dsw-alias-bg-layer-2); max-width: 240px; }
.crb-retention-fill { height: 100%; border-radius: 3px; background: var(--dsw-alias-brand-primary); transition: width .45s ease; }
.crb-retention-text { font-size: 10.5px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.crb-entry-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 0 11px 10px; }
.crb-entry-actions .crb-spacer { flex: 1; }
.crb-details-toggle { margin-left: auto; }
.crb-candidate-wrap { border-top: 1px solid var(--dsw-alias-border-l1); padding: 9px 11px 11px; background: var(--dsw-alias-bg-base); animation: crb-rise .18s ease both; }
.crb-candidate-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 5px; }
.crb-hint { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.crb-hint.warn { color: var(--dsw-alias-state-warn-primary); }
.crb-candidate-list { margin-top: 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; overflow: hidden; max-height: 270px; overflow-y: auto; }
.crb-candidate { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-areas: "check body" ". actions"; align-items: start; column-gap: 7px; row-gap: 4px; padding: 7px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.crb-candidate:last-child { border-bottom: 0; }
.crb-candidate:hover { background: var(--dsw-alias-bg-layer-1); }
.crb-candidate > input[type="checkbox"] { grid-area: check; accent-color: var(--dsw-alias-brand-primary); cursor: pointer; margin-top: 2px; }
.crb-entry-check { accent-color: var(--dsw-alias-brand-primary); cursor: pointer; margin-top: 2px; }
.crb-candidate-body { grid-area: body; min-width: 0; }
.crb-candidate-name { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font-size: 12px; font-weight: 550; }
.crb-candidate-path { font-size: 11px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; line-height: 1.4; margin-top: 1px; }
.crb-candidate-actions { grid-area: actions; justify-self: end; display: flex; flex-direction: row; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 6px; }
.crb-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.crb-tag { font-size: 10px; padding: 1px 4px; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.crb-tag.status { font-size: 11.5px; font-weight: 600; padding: 2px 5px; }
.crb-tag.brand { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.crb-tag.warn { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
.crb-tag.error { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.crb-group-title { display: flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-secondary); margin: 10px 0 4px; }
.crb-bulk-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px; margin-bottom: 8px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); animation: crb-rise .16s ease both; }
.crb-bulk-bar span { font-size: 12px; margin-right: auto; }
.crb-empty { text-align: center; padding: 38px 16px; color: var(--dsw-alias-label-secondary); border: 1px dashed var(--dsw-alias-border-l1); border-radius: 12px; margin-top: 4px; }
.crb-empty-icon { width: 42px; height: 42px; margin: 0 auto 9px; border-radius: 13px; display: flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1); }
.crb-empty h3 { margin: 0; font-size: 13px; color: var(--dsw-alias-label-primary); font-weight: 600; }
.crb-empty p { margin: 5px auto 0; font-size: 11.5px; line-height: 1.55; max-width: 370px; }
.crb-archive-card { display: flex; align-items: center; gap: 8px; padding: 10px 11px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); margin-bottom: 7px; animation: crb-rise .18s ease both; }
.crb-archive-card .crb-entry-main { flex: 1; min-width: 0; }
.crb-log { display: flex; gap: 8px; padding: 8px 2px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.crb-log:last-child { border-bottom: 0; }
.crb-log-dot { width: 6px; height: 6px; margin-top: 5px; flex: none; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.crb-log-dot.success { background: var(--dsw-alias-state-success-primary); }
.crb-log-dot.warning { background: var(--dsw-alias-state-warn-primary); }
.crb-log-dot.error { background: var(--dsw-alias-state-error-primary); }
.crb-log-body { flex: 1; min-width: 0; }
.crb-log-title { font-size: 12px; font-weight: 550; display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.crb-log-message { font-size: 11.5px; color: var(--dsw-alias-label-secondary); line-height: 1.5; margin-top: 2px; overflow-wrap: anywhere; }
.crb-log-time { font-size: 10.5px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.crb-task { border: 1px solid var(--dsw-alias-danger-border, var(--dsw-alias-border-l2)); border-radius: 10px; padding: 9px 10px; margin-top: 7px; background: var(--dsw-alias-bg-layer-1); }
.crb-task-head { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; }
.crb-task-path { font-size: 10.5px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; margin-top: 3px; }
.crb-task-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 7px; }
.crb-footer-action { appearance: none; height: 32px; min-width: 32px; padding: 0 7px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); display: inline-flex; align-items: center; justify-content: center; gap: 6px; font: inherit; font-size: 12px; cursor: pointer; position: relative; transition: background .15s ease, color .15s ease; }
.crb-footer-action:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.crb-footer-label { white-space: nowrap; }
.crb-footer-count { font-size: 9.5px; min-width: 14px; height: 14px; line-height: 14px; padding: 0 3px; text-align: center; border-radius: 7px; color: var(--dsw-alias-bg-base); background: var(--dsw-alias-brand-primary); font-weight: 650; }
.crb-row-action { width: 24px; height: 24px; border-radius: 6px; }
.crb-backdrop { position: fixed; inset: 0; z-index: 100000; display: flex; align-items: center; justify-content: center; padding: 20px; box-sizing: border-box; background: color-mix(in srgb, var(--dsw-alias-label-primary) 26%, transparent); backdrop-filter: blur(3px); animation: crb-fade .16s ease both; }
.crb-modal { width: min(720px, 100%); max-height: min(84vh, 760px); display: flex; flex-direction: column; background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 15px; box-shadow: 0 18px 52px color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent); overflow: hidden; animation: crb-modal-in .2s ease both; }
.crb-modal:focus { outline: none; }
.crb-modal-head { display: flex; align-items: flex-start; gap: 10px; padding: 16px 17px 10px; }
.crb-modal-head .crb-heading { flex: 1; }
.crb-modal-body { padding: 4px 17px 14px; overflow-y: auto; }
.crb-modal-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 7px; padding: 11px 17px 15px; border-top: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.crb-callout { display: flex; align-items: flex-start; gap: 8px; padding: 9px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; background: var(--dsw-alias-bg-layer-1); font-size: 12px; line-height: 1.55; margin: 8px 0; }
.crb-callout.brand { border-color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-callout.warn { border-color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 9%, var(--dsw-alias-bg-layer-1)); }
.crb-callout.danger { border-color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-callout svg { flex: none; margin-top: 2px; }
.crb-preview-head { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 6px; }
.crb-preview-title { font-size: 13.5px; font-weight: 620; line-height: 1.4; overflow-wrap: anywhere; }
.crb-preview-list { border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; overflow: hidden; max-height: 280px; overflow-y: auto; margin-top: 8px; }
.crb-preview-list .crb-candidate:last-child { border-bottom: 0; }
.crb-toast { position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%); z-index: 100001; padding: 9px 13px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); font-size: 12px; box-shadow: 0 8px 24px color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent); animation: crb-toast-in .2s ease both; max-width: min(480px, calc(100vw - 32px)); text-align: center; }
.crb-toast.error { border-color: var(--dsw-alias-state-error-primary); }
.crb-link { appearance: none; border: 0; background: transparent; padding: 0; color: var(--dsw-alias-brand-primary); font: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.crb-muted { color: var(--dsw-alias-label-secondary); }
.crb-right .crb-header { margin-bottom: 4px; justify-content: flex-end; }
.crb-right .crb-header > .crb-mark, .crb-right .crb-header > .crb-heading { display: none; }
.crb-right .crb-entry-title { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.crb-right .crb-candidate { flex-wrap: wrap; }
.crb-right .crb-candidate-actions { flex-direction: row; flex-wrap: wrap; align-items: center; width: 100%; padding-left: 21px; margin-top: -2px; }
.crb-right .crb-inner { padding-top: 14px; }
.crb-right .crb-tab { padding: 8px 7px 7px; gap: 4px; font-size: 12px; }
.crb-right .crb-tab > svg { display: none; }
.crb-right .crb-tab-count { min-width: 15px; padding: 1px 3px; }
@keyframes crb-rise { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
@keyframes crb-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes crb-modal-in { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: translateY(0) scale(1); } }
@keyframes crb-toast-in { from { opacity: 0; transform: translate(-50%, 8px); } to { opacity: 1; transform: translate(-50%, 0); } }
@media (max-width: 520px) { .crb-inner { padding: 14px; } .crb-modal-foot { align-items: stretch; } .crb-modal-foot .crb-btn { flex: 1; } }
@media (prefers-reduced-motion: reduce) { .crb-root *, .crb-backdrop, .crb-modal { animation: none !important; transition: none !important; } }

/* Wide page and in-conversation rail share tokens but use different density */
.crb-inner { max-width: 1120px; padding: 28px; }
.crb-root.crb-page .crb-header { padding: 0; margin-bottom: 16px; border: 0; border-radius: 0; background: transparent; }
.crb-mark { width: 36px; height: 36px; border-radius: 11px; color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l1); }
.crb-page .crb-title { font-size: 17px; letter-spacing: -.01em; }
.crb-page .crb-subtitle { margin-top: 3px; font-size: 12px; }
.crb-stats { gap: 8px; margin-bottom: 14px; }
.crb-stat { flex-direction: column; align-items: flex-start; justify-content: center; gap: 2px; min-width: 92px; padding: 8px 11px; border-radius: 10px; font-size: 11px; line-height: 1.25; }
.crb-stat strong { font-size: 17px; line-height: 1.15; font-weight: 650; }
.crb-stat.trash { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 32%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-layer-1)); }
.crb-stat.archived { border-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 28%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-label-secondary) 5%, var(--dsw-alias-bg-layer-1)); }
.crb-stat.selected { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 34%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 7%, var(--dsw-alias-bg-layer-1)); }
.crb-stat.pending { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 9%, var(--dsw-alias-bg-layer-1)); }
.crb-stat.retention { flex-direction: row; align-items: center; gap: 5px; color: var(--dsw-alias-label-secondary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1)); }
.crb-tabs { gap: 4px; margin-bottom: 12px; padding-bottom: 1px; }
.crb-tab { padding: 8px 11px 7px; border: 1px solid transparent; border-bottom: 2px solid transparent; border-radius: 8px 8px 4px 4px; font-size: 12.5px; }
.crb-tab:hover { background: var(--dsw-alias-bg-layer-2); }
.crb-tab[aria-selected="true"] { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent); border-bottom-color: var(--dsw-alias-brand-primary); }
.crb-tab-count { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 10%, var(--dsw-alias-bg-layer-2)); }
.crb-toolbar { margin-bottom: 12px; }
.crb-search { height: 36px; padding: 0 11px; border-color: var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.crb-search:focus-within { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 62%, var(--dsw-alias-border-l2)); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); }
.crb-search input { font-size: 13px; }
.crb-btn { padding: 7px 11px; border-radius: 8px; font-size: 12.5px; font-weight: 520; }
.crb-btn:hover:not(:disabled) { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, var(--dsw-alias-bg-layer-2)); }
.crb-btn:focus-visible, .crb-tab:focus-visible, .crb-icon-btn:focus-visible, .crb-footer-action:focus-visible, .crb-search input:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 72%, transparent); outline-offset: 2px; }
.crb-btn.danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 4%, transparent); }
.crb-btn.danger:hover:not(:disabled) { border-color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.danger.strong { font-weight: 620; background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 58%, var(--dsw-alias-border-l2)); }
.crb-btn.location { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 78%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, var(--dsw-alias-bg-layer-1)); font-weight: 650; }
.crb-btn.location:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, var(--dsw-alias-bg-layer-1)); }
/* Action semantics: green restores safely, red is irreversible, amber needs review, blue reveals a location. */
.crb-btn.info { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 44%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-layer-1)); font-weight: 600; }
.crb-btn.info:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.safe { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 48%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 7%, var(--dsw-alias-bg-layer-1)); font-weight: 650; }
.crb-btn.safe:hover:not(:disabled) { border-color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.warn { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, var(--dsw-alias-bg-layer-1)); font-weight: 600; }
.crb-btn.warn:hover:not(:disabled) { border-color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 13%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.warn.strong { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 15%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 62%, var(--dsw-alias-border-l2)); font-weight: 650; }
.crb-btn.small { padding: 5px 8px; font-size: 11.5px; border-radius: 7px; }
.crb-btn.location.small { padding: 6px 10px; font-size: 12.5px; }
.crb-root.crb-page .crb-entries { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 12px; align-items: start; }
.crb-root.crb-page .crb-entries .crb-card:only-child { grid-column: 1 / -1; }
.crb-root.crb-page .crb-entries .crb-card { margin-bottom: 0; }
.crb-root.crb-right .crb-entries { display: flex; flex-direction: column; gap: 8px; }
.crb-card { margin-bottom: 10px; border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, var(--dsw-alias-border-l1)); border-left: 3px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 4%, var(--dsw-alias-bg-layer-1)); }
.crb-card:hover { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, var(--dsw-alias-border-l2)); border-left-color: var(--dsw-alias-brand-primary); }
.crb-root.crb-right .crb-card { margin-bottom: 0; }
.crb-entry-head { padding: 12px 12px 10px; gap: 8px; }
.crb-entry-title { font-size: 14.5px; }
.crb-root.crb-right .crb-entry-title { font-size: 13.5px; line-height: 1.45; }
.crb-root.crb-right .crb-entry-title-line { align-items: flex-start; flex-wrap: wrap; gap: 5px 6px; }
.crb-badge { padding: 2px 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; font-size: 11px; font-weight: 600; }
.crb-badge.brand { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, var(--dsw-alias-border-l1)); }
.crb-badge.warn { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 34%, var(--dsw-alias-border-l1)); }
.crb-badge.error { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 32%, var(--dsw-alias-border-l1)); }
.crb-badge.success { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 9%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, var(--dsw-alias-border-l1)); }
.crb-meta { margin-top: 4px; font-size: 11.5px; gap: 3px 9px; }
.crb-retention { margin-top: 8px; }
.crb-retention-track { height: 4px; }
.crb-retention-text { font-size: 11.5px; }
.crb-entry-actions { padding: 0 12px 11px; gap: 7px; }
.crb-right .crb-entry-actions { padding: 0 11px 12px; }
.crb-candidate-wrap { padding: 11px 12px 12px; border-top-color: var(--dsw-alias-border-l2); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 46%, var(--dsw-alias-bg-base)); }
.crb-right .crb-candidate-wrap { padding: 11px 10px 12px; }
.crb-hint { font-size: 11.5px; }
.crb-right .crb-hint { font-size: 11.5px; }
.crb-candidate-toolbar { gap: 8px; margin-bottom: 8px; }
.crb-candidate-list { margin-top: 7px; border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
.crb-candidate { padding: 9px 10px; gap: 7px; border-bottom-color: var(--dsw-alias-border-l1); }
.crb-candidate:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 4%, var(--dsw-alias-bg-layer-1)); }
.crb-candidate-name { font-size: 12.5px; gap: 6px; }
.crb-candidate-path { font-size: 11.5px; }
.crb-tags { gap: 5px; margin-top: 6px; }
.crb-tag { font-size: 10.5px; padding: 2px 6px; border-radius: 5px; background: color-mix(in srgb, var(--dsw-alias-label-secondary) 4%, var(--dsw-alias-bg-layer-2)); }
.crb-tag.status { font-size: 11.5px; font-weight: 650; }
.crb-tag.brand { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1)); }
.crb-tag.warn { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-1)); }
.crb-tag.error { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, var(--dsw-alias-bg-layer-1)); }
.crb-tag.success { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 38%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 9%, var(--dsw-alias-bg-layer-1)); }
.crb-group-title { margin: 11px 0 5px; font-size: 11.5px; }
.crb-candidate-wrap .crb-group-title { color: var(--dsw-alias-label-primary); }
.crb-bulk-bar { padding: 9px 10px; border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 32%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-empty { padding: 40px 18px; border-color: var(--dsw-alias-border-l2); background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 65%, transparent); }
.crb-empty-icon { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, var(--dsw-alias-bg-layer-1)); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-brand-primary); }
.crb-root.crb-page .crb-archive-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 10px; }
.crb-root.crb-right .crb-archive-list { display: flex; flex-direction: column; gap: 8px; }
.crb-archive-card { margin-bottom: 0; border-color: var(--dsw-alias-border-l2); border-left: 3px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-label-secondary) 4%, var(--dsw-alias-bg-layer-1)); gap: 10px; padding: 11px 12px; }
.crb-root.crb-right .crb-archive-card { flex-wrap: wrap; padding: 11px 10px; }
.crb-root.crb-right .crb-archive-card > .crb-btn { margin-left: auto; }
.crb-log { align-items: flex-start; padding: 10px 11px; margin-bottom: 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-layer-1); }
.crb-log:last-child { border-bottom: 1px solid var(--dsw-alias-border-l1); margin-bottom: 0; }
.crb-log-dot { width: 7px; height: 7px; margin-top: 5px; }
.crb-log-title { font-size: 12.5px; }
.crb-log-message { font-size: 12px; }
.crb-task { padding: 11px 12px; margin-top: 8px; border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 36%, var(--dsw-alias-border-l2)); border-left: 3px solid var(--dsw-alias-state-warn-primary); border-radius: 11px; background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.crb-task.failed { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 36%, var(--dsw-alias-border-l2)); border-left-color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.crb-task-head { flex-wrap: wrap; font-size: 13px; gap: 6px; }
.crb-task-path { margin-top: 5px; font-size: 11.5px; }
.crb-task-actions { margin-top: 9px; gap: 7px; }
.crb-modal-head { padding: 16px 18px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.crb-modal-body { padding: 12px 18px 16px; }
.crb-callout { padding: 10px 11px; border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); font-size: 12px; }
.crb-callout.brand { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 42%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-callout.warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 9%, var(--dsw-alias-bg-layer-1)); }
.crb-callout.danger { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-preview-title { font-size: 14px; }
.crb-preview-list { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
.crb-icon-btn { width: 30px; height: 30px; border: 1px solid transparent; border-radius: 8px; }
.crb-icon-btn:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
.crb-right .crb-header { margin-bottom: 2px; }
.crb-right .crb-header .crb-icon-btn { border-color: var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.crb-right .crb-inner { padding: 11px 14px 16px; }
.crb-right .crb-stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin-bottom: 10px; }
.crb-right .crb-stat { min-width: 0; padding: 7px 9px; border-radius: 9px; }
.crb-right .crb-stat strong { font-size: 15px; }
.crb-right .crb-tab { padding: 8px 8px 7px; gap: 4px; font-size: 12.5px; }
.crb-right .crb-tab > svg { display: none; }
.crb-right .crb-tab-count { min-width: 16px; padding: 1px 4px; }
.crb-right .crb-candidate-actions { justify-self: end; justify-content: flex-end; width: auto; padding-left: 0; margin-top: 0; gap: 6px; }
.crb-right .crb-btn { padding: 7px 10px; font-size: 12.5px; }
.crb-right .crb-btn.small { padding: 6px 9px; font-size: 12px; }
@media (orientation: portrait) {
  .crb-root.crb-page .crb-inner { max-width: 760px; padding: 18px; }
  .crb-page .crb-title { font-size: 17px; }
  .crb-root.crb-page .crb-entries, .crb-root.crb-page .crb-archive-list { grid-template-columns: 1fr; }
}
@media (max-width: 520px) {
  .crb-inner, .crb-root.crb-page .crb-inner { padding: 14px; }
  .crb-page .crb-title { font-size: 16px; }
}

/* Final balance: first-version information density, softer text and compact inline indicators */
.crb-root { color: color-mix(in srgb, var(--dsw-alias-label-primary) 78%, var(--dsw-alias-label-secondary)); }
.crb-title, .crb-entry-title, .crb-preview-title { color: color-mix(in srgb, var(--dsw-alias-label-primary) 86%, var(--dsw-alias-label-secondary)); }
.crb-btn { color: color-mix(in srgb, var(--dsw-alias-label-primary) 82%, var(--dsw-alias-label-secondary)); }
.crb-btn.primary { color: var(--dsw-alias-bg-base); }
.crb-stat strong { color: color-mix(in srgb, var(--dsw-alias-label-primary) 84%, var(--dsw-alias-label-secondary)); }
.crb-root.crb-page .crb-inner { max-width: 1040px; padding: 24px 28px; }
.crb-header-actions { gap: 6px; }
.crb-close-panel { height: 34px; padding: 0 11px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: color-mix(in srgb, var(--dsw-alias-label-primary) 82%, var(--dsw-alias-label-secondary)); font-size: 12.5px; font-weight: 600; }
.crb-close-panel:hover:not(:disabled) { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 52%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.crb-root.crb-right .crb-header { margin-bottom: 10px; justify-content: flex-start; align-items: center; gap: 10px; }
.crb-root.crb-right .crb-header > .crb-mark { display: flex; width: 32px; height: 32px; border-radius: 10px; }
.crb-root.crb-right .crb-header > .crb-heading { display: block; }
.crb-root.crb-right .crb-title { font-size: 16px; }
.crb-root.crb-right .crb-subtitle { margin-top: 2px; font-size: 11.5px; line-height: 1.35; }
.crb-root.crb-right .crb-header .crb-icon-btn { border-color: var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.crb-stats { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 12px; }
.crb-stat { flex-direction: row; align-items: center; justify-content: flex-start; gap: 5px; width: auto; min-width: 0; padding: 5px 8px; border-radius: 7px; font-size: 11.5px; line-height: 1.2; }
.crb-stat strong { font-size: 12px; line-height: 1.2; font-weight: 650; }
.crb-stat.trash { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 27%, var(--dsw-alias-border-l1)); }
.crb-stat.archived { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 4%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 24%, var(--dsw-alias-border-l1)); }
.crb-stat.selected { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 5%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 28%, var(--dsw-alias-border-l1)); }
.crb-stat.pending { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 6%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 32%, var(--dsw-alias-border-l1)); }
.crb-stat.retention { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 3%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, var(--dsw-alias-border-l1)); }
.crb-root.crb-right .crb-stats { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.crb-root.crb-right .crb-stat { padding: 5px 7px; border-radius: 7px; font-size: 11px; }
.crb-root.crb-right .crb-stat strong { font-size: 11.5px; }
.crb-tabs { gap: 2px; margin-bottom: 12px; padding-bottom: 0; }
.crb-tab { padding: 8px 10px 7px; border: 0; border-bottom: 2px solid transparent; border-radius: 6px 6px 0 0; font-size: 12.5px; }
.crb-tab:hover { background: var(--dsw-alias-bg-layer-1); }
.crb-tab[aria-selected="true"] { color: var(--dsw-alias-brand-primary); background: transparent; border-color: transparent; border-bottom-color: var(--dsw-alias-brand-primary); }
.crb-search { height: 34px; border-radius: 9px; }
.crb-card { margin-bottom: 8px; border: 1px solid var(--dsw-alias-border-l2); border-left: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); box-shadow: none; }
.crb-card:hover { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, var(--dsw-alias-border-l2)); border-left-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, var(--dsw-alias-border-l2)); }
.crb-root.crb-page .crb-entries { display: flex; flex-direction: column; align-items: stretch; gap: 8px; }
.crb-root.crb-page .crb-entries .crb-card:only-child { grid-column: auto; }
.crb-root.crb-page .crb-archive-list { display: flex; flex-direction: column; gap: 8px; }
.crb-archive-card { margin-bottom: 0; border: 1px solid var(--dsw-alias-border-l2); border-left: 1px solid var(--dsw-alias-border-l2); border-radius: 11px; background: var(--dsw-alias-bg-layer-1); }
.crb-candidate-wrap { background: var(--dsw-alias-bg-base); }
@media (orientation: portrait) {
  .crb-root.crb-page .crb-inner { max-width: 760px; padding: 18px; }
  .crb-page .crb-title { font-size: 17px; }
}
@media (max-width: 520px) {
  .crb-inner, .crb-root.crb-page .crb-inner { padding: 14px; }
  .crb-page .crb-title { font-size: 16px; }
  .crb-root.crb-right .crb-subtitle { display: none; }
}

/* Low-chroma tint palette: keep each hue recognizable and soften it only slightly. No gradients. */
.crb-root, .crb-footer-action, .crb-backdrop, .crb-toast {
  --crb-safe: color-mix(in srgb, var(--dsw-alias-state-success-primary) 86%, var(--dsw-alias-label-secondary));
  --crb-danger: color-mix(in srgb, var(--dsw-alias-state-error-primary) 84%, var(--dsw-alias-label-secondary));
  --crb-warn: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 82%, var(--dsw-alias-label-secondary));
  --crb-info: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary)) 86%, var(--dsw-alias-label-secondary));
  --crb-rose: color-mix(in srgb, color-mix(in srgb, var(--dsw-alias-state-error-primary) 64%, var(--dsw-alias-state-warn-primary)) 84%, var(--dsw-alias-label-secondary));
  --crb-mauve: color-mix(in srgb, color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary)) 54%, var(--dsw-alias-state-error-primary)) 82%, var(--dsw-alias-label-secondary));
  --crb-teal: color-mix(in srgb, color-mix(in srgb, var(--dsw-alias-state-success-primary) 52%, var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary))) 84%, var(--dsw-alias-label-secondary));
}

/* Header, summary chips and tabs use separate faint washes */
.crb-mark { color: var(--crb-info); background: color-mix(in srgb, var(--crb-info) 13%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--crb-info) 32%, var(--dsw-alias-border-l1)); }
.crb-modal .crb-mark { background: color-mix(in srgb, currentColor 12%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, currentColor 30%, var(--dsw-alias-border-l1)); }
.crb-archive-card .crb-mark { color: var(--crb-mauve); background: color-mix(in srgb, var(--crb-mauve) 13%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--crb-mauve) 30%, var(--dsw-alias-border-l1)); }

.crb-stat.trash { color: var(--crb-rose); background: color-mix(in srgb, var(--crb-rose) 7%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--crb-rose) 30%, var(--dsw-alias-border-l1)); }
.crb-stat.archived { color: var(--crb-mauve); background: color-mix(in srgb, var(--crb-mauve) 7%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--crb-mauve) 28%, var(--dsw-alias-border-l1)); }
.crb-stat.selected { color: var(--crb-safe); background: color-mix(in srgb, var(--crb-safe) 7%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--crb-safe) 30%, var(--dsw-alias-border-l1)); }
.crb-stat.pending { color: var(--crb-warn); background: color-mix(in srgb, var(--crb-warn) 8%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--crb-warn) 32%, var(--dsw-alias-border-l1)); }
.crb-stat.retention { color: var(--crb-teal); background: color-mix(in srgb, var(--crb-teal) 7%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--crb-teal) 26%, var(--dsw-alias-border-l1)); }
.crb-stat.trash strong { color: color-mix(in srgb, var(--crb-rose) 84%, var(--dsw-alias-label-primary)); }
.crb-stat.archived strong { color: color-mix(in srgb, var(--crb-mauve) 84%, var(--dsw-alias-label-primary)); }
.crb-stat.selected strong { color: color-mix(in srgb, var(--crb-safe) 84%, var(--dsw-alias-label-primary)); }
.crb-stat.pending strong { color: color-mix(in srgb, var(--crb-warn) 84%, var(--dsw-alias-label-primary)); }

.crb-tab[aria-selected="true"] { color: var(--crb-info); background: color-mix(in srgb, var(--crb-info) 6%, transparent); border-bottom-color: color-mix(in srgb, var(--crb-info) 76%, var(--dsw-alias-border-l2)); }
.crb-tab:nth-child(1) .crb-tab-count { color: var(--crb-rose); background: color-mix(in srgb, var(--crb-rose) 10%, var(--dsw-alias-bg-layer-1)); }
.crb-tab:nth-child(2) .crb-tab-count { color: var(--crb-mauve); background: color-mix(in srgb, var(--crb-mauve) 10%, var(--dsw-alias-bg-layer-1)); }
.crb-tab:nth-child(3) .crb-tab-count { color: var(--crb-teal); background: color-mix(in srgb, var(--crb-teal) 10%, var(--dsw-alias-bg-layer-1)); }

/* Controls: muted outlines with only a light tint inside */
.crb-search { border-color: color-mix(in srgb, var(--crb-info) 20%, var(--dsw-alias-border-l2)); background: var(--dsw-alias-bg-layer-1); }
.crb-search:focus-within { border-color: color-mix(in srgb, var(--crb-info) 64%, var(--dsw-alias-border-l2)); box-shadow: 0 0 0 2px color-mix(in srgb, var(--crb-info) 12%, transparent); }
.crb-search > svg { color: var(--crb-info); }
.crb-btn { color: color-mix(in srgb, var(--dsw-alias-label-primary) 82%, var(--dsw-alias-label-secondary)); border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
.crb-btn:hover:not(:disabled) { border-color: color-mix(in srgb, var(--crb-info) 44%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 6%, var(--dsw-alias-bg-layer-2)); }
.crb-btn:focus-visible, .crb-tab:focus-visible, .crb-icon-btn:focus-visible, .crb-footer-action:focus-visible, .crb-search input:focus-visible { outline-color: color-mix(in srgb, var(--crb-info) 70%, transparent); }
.crb-btn.info { color: var(--crb-info); border-color: color-mix(in srgb, var(--crb-info) 42%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.info:hover:not(:disabled) { border-color: color-mix(in srgb, var(--crb-info) 72%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 14%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.safe { color: var(--crb-safe); border-color: color-mix(in srgb, var(--crb-safe) 44%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-safe) 9%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.safe:hover:not(:disabled) { border-color: color-mix(in srgb, var(--crb-safe) 72%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-safe) 15%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.warn { color: var(--crb-warn); border-color: color-mix(in srgb, var(--crb-warn) 44%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-warn) 9%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.warn:hover:not(:disabled) { border-color: color-mix(in srgb, var(--crb-warn) 72%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-warn) 15%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.warn.strong { border-color: color-mix(in srgb, var(--crb-warn) 56%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-warn) 16%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.danger { color: var(--crb-danger); border-color: color-mix(in srgb, var(--crb-danger) 42%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-danger) 7%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.danger:hover:not(:disabled) { border-color: color-mix(in srgb, var(--crb-danger) 72%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-danger) 13%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.danger.strong { border-color: color-mix(in srgb, var(--crb-danger) 56%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-danger) 14%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.location { color: var(--crb-info); border-color: color-mix(in srgb, var(--crb-info) 58%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 14%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.location:hover:not(:disabled) { border-color: color-mix(in srgb, var(--crb-info) 80%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 19%, var(--dsw-alias-bg-layer-1)); }
.crb-btn.primary { color: var(--dsw-alias-bg-base); border-color: color-mix(in srgb, var(--crb-info) 78%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 86%, var(--crb-teal)); }
.crb-btn.primary:hover:not(:disabled) { border-color: var(--crb-info); background: color-mix(in srgb, var(--crb-info) 94%, var(--crb-teal)); opacity: .94; }
.crb-close-panel:hover:not(:disabled) { border-color: color-mix(in srgb, var(--crb-info) 42%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 6%, var(--dsw-alias-bg-layer-1)); }
.crb-icon-btn:hover:not(:disabled) { border-color: color-mix(in srgb, var(--crb-info) 30%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 6%, var(--dsw-alias-bg-layer-2)); color: var(--crb-info); }
.crb-footer-action:hover { color: var(--crb-info); background: color-mix(in srgb, var(--crb-info) 7%, transparent); }
.crb-footer-action > * { pointer-events: none; }
.crb-footer-count { background: var(--crb-rose); color: var(--dsw-alias-bg-base); }

/* DSH-style neutral surfaces with color concentrated on controls, tags and indicators */
.crb-card { background: var(--dsw-alias-bg-layer-1); border-color: color-mix(in srgb, var(--crb-info) 22%, var(--dsw-alias-border-l2)); }
.crb-card:hover { background: color-mix(in srgb, var(--crb-info) 2%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--crb-info) 40%, var(--dsw-alias-border-l2)); }
.crb-candidate-wrap { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 46%, var(--dsw-alias-bg-base)); border-top-color: color-mix(in srgb, var(--crb-info) 22%, var(--dsw-alias-border-l2)); }
.crb-candidate-list { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
.crb-candidate:hover { background: color-mix(in srgb, var(--crb-info) 5%, var(--dsw-alias-bg-layer-1)); }
.crb-candidate > input[type="checkbox"], .crb-entry-check { accent-color: var(--crb-info); }
.crb-retention-fill { background: var(--crb-teal); }
.crb-retention-track { background: color-mix(in srgb, var(--crb-teal) 12%, var(--dsw-alias-bg-layer-2)); }
.crb-archive-card { background: color-mix(in srgb, var(--crb-mauve) 4%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--crb-mauve) 24%, var(--dsw-alias-border-l2)); }
.crb-bulk-bar { border-color: color-mix(in srgb, var(--crb-info) 28%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--crb-info) 6%, var(--dsw-alias-bg-layer-1)); }
.crb-empty-icon { color: var(--crb-info); border-color: color-mix(in srgb, var(--crb-info) 26%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--crb-info) 9%, var(--dsw-alias-bg-layer-1)); }

/* Labels: green means safe/unchanged, rose means destructive, amber needs review, blue is location */
.crb-badge { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 5%, var(--dsw-alias-bg-layer-2)); border-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 20%, var(--dsw-alias-border-l1)); }
.crb-badge.brand, .crb-tag.brand { color: var(--crb-info); border-color: color-mix(in srgb, var(--crb-info) 34%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--crb-info) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-badge.success, .crb-tag.success { color: var(--crb-safe); border-color: color-mix(in srgb, var(--crb-safe) 34%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--crb-safe) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-badge.warn, .crb-tag.warn { color: var(--crb-warn); border-color: color-mix(in srgb, var(--crb-warn) 36%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--crb-warn) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-badge.error, .crb-tag.error { color: var(--crb-danger); border-color: color-mix(in srgb, var(--crb-danger) 34%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--crb-danger) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-badge.mauve { color: var(--crb-mauve); border-color: color-mix(in srgb, var(--crb-mauve) 34%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--crb-mauve) 8%, var(--dsw-alias-bg-layer-1)); }
.crb-tag { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 3%, var(--dsw-alias-bg-layer-2)); border-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 18%, var(--dsw-alias-border-l1)); }
.crb-callout.brand { border-color: color-mix(in srgb, var(--crb-info) 34%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 6%, var(--dsw-alias-bg-layer-1)); }
.crb-callout.warn { border-color: color-mix(in srgb, var(--crb-warn) 34%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-warn) 7%, var(--dsw-alias-bg-layer-1)); }
.crb-callout.danger { border-color: color-mix(in srgb, var(--crb-danger) 34%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-danger) 7%, var(--dsw-alias-bg-layer-1)); }

/* Review tasks, activity cards and dialogs */
.crb-task { border-color: color-mix(in srgb, var(--crb-warn) 28%, var(--dsw-alias-border-l2)); border-left-color: var(--crb-warn); background: color-mix(in srgb, var(--crb-warn) 6%, var(--dsw-alias-bg-layer-1)); }
.crb-task.failed { border-color: color-mix(in srgb, var(--crb-danger) 28%, var(--dsw-alias-border-l2)); border-left-color: var(--crb-danger); background: color-mix(in srgb, var(--crb-danger) 6%, var(--dsw-alias-bg-layer-1)); }
.crb-task-head > svg { color: var(--crb-warn); }
.crb-task.failed .crb-task-head > svg { color: var(--crb-danger); }
.crb-log { background: var(--dsw-alias-bg-layer-1); border-color: var(--dsw-alias-border-l1); }
.crb-log.success { border-color: color-mix(in srgb, var(--crb-safe) 26%, var(--dsw-alias-border-l1)); }
.crb-log.warning { border-color: color-mix(in srgb, var(--crb-warn) 28%, var(--dsw-alias-border-l1)); }
.crb-log.error { border-color: color-mix(in srgb, var(--crb-danger) 28%, var(--dsw-alias-border-l1)); }
.crb-log-dot { background: var(--crb-info); }
.crb-log-dot.success { background: var(--crb-safe); }
.crb-log-dot.warning { background: var(--crb-warn); }
.crb-log-dot.error { background: var(--crb-danger); }
.crb-modal-head { background: var(--dsw-alias-bg-layer-1); border-bottom-color: color-mix(in srgb, var(--crb-info) 20%, var(--dsw-alias-border-l1)); }
.crb-modal-foot { background: var(--dsw-alias-bg-layer-1); border-top-color: var(--dsw-alias-border-l1); }
.crb-modal.danger .crb-modal-head { background: var(--dsw-alias-bg-layer-1); border-bottom-color: color-mix(in srgb, var(--crb-danger) 26%, var(--dsw-alias-border-l1)); }
.crb-modal.danger .crb-modal-foot { background: var(--dsw-alias-bg-layer-1); border-top-color: color-mix(in srgb, var(--crb-danger) 22%, var(--dsw-alias-border-l1)); }
.crb-toast.error { border-color: color-mix(in srgb, var(--crb-danger) 48%, var(--dsw-alias-border-l2)); }

/* DSH-native skin: neutral surfaces, hairline borders, compact controls, semantic accents kept local */
.crb-root.crb-page .crb-inner { max-width: 960px; padding: 24px 28px; }
.crb-page .crb-title { font-size: 16px; line-height: 24px; font-weight: 600; letter-spacing: normal; }
.crb-root.crb-right .crb-title { font-size: 15px; line-height: 22px; font-weight: 600; }
.crb-mark { width: 34px; height: 34px; border-radius: 10px; color: var(--crb-info); background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l2); }

/* Stats are neutral pills with a small colored state dot, like native context summaries */
.crb-root .crb-stat, .crb-root.crb-page .crb-stat, .crb-root.crb-right .crb-stat { display: inline-flex; flex-direction: row; align-items: center; justify-content: flex-start; gap: 5px; width: auto; min-width: 0; height: 24px; padding: 0 8px; border: 0; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 18px; }
.crb-root .crb-stat::before { content: ''; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--stat-dot, var(--crb-info)); }
.crb-stat.trash { --stat-dot: var(--crb-rose); }
.crb-stat.archived { --stat-dot: var(--crb-mauve); }
.crb-stat.selected { --stat-dot: var(--crb-safe); }
.crb-stat.pending { --stat-dot: var(--crb-warn); }
.crb-stat.retention::before { display: none; }
.crb-stat.retention svg { color: var(--crb-teal); }
.crb-root .crb-stat strong, .crb-root.crb-right .crb-stat strong { color: var(--dsw-alias-label-primary); font-size: 11.5px; line-height: 18px; font-weight: 600; }

/* Tabs follow the native neutral underline pattern */
.crb-tabs .crb-tab[aria-selected="true"] { color: var(--dsw-alias-label-primary); background: transparent; border-color: transparent; border-bottom-color: var(--dsw-alias-label-primary); font-weight: 500; }
.crb-tabs .crb-tab .crb-tab-count { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); border-radius: 999px; }

/* Inputs and buttons use the native transparent hairline treatment */
.crb-root .crb-search { height: 32px; padding: 0 9px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; box-shadow: none; color: var(--dsw-alias-label-secondary); }
.crb-root .crb-search:focus-within { border-color: color-mix(in srgb, var(--crb-info) 58%, var(--dsw-alias-border-l2)); background: var(--dsw-alias-bg-layer-1); box-shadow: none; }
.crb-root .crb-search > svg { color: var(--dsw-alias-label-secondary); }
.crb-btn { box-sizing: border-box; height: 36px; padding: 0 12px; gap: 5px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 20px; font-weight: 500; }
.crb-btn:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.crb-btn:active:not(:disabled) { transform: none; background: var(--dsw-alias-bg-layer-2); }
.crb-btn.small { height: 28px; padding: 0 9px; border-radius: 7px; font-size: 12px; line-height: 18px; }
.crb-btn.location.small { height: 28px; padding: 0 10px; font-size: 12px; }
.crb-btn.info { color: var(--crb-info); border-color: color-mix(in srgb, var(--crb-info) 38%, var(--dsw-alias-border-l2)); background: transparent; }
.crb-btn.info:hover:not(:disabled) { color: var(--crb-info); border-color: color-mix(in srgb, var(--crb-info) 62%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 8%, transparent); }
.crb-btn.safe { color: var(--crb-safe); border-color: color-mix(in srgb, var(--crb-safe) 38%, var(--dsw-alias-border-l2)); background: transparent; }
.crb-btn.safe:hover:not(:disabled) { color: var(--crb-safe); border-color: color-mix(in srgb, var(--crb-safe) 62%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-safe) 8%, transparent); }
.crb-btn.warn { color: var(--crb-warn); border-color: color-mix(in srgb, var(--crb-warn) 38%, var(--dsw-alias-border-l2)); background: transparent; }
.crb-btn.warn:hover:not(:disabled) { color: var(--crb-warn); border-color: color-mix(in srgb, var(--crb-warn) 62%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-warn) 8%, transparent); }
.crb-btn.warn.strong { border-color: color-mix(in srgb, var(--crb-warn) 54%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-warn) 12%, transparent); }
.crb-btn.danger { color: var(--crb-danger); border-color: color-mix(in srgb, var(--crb-danger) 38%, var(--dsw-alias-border-l2)); background: transparent; }
.crb-btn.danger:hover:not(:disabled) { color: var(--crb-danger); border-color: color-mix(in srgb, var(--crb-danger) 62%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-danger) 8%, transparent); }
.crb-btn.danger.strong { border-color: color-mix(in srgb, var(--crb-danger) 54%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-danger) 12%, transparent); }
.crb-btn.location { color: var(--crb-info); border-color: color-mix(in srgb, var(--crb-info) 52%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 8%, transparent); font-weight: 600; }
.crb-btn.location:hover:not(:disabled) { color: var(--crb-info); border-color: color-mix(in srgb, var(--crb-info) 76%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--crb-info) 12%, transparent); }
.crb-btn.primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); font-weight: 600; }
.crb-btn.primary:hover:not(:disabled) { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); opacity: .9; }
.crb-btn.crb-close-panel { height: 32px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12.5px; font-weight: 500; }
.crb-btn.crb-close-panel:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.crb-icon-btn { border-color: transparent; color: var(--dsw-alias-label-secondary); }
.crb-icon-btn:hover:not(:disabled) { border-color: transparent; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.crb-root.crb-right .crb-header .crb-icon-btn:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.crb-footer-action:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
.crb-footer-count { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }

/* Cards return to DSH's neutral raised surface; color lives in pills, dots and items */
.crb-root .crb-card { background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 12px; }
.crb-root .crb-card:hover { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l2); }
.crb-root .crb-archive-card { background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 12px; }
.crb-root .crb-candidate-wrap { background: var(--dsw-alias-bg-layer-2); border-top: 0.5px solid var(--dsw-alias-border-l2); }
.crb-root .crb-candidate-list { border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); }
.crb-root .crb-candidate:hover { background: var(--dsw-alias-bg-layer-1); }
.crb-root .crb-bulk-bar { border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
.crb-retention-track { background: var(--dsw-alias-bg-layer-2); }

/* Native tag geometry: capsule, 11px medium text, 10% transparent status tint without a colored outline */
.crb-tag, .crb-badge { display: inline-flex; align-items: center; gap: 3px; padding: 1px 7px; border: 0; border-radius: 999px; font-size: 11px; line-height: 17px; font-weight: 500; white-space: nowrap; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); }
.crb-tag.status { font-size: 11px; font-weight: 500; }
.crb-badge.brand, .crb-tag.brand { color: var(--crb-info); border: 0; background: color-mix(in srgb, var(--crb-info) 10%, transparent); }
.crb-badge.success, .crb-tag.success { color: var(--crb-safe); border: 0; background: color-mix(in srgb, var(--crb-safe) 10%, transparent); }
.crb-badge.warn, .crb-tag.warn { color: var(--crb-warn); border: 0; background: color-mix(in srgb, var(--crb-warn) 10%, transparent); }
.crb-badge.error, .crb-tag.error { color: var(--crb-danger); border: 0; background: color-mix(in srgb, var(--crb-danger) 10%, transparent); }
.crb-badge.mauve { color: var(--crb-mauve); border: 0; background: color-mix(in srgb, var(--crb-mauve) 10%, transparent); }

/* Native modal surface and spacing */
.crb-backdrop { background: var(--dsw-alias-bg-mask-1); backdrop-filter: var(--dsw-mask-blur, blur(5px)); }
.crb-modal { background: var(--dsw-alias-bg-layer-2); border: 0; border-radius: 16px; box-shadow: var(--dsw-elevation-prominent); }
.crb-modal .crb-title { font-size: 16px; line-height: 24px; font-weight: 500; letter-spacing: normal; }
.crb-modal-head { padding: 18px 20px 10px; border-bottom: 0; background: transparent; }
.crb-modal-body { padding: 4px 20px 14px; }
.crb-modal-foot { padding: 12px 20px 16px; border-top: 0.5px solid var(--dsw-alias-border-l1); background: transparent; }
.crb-modal.danger .crb-modal-head { background: transparent; border-bottom: 0; }
.crb-modal.danger .crb-modal-foot { border-top-color: var(--dsw-alias-border-l1); }
.crb-candidate > input[type="checkbox"], .crb-entry-check { accent-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary)); }

/* Hairlines: use a theme-aware text tint and true 1px strokes so dividers stay visible on light surfaces. */
.crb-root, .crb-backdrop, .crb-toast { --crb-line: color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent); }
.crb-root .crb-tabs { border-bottom: 1px solid var(--crb-line); }
.crb-root .crb-search { border: 1px solid var(--crb-line); }
.crb-root .crb-btn { border-width: 1px; }
.crb-root .crb-btn:where(:not(.safe):not(.info):not(.warn):not(.danger):not(.location):not(.primary):not(.ghost)) { border-color: var(--crb-line); }
.crb-root .crb-mark { border: 1px solid var(--crb-line); }
.crb-root .crb-card, .crb-root .crb-archive-card { border: 1px solid var(--crb-line); }
.crb-root .crb-card:hover { border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 34%, transparent); }
.crb-root .crb-candidate-wrap { border-top: 1px solid var(--crb-line); }
.crb-root .crb-candidate-list { border: 1px solid var(--crb-line); }
.crb-root .crb-candidate { border-bottom: 1px solid var(--crb-line); }
.crb-root .crb-log { border-width: 1px; }
.crb-root .crb-log:not(.success):not(.warning):not(.error) { border-color: var(--crb-line); }
.crb-root .crb-log:last-child { border-bottom: 1px solid var(--crb-line); }
.crb-root .crb-bulk-bar { border: 1px solid var(--crb-line); }
.crb-root .crb-empty { border-color: var(--crb-line); }
.crb-modal-foot, .crb-modal.danger .crb-modal-foot { border-top: 1px solid var(--crb-line); }
`

    // ── Stores, API client & UI actions ──
    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        get() { return state },
        set(next) { state = typeof next === 'function' ? next(state) : next; for (const listener of listeners) listener() },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      }
    }

    const dataStore = createStore({ loading: true, data: null, error: '' })
    const uiStore = createStore({ preview: null, purge: null, notice: null })

    function interpolate(template, params) {
      return template.replace(/\{(\w+)\}/g, (_, key) => params && params[key] !== undefined ? String(params[key]) : '')
    }
    function translate(lang, key, params) {
      const dict = DICTS[lang] || en
      const template = dict[key] ?? zh[key] ?? en[key] ?? key
      return interpolate(template, params)
    }
    function formatSize(bytes) {
      if (!bytes) return '0 B'
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`
    }

    /**
     * Call the Host API and unwrap its `{ ok, data }` envelope.
     * The client only requests mutations here; file/session deletion happens on
     * the Host after its own path, fingerprint and token checks.
     *
     * @param {string} action Endpoint segment appended to `API`.
     * @param {object} [payload] JSON body; ignored for GET.
     * @param {'GET'|'POST'} [method] HTTP method.
     * @returns {Promise<any>} The `data` field of a successful response.
     * @throws {Error} On network failure, non-2xx status or `{ ok: false, error }`.
     *   Callers catch this and show a localized notice or inline message.
     */
    async function api(action, payload, method = 'POST') {
      const options = { method, credentials: 'same-origin', headers: {} }
      if (method !== 'GET') {
        options.headers['content-type'] = 'application/json'
        options.body = JSON.stringify(payload || {})
      }
      let response
      try {
        response = await fetch(`${API}/${action}`, options)
      } catch (error) {
        throw new Error(error?.message || String(error))
      }
      let body
      try { body = await response.json() } catch { body = { ok: false, error: `HTTP ${response.status}` } }
      if (!response.ok || !body.ok) throw new Error(body.error || `HTTP ${response.status}`)
      return body.data
    }

    /**
     * Fetch the full recycle-bin state from the Host. Single-flight: overlapping
     * calls (polling, dialog close, refresh button) are collapsed into one trailing
     * refresh so an older response can never overwrite a newer one. Failures are
     * stored in `dataStore.error` and never thrown, preserving the last good data.
     * @param {boolean} [silent] Keep the current loading flag (used for polls).
     * @returns {Promise<void>}
     */
    let refreshing = false
    let refreshAgain = false
    async function refreshData(silent = false) {
      if (refreshing) { refreshAgain = true; return }
      refreshing = true
      if (!silent) dataStore.set((state) => ({ ...state, loading: state.data ? state.loading : true }))
      try {
        const data = await api('state', undefined, 'GET')
        dataStore.set({ loading: false, data, error: '' })
      } catch (error) {
        dataStore.set((state) => ({ ...state, loading: false, error: error?.message || String(error) }))
      } finally {
        refreshing = false
        if (refreshAgain) { refreshAgain = false; refreshData(true) }
      }
    }

    let noticeTimer
    function notify(message, kind = 'success') {
      uiStore.set((state) => ({ ...state, notice: { id: Date.now(), message, kind } }))
      clearTimeout(noticeTimer)
      noticeTimer = setTimeout(() => uiStore.set((state) => ({ ...state, notice: null })), 4200)
    }
    function openPreview(sessionId, current = false) {
      uiStore.set((state) => ({ ...state, preview: { sessionId, current } }))
    }
    function closeDialog(kind) {
      uiStore.set((state) => ({ ...state, [kind]: null }))
    }

    // The main page closes by clearing the layout panel; the right bar may host
    // tabs from other plugins, so close our tab only when it is active, otherwise
    // just hide the active tab. Errors are notified because this is a click handler.
    function closePanel(ctx, surface) {
      try {
        if (surface === 'page') {
          ctx.layout.selectPanel(null)
          return
        }
        const active = ctx.sidebarRight.active?.()
        if (active?.kind === 'chat-recycle-bin') ctx.sidebarRight.close(active.id)
        else if (active?.id) ctx.sidebarRight.hide(active.id)
      } catch (error) {
        notify(error?.message || String(error), 'error')
      }
    }

    // ── Components, hooks & rendering primitives ──
    // Rendering convention: build every node with `React.createElement` and pass
    // Host/user strings as text children or attributes; never use innerHTML /
    // dangerouslySetInnerHTML, so titles, paths and error text stay escaped.
    function Icon({ name, size = 16 }) {
      const paths = {
        trash: [h('path', { key: 'a', d: 'M4 7h16' }), h('path', { key: 'b', d: 'M9 7V4h6v3' }), h('path', { key: 'c', d: 'M6 7l1 13h10l1-13' }), h('path', { key: 'd', d: 'M10 11v5M14 11v5' })],
        restore: [h('path', { key: 'a', d: 'M4 9h10a5 5 0 0 1 0 10h-3' }), h('path', { key: 'b', d: 'M8 5L4 9l4 4' })],
        chevron: [h('path', { key: 'a', d: 'M7 10l5 5 5-5' })],
        folder: [h('path', { key: 'a', d: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' })],
        file: [h('path', { key: 'a', d: 'M6 3h8l4 4v14H6z' }), h('path', { key: 'b', d: 'M14 3v4h4' })],
        archive: [h('rect', { key: 'a', x: 3, y: 4, width: 18, height: 5, rx: 1 }), h('path', { key: 'b', d: 'M5 9v11h14V9M10 13h4' })],
        clock: [h('circle', { key: 'a', cx: 12, cy: 12, r: 9 }), h('path', { key: 'b', d: 'M12 7v5l3 2' })],
        search: [h('circle', { key: 'a', cx: 11, cy: 11, r: 7 }), h('path', { key: 'b', d: 'M20 20l-4-4' })],
        close: [h('path', { key: 'a', d: 'M6 6l12 12M18 6L6 18' })],
        shield: [h('path', { key: 'a', d: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z' }), h('path', { key: 'b', d: 'M9 12l2 2 4-4' })],
        warning: [h('path', { key: 'a', d: 'M12 3l10 18H2z' }), h('path', { key: 'b', d: 'M12 9v5M12 17v.1' })],
        back: [h('path', { key: 'a', d: 'M14 6l-6 6 6 6' })],
        refresh: [h('path', { key: 'a', d: 'M20 11a8 8 0 1 0-2 6' }), h('path', { key: 'b', d: 'M20 4v7h-7' })],
        check: [h('path', { key: 'a', d: 'M5 12l4 4L19 6' })],
        info: [h('circle', { key: 'a', cx: 12, cy: 12, r: 9 }), h('path', { key: 'b', d: 'M12 11v6M12 7v.1' })],
      }
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, paths[name] || paths.file)
    }

    function Style() { return h('style', null, CSS) }
    function useT() {
      useSyncExternalStore(
        useCallback((listener) => ctxBridge.locale.subscribe(listener), []),
        useCallback(() => ctxBridge.locale.getSnapshot(), []),
      )
      const lang = ctxBridge.locale.getLocale().active
      return useCallback((key, params) => translate(lang, key, params), [lang])
    }
    let ctxBridge

    function useData() {
      return useSyncExternalStore(dataStore.subscribe, dataStore.get)
    }
    function useUi() {
      return useSyncExternalStore(uiStore.subscribe, uiStore.get)
    }

    /**
     * Focus trap and Escape handling for modal dialogs. Escape is ignored while
     * `busyRef.current` is true so an in-flight Host mutation cannot be dismissed
     * mid-request; on cleanup focus returns to the opener when it still exists.
     * @param {{ current: (HTMLElement|null) }} dialogRef Dialog root to focus and trap within.
     * @param {{ current: boolean }} busyRef Latest busy flag (kept in a ref to avoid re-subscribing).
     * @param {() => void} onClose Called on Escape when not busy.
     * @returns {void}
     */
    function useDialogFocus(dialogRef, busyRef, onClose) {
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      useEffect(() => {
        const previous = document.activeElement
        const node = dialogRef.current
        if (!node) return undefined
        node.focus()
        const onKey = (event) => {
          if (event.key === 'Escape') {
            if (!busyRef.current) {
              event.preventDefault()
              closeRef.current()
            }
            return
          }
          if (event.key !== 'Tab') return
          const focusable = [...node.querySelectorAll('button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')]
            .filter((element) => element.getAttribute('aria-hidden') !== 'true' && element.getClientRects().length > 0)
          if (focusable.length === 0) {
            event.preventDefault()
            node.focus()
            return
          }
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          if (event.shiftKey) {
            if (document.activeElement === first || document.activeElement === node || !node.contains(document.activeElement)) {
              event.preventDefault()
              last.focus()
            }
          } else if (document.activeElement === last || !node.contains(document.activeElement)) {
            event.preventDefault()
            first.focus()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('keydown', onKey)
          try { if (previous && previous.isConnected) previous.focus() } catch { /* focus origin may be gone */ }
        }
      }, [dialogRef, busyRef])
    }

    // Contains a render failure inside the panel so a bad Host payload or UI bug
    // shows localized fallback text without blanking the rest of the DSH shell.
    class PanelErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      componentDidCatch(error) {
        try { console.error('[chat-recycle-bin] panel render failed', error) } catch { /* logging is best effort */ }
      }
      render() {
        if (!this.state.error) return this.props.children
        const lang = ctxBridge?.locale?.getLocale?.().active || 'zh'
        return h(React.Fragment, null,
          h(Style),
          h('div', { className: 'crb-root', style: { padding: '20px', gap: '8px' } },
            h('strong', null, translate(lang, 'panelRenderFailed')),
            h('div', { className: 'crb-hint' }, translate(lang, 'refreshPage')),
            h('pre', { className: 'crb-hint', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, String(this.state.error?.message || this.state.error))))
      }
    }

    function GuardedPanel(props) {
      return h(PanelErrorBoundary, null, h(PanelFromContext, props))
    }

    function formatTime(timestamp, lang) {
      if (!timestamp) return ''
      try { return new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : 'en-US', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(timestamp)) } catch { return new Date(timestamp).toLocaleString() }
    }
    function formatRemaining(ms, t) {
      if (ms <= 0) return t('expiring')
      let minutes = Math.max(1, Math.ceil(ms / 60000))
      const days = Math.floor(minutes / 1440); minutes -= days * 1440
      const hours = Math.floor(minutes / 60); minutes -= hours * 60
      if (days > 0) return t('dayHour', { d: days, h: hours })
      if (hours > 0) return t('hourMinute', { h: hours, m: minutes })
      return t('minute', { m: minutes })
    }
    function evidenceLabel(label, t) {
      if (label === '时间窗推测') return null
      const map = {
        '对话写入或修改': 'evidenceWrite', '对话读取': 'evidenceRead', '命令中引用': 'evidenceShell',
        '工作区变更记录': 'evidenceChanged', '运行时监听': 'evidenceWatch', '时间窗推测': 'evidenceTimeWindow',
        '工具输出中出现': 'evidenceReference', '来源不确定': 'evidenceOther',
      }
      return map[label] ? t(map[label]) : label
    }
    function statusInfo(status, t) {
      if (status === 'missing') return { label: t('statusMissing'), hint: t('statusMissingHint'), cls: 'error' }
      if (status === 'changed') return { label: t('statusChanged'), hint: t('statusChangedHint'), cls: 'warn' }
      if (status === 'protected') return { label: t('statusProtected'), hint: t('statusProtectedHint'), cls: 'warn' }
      return { label: t('statusAvailable'), hint: t('statusAvailableHint'), cls: 'success' }
    }

    function Progress({ entry, t }) {
      const ratio = Math.max(0, Math.min(1, entry.remainingMs / (entry.retentionMs || 1)))
      return h('div', { className: 'crb-retention' },
        h('div', { className: 'crb-retention-track' }, h('div', { className: 'crb-retention-fill', style: { width: `${ratio * 100}%` } })),
        h('span', { className: 'crb-retention-text' }, t('remaining', { time: formatRemaining(entry.remainingMs, t) })))
    }

    // Host-reported state drives every deletion affordance: `available` matches the
    // baseline, `changed` differs from it, `missing` is gone and `protected` is not
    // a plain file/folder. Only available/changed rows are selectable; a selected
    // changed row must be explicitly reconfirmed (re-baselined by the Host) instead
    // of being deleted against a stale fingerprint.
    function CandidateRow({ candidate, checked, disabled, busy, onToggle, onReveal, onReconfirm, t }) {
      const status = statusInfo(candidate.status, t)
      const selectedChanged = candidate.selected && candidate.status === 'changed'
      return h('div', { className: 'crb-candidate' },
        h('input', { type: 'checkbox', checked, disabled: disabled || busy || candidate.status === 'missing' || candidate.status === 'protected', onChange: (event) => onToggle(event.target.checked), 'aria-label': candidate.path }),
        h('div', { className: 'crb-candidate-body' },
          h('div', { className: 'crb-candidate-name' },
            h(Icon, { name: candidate.kind === 'dir' ? 'folder' : 'file', size: 13 }),
            h('span', null, candidate.path.split(/[\\/]/).filter(Boolean).pop() || candidate.path),
            candidate.selected ? h('span', { className: 'crb-tag brand' }, t('selected')) : null,
            h('span', { className: `crb-tag status ${status.cls}`, title: status.hint }, status.label)),
          h('div', { className: 'crb-candidate-path' }, candidate.path),
          h('div', { className: 'crb-tags' },
            candidate.evidenceLabels.map((label) => evidenceLabel(label, t)).filter(Boolean).map((label) => h('span', { key: label, className: 'crb-tag' }, label)),
            candidate.uncertain ? h('span', { className: 'crb-tag status warn' }, t('uncertainTag')) : null,
            candidate.kind === 'file' ? h('span', { className: 'crb-tag' }, formatSize(candidate.size)) : null)),
        h('div', { className: 'crb-candidate-actions' },
          candidate.status !== 'missing' ? h('button', { type: 'button', className: 'crb-btn location small', onClick: onReveal, disabled: busy }, h(Icon, { name: 'folder', size: 12 }), t('openLocation')) : null,
          selectedChanged ? h('button', { type: 'button', className: 'crb-btn warn small', onClick: onReconfirm, disabled: busy }, t('reconfirm')) : null))
    }

    // ── Confirmation, restore & deletion flows ──
    /**
     * "Move to recycle bin" preview and confirmation dialog.
     * Fetches a fresh preview each time it opens, lets the user adjust the file
     * selection, then commits once with the preview id. A failed commit is shown
     * inline and leaves the dialog open so the user can retry, or close and reopen
     * for a new preview and token.
     *
     * @param {object} props
     * @param {string} props.sessionId Session to move.
     * @param {boolean} props.wasCurrent True when opened from the current conversation header.
     * @param {Function} props.t Localizer.
     * @returns {object} React element tree.
     */
    function PreviewModal({ sessionId, wasCurrent, t }) {
      const [preview, setPreview] = useState(null)
      const [error, setError] = useState('')
      const [selected, setSelected] = useState(() => new Set())
      const [busy, setBusy] = useState(false)
      const dialogRef = useRef(null)
      const busyRef = useRef(busy)
      busyRef.current = busy
      useDialogFocus(dialogRef, busyRef, () => closeDialog('preview'))
      useEffect(() => {
        let cancelled = false
        setPreview(null); setError(''); setSelected(new Set())
        // Preselect only default-selected candidates the Host considers selectable
        // (available or changed); missing/protected rows stay unchecked and disabled.
        api('preview', { sessionId }).then((result) => {
          if (cancelled) return
          setPreview(result)
          setSelected(new Set(result.candidates.filter((candidate) => (candidate.status === 'available' || candidate.status === 'changed') && candidate.defaultSelected !== false).map((candidate) => candidate.id)))
        }).catch((reason) => { if (!cancelled) setError(reason?.message || String(reason)) })
        return () => { cancelled = true }
      }, [sessionId])
      const selectable = useMemo(() => (preview?.candidates || []).filter((candidate) => candidate.status === 'available' || candidate.status === 'changed'), [preview])
      async function reveal(candidateId) {
        try { await api('reveal', { previewId: preview.previewId, candidateId }) } catch (reason) { notify(reason?.message || String(reason), 'error') }
      }
      async function confirm() {
        if (!preview || busy) return
        setBusy(true)
        // One preview token, one commit. The Host re-validates every selected path
        // against the preview snapshot and rejects the request if anything drifted,
        // so on failure the dialog stays open with the error for a retry or reopen.
        try {
          await api('trash', { previewId: preview.previewId, selectedIds: [...selected] })
          closeDialog('preview')
          if (wasCurrent) {
            // The current conversation no longer exists; ask the shell to switch away.
            try { ctxBridge.uiWorkspace?.startSession?.() } catch { /* the native list still removes the row */ }
          }
          notify(t('trashDone'))
          await refreshData(true)
        } catch (reason) {
          setError(reason?.message || String(reason))
          notify(reason?.message || String(reason), 'error')
        } finally { setBusy(false) }
      }
      return h('div', { className: 'crb-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) closeDialog('preview') } },
        h('div', { ref: dialogRef, className: 'crb-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'crb-preview-title', tabIndex: -1 },
          h('div', { className: 'crb-modal-head' },
            h('div', { className: 'crb-mark' }, h(Icon, { name: 'trash', size: 18 })),
            h('div', { className: 'crb-heading' },
              h('h2', { id: 'crb-preview-title', className: 'crb-title' }, t('previewTitle')),
              h('p', { className: 'crb-subtitle' }, t('retention'))),
            h('button', { type: 'button', className: 'crb-icon-btn', onClick: () => closeDialog('preview'), disabled: busy, 'aria-label': t('close'), title: t('close') }, h(Icon, { name: 'close' }))),
          h('div', { className: 'crb-modal-body' },
            !preview && !error ? h('div', { className: 'crb-callout brand' }, h(Icon, { name: 'clock' }), t('previewLoading')) : null,
            error ? h('div', { className: 'crb-callout danger' }, h(Icon, { name: 'warning' }), h('div', null, error)) : null,
            preview ? h(React.Fragment, null,
              h('div', { className: 'crb-preview-head' },
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { className: 'crb-preview-title' }, preview.title),
                  h('div', { className: 'crb-meta' },
                    h('span', null, preview.workspaceTitle || t('workspaceFallback')),
                    preview.archived ? h('span', { className: 'crb-badge mauve' }, t('wasArchived')) : null))),
              h('div', { className: 'crb-callout' }, h(Icon, { name: 'shield', size: 15 }), h('div', null,
                h('div', null, t('previewIntro')),
                preview.memberCount > 1 ? h('div', { className: 'crb-muted', style: { marginTop: '3px' } }, t('previewGroup', { n: preview.memberCount })) : null)),
              preview.candidates.length ? h(React.Fragment, null,
                h('div', { className: 'crb-callout brand' }, h(Icon, { name: 'info', size: 15 }), h('div', null,
                  h('strong', null, t('previewFilesFound', { n: preview.candidates.length })),
                  h('div', { style: { marginTop: '2px' } }, t('previewFilesHint')),
                  preview.candidatesTruncated ? h('div', { className: 'crb-hint warn', style: { marginTop: '4px' } }, t('candidatesTruncated')) : null)),
                h('div', { className: 'crb-candidate-toolbar' },
                  h('button', { type: 'button', className: 'crb-btn small', disabled: busy || selected.size === selectable.length || selectable.length === 0, onClick: () => setSelected(new Set(selectable.map((candidate) => candidate.id))) }, t('selectAll')),
                  h('button', { type: 'button', className: 'crb-btn ghost small', disabled: busy || selected.size === 0, onClick: () => setSelected(new Set()) }, t('clearAll')),
                  h('span', { className: 'crb-hint', style: { marginLeft: 'auto' } }, selected.size ? t('filesSelected', { n: selected.size }) : t('noneSelected'))),
                h('div', { className: 'crb-preview-list' },
                  preview.candidates.map((candidate) => h(CandidateRow, {
                    key: candidate.id, candidate, t,
                    checked: selected.has(candidate.id),
                    disabled: false, busy,
                    onToggle: (checked) => setSelected((current) => { const next = new Set(current); if (checked) next.add(candidate.id); else next.delete(candidate.id); return next }),
                    onReveal: () => reveal(candidate.id), onReconfirm: () => {},
                  }))),
                h('div', { className: 'crb-hint', style: { marginTop: '6px' } }, t('dirNote'))) : h('div', { className: 'crb-callout' }, h(Icon, { name: 'info', size: 15 }), t('previewNoFiles')),
              h('p', { className: 'crb-hint', style: { marginTop: '9px' } }, t('previewScanNote'))) : null),
          h('div', { className: 'crb-modal-foot' },
            h('button', { type: 'button', className: 'crb-btn ghost', disabled: busy, onClick: () => closeDialog('preview') }, t('cancel')),
            preview ? h('button', { type: 'button', className: `crb-btn ${selected.size ? 'warn strong' : 'primary'}`, disabled: busy, onClick: confirm },
              h(Icon, { name: selected.size ? 'trash' : 'shield', size: 14 }),
              busy ? t('moving') : (selected.size ? t('previewWithFiles', { n: selected.size }) : t('previewKeepOnly'))) : null)))
    }

    /**
     * Permanent-delete confirmation dialog. Renders the summary returned by
     * `prepare-purge` and commits only when the user confirms; the single-use
     * token proves to the Host that the displayed selection is the one being deleted.
     *
     * @param {object} props
     * @param {object} props.prepared `{ token, expiresAt, summary }` from `prepare-purge`.
     * @param {Function} props.t Localizer.
     * @returns {object} React element tree.
     */
    function PurgeModal({ prepared, t }) {
      const [busy, setBusy] = useState(false)
      const dialogRef = useRef(null)
      const busyRef = useRef(busy)
      busyRef.current = busy
      useDialogFocus(dialogRef, busyRef, () => closeDialog('purge'))
      async function confirm() {
        if (busy) return
        setBusy(true)
        // The single-use token is checked by the Host against the selection plan it
        // captured at prepare time; if the selection changed, the purge is rejected.
        try {
          const result = await api('purge', { token: prepared.token })
          closeDialog('purge')
          await refreshData(true)
          const partial = result.results.some((item) => item.failed?.length || item.snapshotRemoved === false)
          notify(partial ? t('purgePartial') : t('purgeDone'), partial ? 'error' : 'success')
        } catch (reason) {
          notify(reason?.message || String(reason), 'error')
        } finally { setBusy(false) }
      }
      const summary = prepared.summary
      return h('div', { className: 'crb-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) closeDialog('purge') } },
        h('div', { ref: dialogRef, className: 'crb-modal danger', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'crb-purge-title', tabIndex: -1, style: { width: 'min(510px, 100%)' } },
          h('div', { className: 'crb-modal-head' },
            h('div', { className: 'crb-mark', style: { color: 'var(--crb-danger)' } }, h(Icon, { name: 'warning', size: 18 })),
            h('div', { className: 'crb-heading' },
              h('h2', { id: 'crb-purge-title', className: 'crb-title' }, t('purgePrepared')),
              h('p', { className: 'crb-subtitle' }, t('purgeSubtitle'))),
            h('button', { type: 'button', className: 'crb-icon-btn', onClick: () => closeDialog('purge'), disabled: busy, 'aria-label': t('close'), title: t('close') }, h(Icon, { name: 'close' }))),
          h('div', { className: 'crb-modal-body' },
            h('div', { className: 'crb-callout danger' }, h(Icon, { name: 'warning', size: 15 }), h('div', null,
              h('strong', null, t('purgeWarn')),
              h('div', { style: { marginTop: '4px' } }, summary.titles.slice(0, 5).join(t('listSeparator')) + (summary.titles.length > 5 ? t('purgeMoreTitles', { n: summary.titles.length }) : '')))),
            h('div', { className: 'crb-callout' }, h(Icon, { name: 'shield', size: 15 }), h('div', null,
              h('div', null, t('purgeSummary', { entries: summary.entryCount, files: summary.selectedFiles, dirs: summary.selectedDirs, size: formatSize(summary.bytes) })),
              h('div', { className: 'crb-muted', style: { marginTop: '3px' } }, t('purgeUnselected')),
              h('div', { className: 'crb-muted' }, t('purgeFolders'))))),
          h('div', { className: 'crb-modal-foot' },
            h('button', { type: 'button', className: 'crb-btn ghost', disabled: busy, onClick: () => closeDialog('purge') }, t('purgeCancel')),
            h('button', { type: 'button', className: 'crb-btn danger strong', disabled: busy, onClick: confirm }, h(Icon, { name: 'trash', size: 14 }), busy ? t('purgeBusy') : t('purgeConfirm')))))
    }

    /**
     * Overlay host for the preview/purge dialogs and the toast. Mounted once in
     * `shell.overlay` so dialogs and toasts survive panel unmounts.
     * @param {{ t: Function }} props
     * @returns {object} React element tree.
     */
    function GlobalDialogs({ t }) {
      const ui = useUi()
      useEffect(() => {
        if (!ui.notice) return
        const id = ui.notice.id
        // Clear only the notice that scheduled this timer, so a newer toast is not
        // dismissed early by an older timeout.
        const timer = setTimeout(() => { const current = uiStore.get(); if (current.notice?.id === id) uiStore.set((state) => ({ ...state, notice: null })) }, 4200)
        return () => clearTimeout(timer)
      }, [ui.notice])
      const dismissNotice = () => uiStore.set((state) => ({ ...state, notice: null }))
      return h(React.Fragment, null,
        h(Style),
        ui.preview ? h(PreviewModal, { key: ui.preview.sessionId, sessionId: ui.preview.sessionId, wasCurrent: ui.preview.current === true, t }) : null,
        ui.purge ? h(PurgeModal, { prepared: ui.purge, t }) : null,
        ui.notice ? h('div', { className: `crb-toast ${ui.notice.kind === 'error' ? 'error' : ''}`, role: 'status', onClick: dismissNotice }, ui.notice.message) : null)
    }

    function DialogsFromContext() {
      const t = useT()
      return h(GlobalDialogs, { t })
    }

    /**
     * Recycle-bin panel shared by the main page and right sidebar. It reads the
     * shared data store, keeps only view state (tab, search, expanded rows, checked
     * entries, per-entry busy flags) and delegates every mutation to the Host.
     * Action errors become localized toasts; a failed refresh keeps the last good
     * data visible while `store.error` is set.
     *
     * @param {object} props
     * @param {'page'|'rightbar'} props.surface Layout variant; the right bar uses compact chrome and closes via `ctx.sidebarRight`.
     * @param {object} props.ctx Cordis plugin context (layout, locale, sidebarRight).
     * @param {Function} props.t Localizer `(key, params?) => string`.
     * @returns {object} React element tree.
     */
    function TrashPanel({ surface, ctx, t }) {
      const store = useData()
      const [tab, setTab] = useState('trash')
      const [query, setQuery] = useState('')
      const [expanded, setExpanded] = useState(() => new Set())
      const [checkedEntries, setCheckedEntries] = useState(() => new Set())
      const [busy, setBusy] = useState(() => new Set())
      const data = store.data
      const lang = ctx.locale.getLocale().active
      const setBusyId = (id, on) => setBusy((current) => { const next = new Set(current); if (on) next.add(id); else next.delete(id); return next })
      const isBusy = (id) => busy.has(id)

      // Fetch on mount; silent when cached data exists so switching tabs does not
      // flash a loading state, and drop checked entries that no longer exist.
      useEffect(() => { refreshData(Boolean(dataStore.get().data)) }, [])
      useEffect(() => {
        if (!data) return
        setCheckedEntries((current) => new Set([...current].filter((id) => data.entries.some((entry) => entry.id === id))))
      }, [data])

      const needle = query.trim().toLowerCase()
      const entries = useMemo(() => {
        if (!data) return []
        if (!needle) return data.entries
        return data.entries.filter((entry) => [entry.title, entry.cwd, entry.workspaceTitle, ...entry.candidates.map((candidate) => candidate.path)].some((value) => (value || '').toLowerCase().includes(needle)))
      }, [data, needle])
      const archived = useMemo(() => {
        if (!data) return []
        if (!needle) return data.archived
        return data.archived.filter((item) => [item.title, item.cwd, item.workspaceTitle].some((value) => (value || '').toLowerCase().includes(needle)))
      }, [data, needle])
      const logs = useMemo(() => {
        if (!data) return []
        if (!needle) return data.logs
        return data.logs.filter((log) => [log.title, log.message].some((value) => (value || '').toLowerCase().includes(needle)))
      }, [data, needle])

      // Selection is persisted on the Host, not only in React state: each toggle
      // sends the full selected id set and the Host re-validates every path before
      // writing its snapshot. `reconfirmIds` asks it to re-baseline those files
      // after a "changed" status, so the caller also adds the row to the set.
      async function updateSelection(entry, selectedIds, reconfirmIds = []) {
        setBusyId(entry.id, true)
        try {
          await api('selection', { entryId: entry.id, selectedIds, reconfirmIds })
          await refreshData(true)
        } catch (reason) { notify(t('selectionFailed', { error: reason?.message || String(reason) }), 'error') }
        finally { setBusyId(entry.id, false) }
      }
      async function toggleCandidate(entry, candidateId, checked) {
        const next = new Set(entry.candidates.filter((candidate) => candidate.selected).map((candidate) => candidate.id))
        if (checked) next.add(candidateId); else next.delete(candidateId)
        await updateSelection(entry, [...next])
      }
      async function reconfirm(entry, candidateId) {
        const ids = entry.candidates.filter((candidate) => candidate.selected).map((candidate) => candidate.id)
        if (!ids.includes(candidateId)) ids.push(candidateId)
        await updateSelection(entry, ids, [candidateId])
      }
      async function toggleAll(entry, checked) {
        if (!checked) return updateSelection(entry, [])
        const ids = entry.candidates.filter((candidate) => candidate.status === 'available' || candidate.status === 'changed').map((candidate) => candidate.id)
        await updateSelection(entry, ids)
      }
      async function reveal(entryId, candidateId) {
        try { await api('reveal', { entryId, candidateId }) } catch (reason) { notify(reason?.message || String(reason), 'error') }
      }
      // Restore may resume an incomplete earlier restore on the Host; the returned
      // notes (missing workspace, UI refresh needed, ordering) and the entry's
      // restoreWarning are shown so the user knows what was preserved.
      async function restoreOne(entry) {
        setBusyId(entry.id, true)
        try {
          const result = await api('restore', { entryId: entry.id })
          notify(result.notes?.length ? t('restoreDoneNotes', { notes: result.notes.join(' ') }) : t('restoreDone'))
          await refreshData(true)
        } catch (reason) { notify(t('restoreFailed', { error: reason?.message || String(reason) }), 'error') }
        finally { setBusyId(entry.id, false) }
      }
      async function restoreChecked() {
        const ids = [...checkedEntries]
        for (const id of ids) {
          if (!data.entries.some((entry) => entry.id === id)) continue
          setBusyId(id, true)
          try {
            const result = await api('restore', { entryId: id })
            notify(result.notes?.length ? t('restoreDoneNotes', { notes: result.notes.join(' ') }) : t('restoreDone'))
          } catch (reason) { notify(t('restoreFailed', { error: reason?.message || String(reason) }), 'error') }
          finally { setBusyId(id, false) }
          await refreshData(true)
        }
        setCheckedEntries(new Set())
      }
      // `prepare-purge` only returns a short-lived confirmation token and summary;
      // nothing is deleted until the modal calls `purge` with that token. Closing
      // or cancelling the modal therefore never deletes anything.
      async function preparePurge(request) {
        try {
          const prepared = await api('prepare-purge', request)
          uiStore.set((state) => ({ ...state, purge: prepared }))
        } catch (reason) { notify(t('prepareFailed', { error: reason?.message || String(reason) }), 'error') }
      }
      // A `needsReview` task failed because the file changed. Only a retry with
      // `reconfirm` lets the Host re-inspect and re-baseline it; plain retry is for
      // transient failures, so the UI keeps the two actions separate.
      async function retryTask(task, reconfirm) {
        setBusyId(task.id, true)
        try {
          const result = await api('retry', { taskId: task.id, reconfirm })
          notify(result.resolved ? t('purgeDone') : t('taskNeedsReview'))
          await refreshData(true)
        } catch (reason) { notify(reason?.message || String(reason), 'error') }
        finally { setBusyId(task.id, false) }
      }
      async function dismissTask(task) {
        setBusyId(task.id, true)
        try { await api('dismiss-task', { taskId: task.id }); await refreshData(true) }
        catch (reason) { notify(reason?.message || String(reason), 'error') }
        finally { setBusyId(task.id, false) }
      }
      async function clearLogs() {
        try { await api('clear-logs', {}); await refreshData(true); notify(t('logsCleared')) }
        catch (reason) { notify(reason?.message || String(reason), 'error') }
      }

      const stats = data?.stats || { trashCount: 0, archivedCount: 0, selectedItemCount: 0, pendingTaskCount: 0 }
      const isRight = surface === 'rightbar'
      const tasksSection = data?.tasks?.length ? h('div', { style: { marginTop: '14px' } },
        h('div', { className: 'crb-group-title' }, h(Icon, { name: 'warning', size: 13 }), t('tasksTitle', { n: data.tasks.length })),
        data.tasks.map((task) => h('div', { key: task.id, className: `crb-task ${task.status === 'needsReview' ? 'review' : 'failed'}` },
          h('div', { className: 'crb-task-head' },
            h(Icon, { name: 'warning', size: 14 }),
            task.title,
            h('span', { className: `crb-badge ${task.status === 'needsReview' ? 'warn' : 'error'}` }, task.status === 'needsReview' ? t('taskNeedsReview') : t('taskFailed'))),
          h('div', { className: 'crb-task-path' }, task.path),
          h('div', { className: 'crb-hint' }, task.error || ''),
          h('div', { className: 'crb-task-actions' },
            task.status !== 'needsReview'
              ? h('button', { type: 'button', className: 'crb-btn danger small', disabled: isBusy(task.id), onClick: () => retryTask(task, false) }, t('taskRetry'))
              : null,
            task.status === 'needsReview'
              ? h('button', { type: 'button', className: 'crb-btn warn small', disabled: isBusy(task.id), onClick: () => retryTask(task, true) }, t('taskReconfirm'))
              : null,
            h('button', { type: 'button', className: 'crb-btn ghost small', disabled: isBusy(task.id), onClick: () => dismissTask(task) }, t('taskDismiss')))))) : null
      const archiveSection = data ? h(React.Fragment, null,
        h('div', { className: 'crb-hint', style: { marginBottom: '9px' } }, t('archivedNote')),
        archived.length === 0 ? h('div', { className: 'crb-empty' },
          h('div', { className: 'crb-empty-icon' }, h(Icon, { name: 'archive', size: 22 })),
          h('h3', null, needle ? t('emptySearch') : t('emptyArchivedTitle')),
          h('p', null, needle ? '' : t('emptyArchivedBody'))) : null,
        archived.length ? h('div', { className: 'crb-archive-list' },
          archived.map((item) => {
            return h('div', { key: item.sessionId, className: 'crb-archive-card' },
              h('div', { className: 'crb-mark', style: { width: '32px', height: '32px', borderRadius: '9px' } }, h(Icon, { name: 'archive', size: 15 })),
              h('div', { className: 'crb-entry-main' },
                h('div', { className: 'crb-entry-title', title: item.title }, item.title),
                h('div', { className: 'crb-meta' },
                  h('span', null, item.workspaceTitle || t('workspaceFallback')),
                  h('span', null, t('archivedUpdated', { time: formatTime(item.updatedAt, lang) })))),
              h('button', { type: 'button', className: 'crb-btn info small', onClick: () => openPreview(item.sessionId) }, h(Icon, { name: 'trash', size: 13 }), t('moveToTrash')))
          })) : null) : null
      const logsSection = data ? (logs.length === 0 ? h('div', { className: 'crb-empty' },
        h('div', { className: 'crb-empty-icon' }, h(Icon, { name: 'clock', size: 22 })),
        h('h3', null, needle ? t('emptySearch') : t('emptyLogs'))) : h('div', null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginBottom: '6px' } },
          h('button', { type: 'button', className: 'crb-btn ghost small', onClick: clearLogs }, t('clearLogs'))),
        logs.map((log) => {
          const label = { trash: t('logTrash'), restore: t('logRestore'), purge: t('logPurge'), selection: t('logSelection'), retry: t('logRetry') }[log.action] || log.action
          const statusLabel = { success: t('logStatusSuccess'), warning: t('logStatusWarning'), error: t('logStatusError'), info: t('logStatusInfo') }[log.status] || log.status
          return h('div', { key: log.id, className: `crb-log ${log.status}` },
            h('span', { className: `crb-log-dot ${log.status}` }),
            h('div', { className: 'crb-log-body' },
              h('div', { className: 'crb-log-title' },
                label,
                h('span', { className: `crb-badge ${log.status === 'success' ? 'success' : log.status === 'warning' ? 'warn' : log.status === 'error' ? 'error' : ''}` }, statusLabel),
                h('span', { className: 'crb-log-time' }, formatTime(log.time, lang))),
              h('div', { className: 'crb-log-message' }, log.message)))
        }))) : null
      const header = h('div', { className: 'crb-header' },
        h('div', { className: 'crb-mark' }, h(Icon, { name: 'trash', size: 18 })),
        h('div', { className: 'crb-heading' },
          h('h1', { className: 'crb-title' }, t('title')),
          h('p', { className: 'crb-subtitle' }, t('subtitle'))),
        h('div', { className: 'crb-header-actions' },
          h('button', { type: 'button', className: 'crb-icon-btn', title: t('refresh'), 'aria-label': t('refresh'), onClick: () => refreshData(Boolean(data) || isRight) }, h(Icon, { name: 'refresh' })),
          h('button', { type: 'button', className: 'crb-btn crb-close-panel', title: t('close'), onClick: () => closePanel(ctx, surface) }, h(Icon, { name: 'close', size: 14 }), t('close'))))

      const statsBar = h('div', { className: 'crb-stats' },
        h('span', { className: 'crb-stat trash' }, t('statTrash'), h('strong', null, stats.trashCount)),
        h('span', { className: 'crb-stat archived' }, t('statArchived'), h('strong', null, stats.archivedCount)),
        h('span', { className: 'crb-stat selected' }, t('statSelected'), h('strong', null, stats.selectedItemCount)),
        stats.pendingTaskCount ? h('span', { className: 'crb-stat pending' }, t('statPending'), h('strong', null, stats.pendingTaskCount)) : null,
        h('span', { className: 'crb-stat retention' }, h(Icon, { name: 'shield', size: 12 }), t('retention')))
      const tabsBar = h('div', { className: 'crb-tabs', role: 'tablist' },
        h('button', { type: 'button', role: 'tab', className: 'crb-tab', 'aria-selected': tab === 'trash', onClick: () => setTab('trash') }, t('tabTrash'), h('span', { className: 'crb-tab-count' }, stats.trashCount)),
        h('button', { type: 'button', role: 'tab', className: 'crb-tab', 'aria-selected': tab === 'archived', onClick: () => setTab('archived') }, h(Icon, { name: 'archive', size: 13 }), t('tabArchived'), h('span', { className: 'crb-tab-count' }, stats.archivedCount)),
        h('button', { type: 'button', role: 'tab', className: 'crb-tab', 'aria-selected': tab === 'logs', onClick: () => setTab('logs') }, h(Icon, { name: 'clock', size: 13 }), t('tabLogs')))
      const searchBar = h('div', { className: 'crb-toolbar' },
        h('label', { className: 'crb-search' }, h(Icon, { name: 'search', size: 14 }),
          h('input', {
            value: query,
            onChange: (event) => setQuery(event.target.value),
            placeholder: tab === 'archived' ? t('searchArchived') : t('searchTrash'),
            'aria-label': tab === 'archived' ? t('searchArchived') : t('searchTrash'),
            type: 'search',
          })))
      // Linked conversations are one Host entry: they share selection, restore and
      // purge, so a card only shows the extra member count.
      const entryCards = entries.map((entry) => {
        const open = expanded.has(entry.id)
        const busyEntry = isBusy(entry.id)
        const selectable = entry.candidates.filter((candidate) => candidate.status === 'available' || candidate.status === 'changed')
        const selectedCount = selectable.filter((candidate) => candidate.selected).length
        const unavailableSelected = entry.selectedUnavailableCount || 0
        const allChecked = selectable.length > 0 && selectable.every((candidate) => candidate.selected)
        const files = entry.candidates.filter((candidate) => candidate.kind === 'file')
        const dirs = entry.candidates.filter((candidate) => candidate.kind === 'dir')
        const toggleOpen = () => setExpanded((current) => {
          const next = new Set(current)
          if (next.has(entry.id)) next.delete(entry.id)
          else next.add(entry.id)
          return next
        })
        return h('div', { key: entry.id, className: 'crb-card' },
          h('div', { className: 'crb-entry-head' },
            h('input', {
              type: 'checkbox', className: 'crb-entry-check', checked: checkedEntries.has(entry.id), 'aria-label': entry.title,
              onChange: (event) => setCheckedEntries((current) => {
                const next = new Set(current)
                if (event.target.checked) next.add(entry.id)
                else next.delete(entry.id)
                return next
              }),
            }),
            h('div', { className: 'crb-entry-main' },
              h('div', { className: 'crb-entry-title-line' },
                h('h3', { className: 'crb-entry-title', title: entry.title }, entry.title),
                entry.wasArchived ? h('span', { className: 'crb-badge mauve' }, t('wasArchived')) : null,
                entry.memberCount > 1 ? h('span', { className: 'crb-badge brand' }, `+${entry.memberCount - 1}`) : null),
              h('div', { className: 'crb-meta' },
                h('span', null, entry.workspaceTitle || t('workspaceFallback')),
                h('span', null, t('deletedAt', { time: formatTime(entry.deletedAt, lang) })),
                entry.memberCount > 1 ? h('span', null, t('members', { n: entry.memberCount })) : null),
              entry.status === 'trashed' ? h(Progress, { entry, t }) : null,
              entry.status !== 'trashed' ? h('div', { className: 'crb-hint warn', style: { marginTop: '5px' } }, entry.purgeError || t('purgePartial')) : null,
              entry.restoreWarning ? h('div', { className: 'crb-hint warn', style: { marginTop: '5px' } }, entry.restoreWarning) : null)),
          h('div', { className: 'crb-entry-actions' },
                h('button', { type: 'button', className: 'crb-btn safe', disabled: busyEntry || entry.status !== 'trashed', onClick: () => restoreOne(entry) }, h(Icon, { name: 'restore', size: 13 }), busyEntry ? t('restoring') : t('restore')),
            h('button', { type: 'button', className: 'crb-btn danger', disabled: busyEntry, onClick: () => preparePurge({ entryIds: [entry.id] }) }, h(Icon, { name: 'trash', size: 13 }), t('purgeNow')),
            h('button', { type: 'button', className: 'crb-btn small crb-details-toggle', 'aria-expanded': open, onClick: toggleOpen },
              t(open ? 'collapse' : 'expand'),
              h('span', { style: { display: 'inline-flex', transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .16s ease' } }, h(Icon, { name: 'chevron', size: 13 }))),
            h('span', { className: `crb-badge ${selectedCount ? 'brand' : ''}` }, selectedCount ? t('selectedForCleanup', { n: selectedCount }) : t('noneSelected')),
            unavailableSelected ? h('span', { className: 'crb-badge warn' }, t('selectedUnavailable', { n: unavailableSelected })) : null),
          open ? h('div', { className: 'crb-candidate-wrap' },
            entry.candidates.length === 0 ? h('div', { className: 'crb-hint' }, t('candidatesEmpty')) : h(React.Fragment, null,
              h('div', { className: 'crb-candidate-toolbar' },
                h('label', { className: 'crb-hint', style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: allChecked, disabled: busyEntry || selectable.length === 0, onChange: (event) => toggleAll(entry, event.target.checked) }),
                  t('filesMaster', { n: selectable.length })),
                selectedCount ? h('button', { type: 'button', className: 'crb-btn ghost small', disabled: busyEntry, onClick: () => toggleAll(entry, false) }, t('clearAll')) : null),
              previewTruncated(entry) ? h('div', { className: 'crb-hint warn', style: { marginBottom: '5px' } }, t('candidatesTruncated')) : null,
              files.length ? h(React.Fragment, null,
                h('div', { className: 'crb-group-title' }, h(Icon, { name: 'file', size: 13 }), t('candidatesTitle', { n: files.length })),
                h('div', { className: 'crb-candidate-list' }, files.map((candidate) => h(CandidateRow, {
                  key: candidate.id, candidate, t, busy: busyEntry,
                  checked: candidate.selected,
                  onToggle: (checked) => toggleCandidate(entry, candidate.id, checked),
                  onReveal: () => reveal(entry.id, candidate.id),
                  onReconfirm: () => reconfirm(entry, candidate.id),
                })))) : null,
              dirs.length ? h(React.Fragment, null,
                h('div', { className: 'crb-group-title' }, h(Icon, { name: 'folder', size: 13 }), t('dirsGroup', { n: dirs.length })),
                h('div', { className: 'crb-candidate-list' }, dirs.map((candidate) => h(CandidateRow, {
                  key: candidate.id, candidate, t, busy: busyEntry,
                  checked: candidate.selected,
                  onToggle: (checked) => toggleCandidate(entry, candidate.id, checked),
                  onReveal: () => reveal(entry.id, candidate.id),
                  onReconfirm: () => reconfirm(entry, candidate.id),
                })))) : null,
              h('div', { className: 'crb-hint', style: { marginTop: '7px' } }, t('previewScanNote')))) : null)
      })
      const trashSection = data ? h(React.Fragment, null,
        checkedEntries.size > 0 ? h('div', { className: 'crb-bulk-bar' },
          h('span', null, t('selectedCount', { n: checkedEntries.size })),
            h('button', { type: 'button', className: 'crb-btn safe small', onClick: restoreChecked }, h(Icon, { name: 'restore', size: 13 }), t('restoreSelected')),
          h('button', { type: 'button', className: 'crb-btn danger small', onClick: () => preparePurge({ entryIds: [...checkedEntries] }) }, h(Icon, { name: 'trash', size: 13 }), t('purgeSelected'))) : null,
        h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '8px', marginBottom: '8px' } },
          h('div', { className: 'crb-hint', style: { flex: 1 } }, t('defaultKeepNote')),
          entries.length ? h('button', { type: 'button', className: 'crb-btn danger small', onClick: () => preparePurge({ all: true }) }, t('clearTrash')) : null),
        tasksSection,
        entries.length === 0 && data.tasks.length === 0 ? h('div', { className: 'crb-empty' },
          h('div', { className: 'crb-empty-icon' }, h(Icon, { name: 'trash', size: 22 })),
          h('h3', null, needle ? t('emptySearch') : t('emptyTrashTitle')),
          h('p', null, needle ? '' : t('emptyTrashBody'))) : null,
        entries.length ? h('div', { className: 'crb-entries' }, entryCards) : null) : null
      const body = !data
        ? h('div', { className: 'crb-empty' }, h('p', null, store.error ? t('loadFailed', { error: store.error }) : t('loading')))
        : h(React.Fragment, null,
            statsBar,
            tabsBar,
            searchBar,
            tab === 'trash' ? trashSection : null,
            tab === 'archived' ? archiveSection : null,
            tab === 'logs' ? logsSection : null)

      return h('div', { className: `crb-root ${surface === 'page' ? 'crb-page' : 'crb-right'}` },
        h(Style),
        h('div', { className: 'crb-inner' }, header, isRight ? h('div', { className: 'crb-scroll', style: { flex: 1, minHeight: 0 } }, body) : body))
    }

    function previewTruncated(entry) { return Boolean(entry.candidatesTruncated) }

    function PanelFromContext({ surface, ctx }) {
      const t = useT()
      return h(TrashPanel, { surface, ctx, t })
    }

    // ── Entry points & plugin registration ──
    /**
     * Sidebar footer entry: shows the trash count and toggles the main
     * recycle-bin page. `wide` only controls whether the text label is rendered.
     * @param {{ wide?: boolean }} props
     * @returns {object} React element tree.
     */
    function FooterAction({ wide }) {
      const t = useT()
      const store = useData()
      const count = store.data?.stats?.trashCount || 0
      return h(React.Fragment, null, h(Style),
        h('button', { type: 'button', className: 'crb-footer-action', title: t('footerLabel'), 'aria-label': t('footerLabel'), onClick: () => openFromEntry(ctxBridge, t) },
          h(Icon, { name: 'trash', size: 16 }),
          wide ? h('span', { className: 'crb-footer-label' }, t('footerLabel')) : null,
          count > 0 ? h('span', { className: 'crb-footer-count', 'aria-label': t('statTrash') }, String(count)) : null))
    }

    /**
     * Per-conversation row entry: opens the move-to-trash preview for one session.
     * Stops click propagation so the list row's own activate/select handler is not
     * triggered as a side effect.
     * @param {{ sessionId: string }} props
     * @returns {object} React element tree.
     */
    function RowAction({ sessionId }) {
      const t = useT()
      return h(React.Fragment, null, h(Style),
        h('button', { type: 'button', className: 'crb-icon-btn crb-row-action', title: t('rowActionLabel'), 'aria-label': t('rowActionLabel'), onClick: (event) => { event.stopPropagation(); openPreview(sessionId) } }, h(Icon, { name: 'trash', size: 15 })))
    }

    /**
     * Conversation header entry: previews moving the currently open session.
     * `current` tells the preview that trashing it should navigate the shell away.
     * @param {{ sessionId: string }} props
     * @returns {object} React element tree.
     */
    function HeaderAction({ sessionId }) {
      const t = useT()
      return h(React.Fragment, null, h(Style),
        h('button', { type: 'button', className: 'crb-icon-btn crb-row-action', title: t('rowActionLabel'), 'aria-label': t('rowActionLabel'), onClick: () => openPreview(sessionId, true) }, h(Icon, { name: 'trash', size: 15 })))
    }

    /**
     * Toggles the main recycle-bin page in the layout. Errors are reported as a
     * toast rather than thrown because this runs directly from a click handler.
     * @param {object} ctx Cordis context.
     * @param {Function} t Localizer.
     * @returns {void}
     */
    function openFromEntry(ctx, t) {
      try {
        const activePanel = ctx.layout.panelInfo?.getSnapshot?.().activePanelId
        ctx.layout.selectPanel(activePanel === 'chat-recycle-bin' ? null : 'chat-recycle-bin')
      } catch (error) { notify(t('panelOpenFailed', { error: error?.message || String(error) }), 'error') }
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'layout'],
      /**
       * Plugin entry point: wires the recycle bin into the DSH client.
       *
       * Side effects: registers the zh/en dictionaries and right-sidebar tab,
       * injects the page/right-bar panels, footer/row/header actions and overlay
       * dialogs into client slots, starts the initial state fetch and polls the
       * Host every 10s while the tab is visible. Every disposable (locale
       * registration, slot injection, interval, notice timer) is tied to
       * `ctx.effect`/`ctx.slots.inject`, so unload or hot reload leaves nothing
       * behind. API failures surface as store errors/toasts; registration failures
       * propagate to the caller.
       *
       * @param {object} ctx Cordis plugin context (slots, locale, sidebarRight, sidebarRightTabs, layout).
       * @returns {void}
       */
      apply(ctx) {
        ctxBridge = ctx
        ctx.effect(() => ctx.locale.register(NS, 'zh', zh))
        ctx.effect(() => ctx.locale.register(NS, 'en', en))
        const GuideIcon = ({ size = 16 }) => h(Icon, { name: 'trash', size })
        const definition = {
      id: '@boomkaca/dsh-recycle-bin/trash',
          kind: 'chat-recycle-bin',
          title: () => translate(ctx.locale.getLocale().active, 'title'),
          guide: [{
            id: 'chat-recycle-bin',
            order: 75,
            title: () => translate(ctx.locale.getLocale().active, 'title'),
            description: () => translate(ctx.locale.getLocale().active, 'guideDescription'),
            icon: GuideIcon,
          }],
        }
        ctx.effect(() => ctx.sidebarRightTabs.register(definition))
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: definition.id }, () => h(GuardedPanel, { surface: 'rightbar', ctx })))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'chat-recycle-bin' }, () => h(GuardedPanel, { surface: 'page', ctx })))
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name: 'sidebar.footer.action', id: 'chat-recycle-bin', order: 15, label: () => translate(ctx.locale.getLocale().active, 'footerLabel') }, FooterAction))
        ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({ name: 'sidebar.workspaces.session.row.action', id: 'chat-recycle-bin', order: 150, label: () => translate(ctx.locale.getLocale().active, 'rowActionLabel') }, RowAction))
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({ name: 'conversation.session.header.utilities', id: 'chat-recycle-bin', order: 50, label: () => translate(ctx.locale.getLocale().active, 'rowActionLabel') }, HeaderAction))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'chat-recycle-bin-dialogs', order: 200 }, DialogsFromContext))
        // Initial fetch plus visible-tab polling keep 72h countdowns and Host-side
        // background results current; refreshData coalesces overlapping requests.
        refreshData(false)
        const timer = setInterval(() => { if (document.visibilityState === 'visible') refreshData(true) }, 10000)
        ctx.effect(() => () => { clearInterval(timer); clearTimeout(noticeTimer) })
      },
    }
  },
})
