# site-utils

个人油猴（Tampermonkey）脚本集合仓库，用于增强各站点的浏览体验。

## 目录结构

```
site-utils/
├── scripts/           # 各站点的 *.user.js
├── servers/           # 本地脚本安装服务
├── skills/            # 新机安装技能
└── tests/             # 脚本回归测试
```

## 使用方式

1. 在 Edge 和 Firefox 中分别安装 [Tampermonkey](https://www.tampermonkey.net/) 并启用脚本运行权限。
2. 在仓库根目录运行 `python servers/userscript_server.py`，或者在 Windows 上双击 `servers/start-userscript-server.bat`。
3. 在目标浏览器中打开 `http://127.0.0.1:8766/userscripts/<URL 编码后的脚本文件名>`，按 Tampermonkey 提示安装。也可以在管理面板编辑器粘贴本地脚本全文并保存。

把仓库或安装包交给新机器上的 agent，请它读取并执行 [新机安装技能](skills/install-site-utils-userscripts/SKILL.md)。技能目录也可以复制到 agent 的技能目录后通过 `$install-site-utils-userscripts` 调用。

## 更新脚本

先取得仓库的新版本，再从同一安装链接更新原有条目。如果脚本的 `@updateURL` 和 `@downloadURL` 指向 `127.0.0.1:3080/userscripts/`，运行 `python servers/userscript_server.py --port 3080` 即可让 Tampermonkey 按该地址检查更新。已经通过 DSH 托管同一路径的机器可以继续使用已有服务。

## 本地诊断服务

已有 Pixiv 诊断收集服务的机器可用 `127.0.0.1:8799` 查看会话与拼图。诊断存档目录 `debug/` 已加入 Git 忽略规则。

## 脚本命名规范

- 文件名使用 `站点名-功能描述.user.js` 格式
- 每个脚本头部包含标准 Tampermonkey metadata block（`@name`、`@match`、`@description` 等）

## 脚本列表

| 脚本 | 说明 |
| --- | --- |
| `chichi-pui-auto-like.user.js` | chichi-pui 关注页定时刷新，DeepSeek 看编号拼图按偏好挑选，再点击对应作品的喜欢按钮；支持预览、仅试选、每日上限、防重复、多标签互斥、刷新后保留的调试控制台和日志导出，见 `docs/chichi-pui-live-like.md` |
| `Pixiv-auto-like.user.js` | 在「已关注用户的新作」页把整页作品拼成编号截图交给 DeepSeek 视觉模型判断，像真人一样每小时点赞一次（已赞自动跳过、每页 ≤7、最多 3 页、**每轮刷新第 1 页并从第 1 页开始看 3 页**、多标签页互斥、冷却倒计时、手动触发；API Key 本地存储；内置结构化诊断，配合 `servers/pixiv_debug_server.py` 落盘排查，见 `docs/pixiv-live-like.md`） |
| `goofish-bought-collector.user.js` | 在闲鱼「我买到的」页面滚动采集订单并导出 JSON，支持页数限制、进度和诊断导出 |
| `goofish-search.user.js` | 闲鱼多关键词搜索助手（搜索/翻页/提取标题价格卖家/导出CSV） |
| `Twitter 内容采集器.user.js` | 依赖另行配置的本地采集服务 `127.0.0.1:8765` |
| `Pixiv 批量投稿助手.user.js` | 从本机读取 `works.json` 和图片，使用已有标签或通过 Tampermonkey 菜单配置标签 API Key |

在仓库根目录运行 `node --test tests/*.test.cjs` 执行回归测试。
