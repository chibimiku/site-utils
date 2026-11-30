# Chichi-pui 活人感活动助手

油猴脚本：[chichi-pui-auto-like.user.js](../scripts/chichi-pui-auto-like.user.js)，版本 **1.04**。

用于 `https://www.chichi-pui.com/posts/following/`。每隔一段时间刷新关注流，把作品缩略图画成带编号的拼图，交给 DeepSeek 视觉模型选择，再点击对应作品的「喜欢」按钮。

## 安装与配置

1. 浏览器已安装 Tampermonkey，并登录 chichi-pui。
2. 在仓库根目录运行 `python servers/userscript_server.py --port 3080` 后，打开：
   `http://127.0.0.1:3080/userscripts/chichi-pui-auto-like.user.js`，按油猴提示安装。
   也可以在 Tampermonkey 中新建脚本，粘贴整个 `.user.js` 文件并保存。
3. 打开关注页，右下角出现「Chichi-pui 活人感」面板。
4. 展开「设置」，填写自己的 **DeepSeek API Key**。设置即时保存。
5. 模型默认 `deepseek-flash`；可在「我的口味」中描述喜欢的画风、构图和题材。
6. 点击「仅生成拼图」检查图片采集，再点「AI 试选（不点赞）」检查模型选择；需要马上执行时点击「立即刷新并运行」。

DeepSeek 的视觉接口使用官方 [Vision 文档](https://api-docs.deepseek.com/guides/vision/) 中的 Chat Completions `image_url` 格式。API Key 需要用户自行配置；脚本没有内置 Key，也不读取其他脚本的 Key。

## 默认行为

| 设置 | 默认值 |
| --- | --- |
| 自动运行 | 开启；配置 Key 后开始倒计时 |
| 刷新间隔 | 10 分钟，可调 1–1440 分钟 |
| 每轮最多喜欢 | 5 件，可调 1–15 件；模型允许一件不选 |
| 每日最多点击 | 60 次，包含未确认结果的尝试 |
| 每轮最多看图 | 当前页面前 48 件，可调 1–72 件 |
| 点击间隔 | 4 秒，可调 2–60 秒 |
| R-18 | 跳过页面明确标记的 R-18 作品 |

每轮都重新加载关注流第 1 页，保留画风等筛选条件，清掉 `page/p/cursor/offset` 分页参数。刷新前在当前标签的 sessionStorage 中保存短期接续记录，新页面接手执行；过期记录和暂停前的记录不会执行。

只看当前页面已渲染的作品，不自动翻页或无限滚动。「仅生成拼图」不调用模型；「AI 试选」调用模型但不点赞。两者都不刷新当前页面。

面板可折叠。浏览器后台限速、休眠或电脑睡眠会延迟执行，关闭浏览器后不运行。

## 喜欢按钮与防重复

根据用户提供的真实按钮 HTML，优先匹配：

```html
<button data-like-image-post-id="作品 UUID"
        class="p-image-cards-with-like__item-like-button
               p-image-cards-with-like__item-like-button--outlined">
```

`data-like-image-post-id` 把按钮绑定到对应作品；`--outlined` 是未喜欢的空心图标。它的 SVG path 本身也有灰色填充，因此不能把 `fill !== none` 当作已喜欢。

用户补充的已喜欢 HTML 确认：本站使用一对按钮，通过 `is-hidden` 切换显示状态。未喜欢时，`data-like-image-post-id` 的空心按钮显示；已喜欢时，该按钮隐藏，带同一作品 ID 的 `data-unlike-image-post-id` 按钮显示。脚本优先按可见按钮的操作属性判断状态，不依赖猜测图标颜色；隐藏按钮不参与当前状态判断。

点击前重新读取状态，已喜欢或状态不明确时不点击；点击后等待同一作品可见的 unlike 按钮确认成功。取消喜欢按钮仅用于读状态，**不会作为点击目标**。兼容显式的 `aria-pressed/data-liked` 等其他状态证据。卡片没有可辨认的控件时，会加载同站作品详情 iframe 核对并尝试原生按钮。

脚本在点击之前记录作品 ID，结果超时也保留防重复记录，避免网络响应丢失后再点一次取消喜欢。每日计数分别显示「确认喜欢」和「点击尝试」。脚本保存最近 5000 条尝试记录，已处理作品在提交模型前排除；模型编号只从实际成功加载的图片中生成，失败缩略图不会被误选。

多标签页优先通过 Web Locks 互斥；不支持时使用带心跳的执行租约。每次点击前检查租约，防止旧标签从休眠恢复后与另一个标签同时执行。「暂停 / 停止」停止当前任务、取消网络请求，并关闭自动运行。

## 调试控制台与日志导出

右下角面板里有可折叠的「调试控制台」，实时显示 `[DEBUG]`、`[INFO]`、`[WARN]`、`[ERROR]` 日志。它保留最近 200 条可读日志和 300 条结构化调试事件，页面自动刷新或手动刷新后仍能接着查看；「清空控制台」同时清掉本标签保留的旧日志。

遇到问题时，在控制台点 **「导出日志」**，把下载的 `chichi-pui-auto-like-debug-时间戳.json` 发给我即可。油猴菜单中也提供同名入口。

导出内容包含：

- 版本、页面状态、当前阶段、倒计时、执行锁与每日计数。
- 作品采集数量、排除原因、图片地址被过滤的数量和域名、缩略图请求状态与耗时。
- 模型名称、拼图张数、选择结果、理由与 Token 用量。
- 点击前后按钮的 like/unlike 作品 ID、class、可见性、禁用状态及确认结果；隐藏按钮也会列在诊断中，方便排查双按钮切换。
- 最近的运行日志、结构化事件和异常堆栈，保留刷新前的事件。

## 数据与隐私

- 登录直接使用当前浏览器会话，不需要在脚本中保存 Cookie。
- API Key 只写入 Tampermonkey 的 GM 存储，只发送到固定的 `https://api.deepseek.com/chat/completions`。
- 发给模型的是编号拼图、作品 ID、标题和用户填写的口味；不包含 Cookie。
- 图片仅从 chichi-pui 的域名、`chichi-pui.imgix.net` 与页面实际使用的 `chichi-pui.akamaized.net` 下载；实际使用其他 CDN 时，诊断会提供被过滤的图片域名以便适配。v1.04 已补上 Akamai CDN 的图片识别和油猴 `@connect` 权限，修复 v1.03 的「未解析到作品」。
- 「导出日志」生成本地 JSON，不含 Cookie、Key 或整页 HTML；日志持久化与导出前会脱敏凭据字段。
- API 错误不会把原始响应正文写入日志，避免服务端回显 Key。
- 标题与偏好按完整 Unicode 字符截断，模型请求序列化时修复孤立代理字符，避免 emoji 被截成半个字符造成 JSON 解析错误。

## 验证范围

执行 `node --test tests/chichi-pui-auto-like.test.cjs` 可验证原生按钮识别、双按钮显示切换、取消喜欢保护、按 ID 定位、重复与未知状态保护、每日额度、刷新接续、多标签互斥、DeepSeek 请求格式、日志跨刷新保留与脱敏、Akamai CDN 采集及 Unicode 字符处理等逻辑。当前共 26 项测试。

本次开发的登录态实测未完成：带用户提供 Cookie 的只读 HTTP 请求被 Cloudflare 返回 403；工具浏览器显示登录页；Windows 浏览器控制随后因不支持 URL 安全校验被工具停止。按钮定位与已喜欢状态已按用户提供的两份 HTML 适配，但完整拼图、真实站点点击与真实 DeepSeek 调用仍需安装后验证。首次使用可先运行预览和试选；识别失败时使用「导出日志」。
