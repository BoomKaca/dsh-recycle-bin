# Release process / 发布流程

This project uses Semantic Versioning 2.0.0 and Git tags of the form `vMAJOR.MINOR.PATCH`. Git tags mark released source; GitHub Releases attach the distributable archives.

## Version rules / 版本规则

- **MAJOR**：不兼容的数据、行为或 DSH 版本基线变化。
  Incompatible data, behavior, or DSH baseline changes.
- **MINOR**：向后兼容的新功能。
  Backward-compatible features.
- **PATCH**：向后兼容的修复、文档和界面微调。
  Backward-compatible fixes, documentation, and small UI corrections.
- 支持范围由 `package.json` 的 `engines.dsh` 声明。提高最低 DSH 版本通常需要 MAJOR 或明确说明的 MINOR。
  Compatibility is declared by `engines.dsh` in `package.json`. Raising the minimum DSH baseline normally requires a MAJOR bump or a clearly documented MINOR.

## Checklist / 检查清单

1. **更新版本号**：修改 `package.json` 的 `version`，并确认 `engines.dsh`、说明文档和 DSH 兼容范围一致。
   Update `version` in `package.json`; confirm `engines.dsh`, documentation, and compatibility notes.
2. **更新变更记录**：把 `CHANGELOG.md` 的 `Unreleased` 内容移动到新版本标题下，补充日期，并保留新的 `Unreleased` 段。
   Move `Unreleased` notes in `CHANGELOG.md` under the new version with a date, and keep a fresh `Unreleased` section.
3. **运行检查**：
   ```powershell
   npm run check
   npm test
   ```
4. **审阅隐私范围**：确认没有 `plugin-data`、`state.json`、`entries`、真实路径、日志、截图或凭证。`git status` 中只应有源码、测试和文档。
   Confirm no profile data, snapshots, real paths, logs, private screenshots, or credentials are tracked.
5. **提交并打标签**：
   ```powershell
   git add .
   git commit -m "chore(release): vX.Y.Z"
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin main
   git push origin vX.Y.Z
   ```
6. **从标签生成发布包**：
   ```powershell
   New-Item -ItemType Directory -Force dist | Out-Null
   git archive --format=zip --prefix=dsh-recycle-bin-X.Y.Z/ vX.Y.Z -o dist/dsh-recycle-bin-X.Y.Z.zip
   git archive --format=tar.gz --prefix=dsh-recycle-bin-X.Y.Z/ vX.Y.Z -o dist/dsh-recycle-bin-X.Y.Z.tar.gz
   ```
   `dist/` 不提交，只作为 Release 资产上传。
   `dist/` is not committed; attach its archives to the GitHub Release.
7. **创建 GitHub Release**：在仓库 **Releases → Draft a new release** 选择标签 `vX.Y.Z`，标题填写 `vX.Y.Z`，正文复制对应 `CHANGELOG.md` 条目，并上传上面的 ZIP 与 tar.gz。
   In **Releases → Draft a new release**, select tag `vX.Y.Z`, title it `vX.Y.Z`, copy the matching changelog entry, and attach both archives.
8. **发布后验证**：从 Release 包解压安装一次，确认插件显示“回收站”、版本号和一条合成测试对话的预览正常。不要用真实回收站记录做删除验证。
   After publication, install the release archive once and verify the “回收站” display, version, and a synthetic conversation preview. Never test destructive actions on real entries.

## Package contents / 包内容

`git archive` contains tracked files only, so ignored `dist/`, local profiles, logs, and snapshots cannot enter the release. The DSH package manifest `files` list controls npm-style packing separately and includes runtime code, locales, docs, icon, patch, and README files.

## Security / 安全

Do not publish npm packages from a dirty tree. Do not reuse a tag. If a release contains a privacy leak, make the repository private immediately, revoke exposed credentials, and follow GitHub's removal guidance; history rewriting is not sufficient after others have fetched the data.
