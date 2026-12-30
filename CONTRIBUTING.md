# 贡献指南 / Contributing

## 反馈问题 / Reporting issues
- 使用仓库的 Issue 表单，写清复现步骤、环境与版本。
- 不要把真实对话、快照、本机路径、账号、邮箱或令牌贴到公开 Issue。
- 安全漏洞请按 [SECURITY.md](SECURITY.md) 私密报告。

## 提交修改 / Pull requests
1. 说明改了什么、为什么改、怎么验证。
2. 只改与本次问题相关的文件，不夹带无关格式化。
3. 附上测试结果或截图（使用合成数据）。

## 本地验证 / Local checks
```powershell
npm run check
npm test
```

## 提交信息 / Commit messages
使用 Conventional Commits：`feat:`、`fix:`、`docs:`、`chore:`、`refactor:`；破坏性变更加 `!` 并在正文写 BREAKING CHANGE。

## 代码与文档风格 / Style
- 2 空格缩进、LF 换行、禁止 Tab。
- 新功能/行为变化同步更新中英 README 与 CHANGELOG。
- 注释解释“为什么与约束”，不要复述代码。
