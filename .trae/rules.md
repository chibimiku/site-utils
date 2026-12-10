# 项目规则

## 油猴脚本版本号管理

**规则：每次修改 `scripts/` 下的任意 `.user.js` 文件，必须同步递增该文件的 `@version` 字段。**
**AI 助手在执行任何 JS 脚本修改时，必须自动处理版本号，无需用户额外提醒。**

- 版本号在脚本头部 `// @version` 字段
- 格式：`主版本.次版本`（如 1.03 → 1.04，2.30 → 2.31）
- 递增策略：次版本号 +0.01（小修小补）；主版本号 +1 并重置次版本（功能大改）
- 只修改被改动过的 `.user.js` 文件，**不需要批量更新所有脚本**
- 修改完成后在对话中告知用户新版本号

当前版本号清单（截至 2025-07）：

| 脚本文件 | 当前版本 |
|---------|---------|
| Pixiv-auto-like.user.js | 1.17 |
| Twitter 内容采集器.user.js | 1.07 |
| Pixiv 投稿验证码检测器.user.js | 2.31 |
| Pixiv 批量投稿助手.user.js | 1.01 |
| Gemini 快速输入助手.user.js | 1.21 |
| chichi-pui-batch-generator.user.js | 1.01 |
| Pixiv-chichi-pui 联动助手.user.js | 1.01 |
| chichi-pui JSON 填词助手 (节点修复版).user.js | 1.01 |
| chichi-pui发布界面快速粘贴tag，一个一行.user.js | 1.01 |

## 敏感信息

- `scripts/data/twitter_collector/server_config.json` 包含 API Key，已在 `.gitignore` 中排除
- 不要在任何代码文件中硬编码 API Key
- 临时调试脚本（如 `test_*.py`）用完后及时删除
