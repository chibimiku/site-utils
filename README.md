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

## X 时间线归档

在已登录的 X 首页自动向下浏览，把媒体帖、命中关键词的科技帖以及采集记录保存在本机。浏览器沿用当前页面会话，无需申请 X API 密钥。Python 服务负责持久化和下载，可以在关闭 X 标签页后继续处理已排队的文件。

1. Windows 推荐使用托盘版。首次在仓库根目录安装托盘依赖并启用当前用户登录自启。

   ```powershell
   python -m pip install --target scripts/data/x-tray-deps pystray Pillow
   pythonw -B scripts/x_archive_tray.pyw --enable-startup
   ```

   以后双击 `scripts/x_archive_tray.pyw` 即可静默启动。左键托盘图标打开汇总，右键可打开目录、暂停采集、切换登录自启或退出服务。自启项为当前用户的 `SiteUtilsXArchive`，移动仓库后重新执行启用命令即可更新路径。也可执行 `pythonw -B scripts/x_archive_tray.pyw --disable-startup` 关闭自启。

   命令行版仅需 Python 3.9 或更高版本，运行时保持终端开启。两种方式共享 8765 端口，重复启动会退出。切换启动方式时先退出原服务。

   ```powershell
   python scripts/x_archive_server.py
   ```

   默认写入 `scripts/data/x-archive/`。可在启动时指定目录，例如 `python scripts/x_archive_server.py --dir "D:\X归档"`。
2. 服务启动后，用已装 Tampermonkey 的浏览器打开[本机脚本更新入口](http://127.0.0.1:8765/archive.user.js)，安装或更新到 2.1.0，刷新已打开的 X 标签页。也可以使用[仓库里的脚本](scripts/X-时间线归档.user.js)。首次连接时，允许脚本访问 `127.0.0.1`。脚本使用 `GM_openInTab` 打开专用后台页。
3. 打开已登录的 X 页面，脚本默认会在后台打开一个专用首页。浏览页只显示状态，专用页标题含「挂机」和编号。右下角控制台显示当前挂机页、账号、时间线栏目、断点和下载进度。「全局暂停」停止采集；「关闭自动重开」会记住设置，关闭当前挂机页后不再自动打开，之后点「开启自动重开」即可恢复。挂机页支持「从此处开始」。
4. 点击「本地汇总」查看帖子正文、作者、发布时间、原帖链接、已下载的文件和采集记录。也可直接打开 [本地归档](http://127.0.0.1:8765/)。下载失败时，控制台的「重试失败下载」会重新排队。

**收集范围。** 默认收集页面能识别的帖子图片和视频，包括插画等媒体。科技帖按正文匹配关键词，可以清空关键词，仅归档媒体。图片请求原图，视频优先选取页面已加载数据中码率最高的 MP4。仅有流式播放地址且找不到 MP4 时，汇总会标出缺失并保留原帖和可取得的封面。单文件大小上限为 512 MiB。

**断点与循环。** 首页按账号和栏目分别记录最后一条可见帖子的 ID。帖子、下载队列与断点同时提交到 SQLite，重复遇到同一帖子和媒体地址会合并。每轮先收集新帖并寻找上次的断点，找回前保留旧位置。连续滚动 20 次仍未找到旧帖时，从当前位置建立新断点。每轮滚动最多 120 次，或连续 12 次没有新内容，休息约一分钟后刷新挂机页。浏览器休眠或限制后台计时器时，采集速度会降低。

**掉线恢复。** 服务失联时，右下角显示离线告警，停止滚动并自动重连。服务统一分配挂机权限，旧页面超过 100 秒未报到后允许接替。普通页面不会参与滚动。全局暂停只停止采集，已排队的文件仍会下载。

**磁盘内容。** `archive.sqlite3` 保存索引、断点和每批采集记录，`media/` 存放媒体文件。汇总页展示最近 100 条记录，完整记录保留在数据库中。服务只监听本机 `127.0.0.1:8765`。

**离线帖子。** 服务会在 `posts/<帖子 ID>.html` 为每条归档生成页面，保留采集时可见的正文、作者账号、发布时间、归档时间、原帖链接和媒体。汇总页的「归档 HTML」可以预览。直接双击磁盘上的 HTML 可离线阅读，移动归档时请保留 `posts/` 与 `media/` 的同级关系。长文如果在时间线中折叠，旧归档只包含当时读到的片段。

### 按内容分类

本地汇总可筛选成人、擦边、插画、科技和视频。成人和擦边按图像模型分级。视频在全片均匀取样，短片通常取 16 帧，较长视频约每 3 秒取一帧，最多 96 帧。帧数不足 16 的短片会尝试读取所有帧。旧视频会在启动新版服务后重新识别。正文中的 `#R18` 等明确标签也可触发成人分类。插画、科技和视频标签可以和内容分级同时出现。分类有误时，在帖子下方调整「内容分级」，选「自动」可恢复模型结果。

视觉分类在 Python 服务中本地运行。首次配置需要下载依赖和约 10 MB 的模型，分类时不上传帖子或媒体。模型就绪后，服务会补分类已保存的文件。

```powershell
python -m pip install --target scripts/data/x-classifier-deps onnxruntime opencv-python-headless
New-Item -ItemType Directory -Force scripts/data/x-archive
python -c "from urllib.request import urlretrieve; urlretrieve('https://huggingface.co/deepghs/imgutils-models/resolve/4c0e344/nsfw/nsfwjs.onnx', 'scripts/data/x-archive/nsfw-model.onnx')"
python scripts/x_archive_server.py
```

上面的模型是 [DeepGHS 提供的 NSFWJS ONNX 转换版](https://huggingface.co/deepghs/imgutils-models/blob/4c0e344/nsfw/nsfwjs.onnx)。使用自定义归档目录时，把模型放到该目录，或用 `--model` 指定路径。基础归档仍可仅用标准库启动，汇总会显示待识别文件。
