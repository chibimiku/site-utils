---
name: install-site-utils-userscripts
description: 在新机器的 Microsoft Edge 和 Firefox 中通过 Tampermonkey 安装、更新或核对 site-utils 仓库的油猴脚本。适用于迁移整套脚本或安装指定脚本。
---

# 安装 site-utils 油猴脚本

## 取得脚本

找到用户提供的 `site-utils` 检出目录或解压后的安装包，确认根目录有 `scripts/` 和 `servers/userscript_server.py`。如果只拿到了技能，使用用户指定的仓库来源或克隆 `https://github.com/chibimiku/site-utils.git`。用户指定提交或版本时，先核对是否已取得该版本。按 `scripts/` 顶层的 `*.user.js` 读取 `@name`、`@namespace`、`@version` 和 `@match`。用户未指定子集时，安装这里的全部脚本。测试、诊断数据和个人设置无需迁移。

## 在两个浏览器中分别安装

1. 使用用户实际使用的 Edge 和 Firefox 配置文件。检查是否已有 Tampermonkey，缺少时在对应商店安装 Jan Biniok 发布的正式版。[Edge 扩展商店](https://microsoftedge.microsoft.com/addons/detail/iikmkjmpaadaobahmlepeloendndfphd) · [Firefox 附加组件](https://addons.mozilla.org/firefox/addon/tampermonkey/)
2. 在 Edge 打开 `edge://extensions`，进入 Tampermonkey 的详细信息。若有「允许用户脚本」，使用这个开关。若 Tampermonkey 仍提示权限不足且 Edge 没有该开关，按官方说明开启扩展页的开发人员模式。Firefox 在 `about:addons` 确认扩展已启用。[Tampermonkey 执行权限说明](https://www.tampermonkey.net/faq.php?locale=en&q=Q209)
3. 从仓库根目录运行 `python servers/userscript_server.py`，保持进程运行至两个浏览器均完成安装。Windows 上也可以用 `py -3` 或双击 `servers/start-userscript-server.bat`。默认服务只监听 `127.0.0.1:8766`。在 PowerShell 中生成安装链接，文件名中的中文、空格和标点会通过 URL 编码保留。

   ```powershell
   Get-ChildItem -LiteralPath scripts -File -Filter '*.user.js' | ForEach-Object {
       'http://127.0.0.1:8766/userscripts/' + [Uri]::EscapeDataString($_.Name)
   }
   ```

4. 在每个浏览器的 Tampermonkey 管理面板中先按 `@namespace` 和 `@name` 找现有条目。版本已一致时跳过，更高版本或同版本的本地修改保留并报告。缺少或版本较旧时打开对应安装链接，核对安装页的脚本名、版本和授权后选择安装或更新。若浏览器只显示源码，在管理面板的「实用工具 → 从 URL 导入」粘贴安装链接。如果本机没有 Python，可以用管理面板编辑器保存本地完整脚本，同名条目在原编辑器里更新，保留原有数据。[安装说明](https://www.tampermonkey.net/faq.php?locale=en&q=Q102) · [从 URL 导入](https://www.tampermonkey.net/faq.php?locale=en&q=Q106)
5. 管理面板的脚本和设置按浏览器与配置文件隔离。分别核对已安装条目的版本和启用状态。对于旧脚本名、改名后的脚本或其他管理器中的副本，先核对重叠的 `@match`，保留现有数据，发现重复运行时报告。浏览器工具无法操作扩展页或系统确认框时，交给用户完成该步骤，再核对实际结果。

## 验证与功能依赖

- 仅安装时，在 Tampermonkey 面板核对全部条目。可以打开 `https://gemini.google.com/` 检查「Gemini 快速输入助手」是否显示入口，无需发送消息。安装验证期间避免打开可能自动执行点赞、投稿、采集或已有续跑任务的页面。不要用实际写入账号的操作做冒烟测试。
- 自动点赞使用各自脚本设置中的 DeepSeek API Key。Pixiv 批量投稿需要本机 `works.json` 和图片服务，缺少作品标签时还需在 Tampermonkey 菜单配置标签服务的 API Key。Pixiv/chichi-pui 联动助手两端应在同一浏览器配置文件中使用，服务端投稿模式另需 `127.0.0.1:18765` 的任务服务。Twitter/X 内容采集器需要另行提供 `127.0.0.1:8765` 的本地采集服务。只有用户要求开通相应功能时才配置这些依赖。
- 元数据指向 `127.0.0.1:3080/userscripts/` 的脚本需要该地址才能按内置 URL 检查更新。需要这个更新路径且 3080 空闲时，运行 `python servers/userscript_server.py --port 3080`，安装链接也改用 3080。检查更新前先取得仓库的新版本。仅安装一次时，确认两个浏览器都完成后可停止临时服务。
- 汇报仓库提交号或安装包版本、Edge 和 Firefox 各自的安装与版本核对结果、保留的既有脚本及仍缺的功能依赖。区分已在管理面板确认安装和已在实际页面验证运行。
