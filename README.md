# 自媒体工作台

上传一条视频，统一安排抖音、微信视频号、小红书和 B 站的发布，随后在运营大屏对比各平台的播放、互动和粉丝变化。

## 使用流程

1. 在账号管理中登录平台账号，发布前核对登录状态。
2. 在发布工作台上传视频、设置封面与文案，勾选账号，选择立即同步或定时发布。
3. 在预览页检查各账号的发布条件，按账号选择手动确认或自动提交。手动模式需要在平台页面完成最后提交。
4. 在发布记录中查看处理进度。预约成功后，仍需等到计划时间并核对实际发布结果。
5. 在作品数据中采集平台数据，通过运营大屏查看汇总，或进入作品列表核对明细。

同步助手通过浏览器操作各平台的创作者页面。登录过期、平台审核或投稿限制都可能影响发布结果。

## 上传中断与恢复

上传多条视频时，页面会显示当前文件和进度。请在原页面点击「仅重试失败的 N 条」。已收到回执的视频直接恢复，未收到的沿用原编号重试。切换草稿后再重试更换视频，会另存为新草稿。同一标签页刷新后，可点「查找上次上传的 N 条视频」找回回执。只保存编号和文件信息，浏览器不会保留原文件。查不到回执时可稍后再查或重新选择原视频，关闭标签页前请处理完毕。如果浏览器保存草稿失败，可清理存储空间后点击「重新保存草稿」。

接入方为每次新的上传操作生成一个 UUID，在 `POST /api/assets` 的 `Idempotency-Key` 请求头传入。重试同一文件时沿用该编号，省略请求头仍会新建素材。通过 `GET /api/assets/by-request/{uuid}` 可读回素材编号、文件名、字节数和 SHA-256。找不到回执返回 404，编号冲突、已保存视频缺失或被改动返回 409。上传和查回执都不会创建发布批次。正常启动时会自动建回执表。新上传视频在预检及交给同步助手前核对文件指纹。旧素材保留原记录，仅核对文件是否存在和大小。

开发验证时，在后端目录安装测试依赖 `httpx` 后运行 `python -m unittest discover -s tests -p test_asset_upload.py`。在前端目录运行 `npm run build`，再用安装了 Playwright 和 Chromium 的 Python 运行 `python tests/upload_ui.py`。页面测试拦截网络请求，使用虚构素材。

## 本地试跑

侧栏「询盘线索」支持手动登记抖音评论，也可粘贴 `$douyin-comment-leads` 输出的「工作台导入 JSON」。按来源、设备和状态筛选后，可回到原视频核对并记录跟进。重导同一条评论时保留已有状态和备注。

「搜索抖音」需要本机安装并打开 ego lite。搜索采用抖音的「半年内」和「综合排序」，滚动到结果末尾或停止加载。工作台筛选最近三个月发布的相关作品，每轮筛查近 30 天内读到的评论。搜索完成后可切换最近 3、7 或 30 天的评论数量和疑似询盘列表。结果会显示作品覆盖和评论读取量，可回看原视频并勾选导入。抖音要求登录或验证时，在 ego lite 完成后回工作台重试。

多个关键词可写成 `#床垫拉扣机#床垫打纽机`，最多 5 个词。每个词单独搜索，按作品 ID 合并去重。一轮约有 4 分钟的浏览器运行时间。达到时间上限时，页面会显示当轮已覆盖范围。

### 微信视频号搜索

在工作台「询盘线索 → 搜索作品评论」选择「微信视频号」。电脑微信已登录时，脚本自动进入「发现 → 搜一搜」。如收到登录提示，先在电脑微信登录再搜索。每轮返回读到的近 30 天评论统计和疑似询盘，结果可以切换 3、7 或 30 天。勾选导入后可按平台筛选和记录跟进。视频号作品命中询盘时会尝试取得官方分享链接，导入后可点「查看原视频」。旧线索再次搜到且取得链接时可勾选补充链接。

同一个脚本也可单独运行并输出 JSON。

登录电脑微信后，在工作台目录运行下列命令。脚本操作电脑微信的「搜一搜」，输出独立的 JSON 结果。

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\Search-WeChatLeads.ps1 -Keyword "床垫拉扣机" -Days 30
```

默认输出到当前目录的 `wechat-leads.json`，可以用 `-OutputPath` 指定文件。关键词用 `#` 分隔，评论时间支持 3、7、30 天。脚本选择「最新」，保留最近三个月发布的作品和日期需要核实的卡片。列表末尾连续三张作品明确早于截止日期时，会以「达到三个月日期范围」结束翻页。卡片只显示「3 个月前」时，会打开相关作品核对实际发布日期。JSON 中的 `keywords`、`videos` 和 `leads` 分别记录各词覆盖、作品读取状态和疑似询盘。运行时请保留微信窗口和当前登录账号，等脚本完成后再切换页面。

### 本机询盘 Agent

启动本机工作台，在其目录运行以下命令。入口复用相邻的 `python-harness-v1.8`，每轮调用一次工作台搜索工具。电脑微信和 ego lite 的登录要求与工作台搜索相同。

```powershell
$env:PYTHONPATH = (Resolve-Path '..\python-harness-v1.8').Path
.\.venv\Scripts\python.exe -m pip install -r ..\python-harness-v1.8\requirements.txt
.\.venv\Scripts\python.exe .\scripts\lead_agent.py --rules '查微信视频号最近 30 天的床垫围边机询盘'
```

`--rules` 按示例句式提取平台、关键词和天数，无需模型 Key。配置进程环境变量 `DEEPSEEK_API_KEY` 后，去掉 `--rules` 即可使用现有 DeepSeek 适配器理解指令和汇报结果。

### 飞书私聊和群聊试点

在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用并开启机器人。先启动下方的长连接，再在「事件与回调」选择长连接并订阅 `im.message.receive_v1`。开通 `im:message.p2p_msg:readonly` 和 `im:message:send_as_bot`，将应用的可用范围设为试用人员，然后发布版本。

在工作台目录的 PowerShell 中配置并启动。`--discover-open-id` 只在终端显示私聊发送者的 Open ID。应用发布后，私聊机器人发一条测试消息取得自己的 Open ID，用 `Ctrl+C` 停止查看模式，再启动查询模式。

```powershell
$env:PYTHONPATH = (Resolve-Path '..\python-harness-v1.8').Path
.\.venv\Scripts\python.exe -m pip install 'lark-oapi>=1.7.3,<2'
$env:FEISHU_APP_ID = Read-Host '飞书 App ID'
$env:FEISHU_APP_SECRET = Read-Host '飞书 App Secret' -MaskInput
$env:DEEPSEEK_API_KEY = [Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY', 'User')
.\.venv\Scripts\python.exe .\scripts\feishu_lead_bot.py --discover-open-id
$env:FEISHU_ALLOWED_OPEN_IDS = Read-Host '获授权的 Open ID，多个用逗号分隔'
.\.venv\Scripts\python.exe .\scripts\feishu_lead_bot.py
```

群聊需要在飞书应用中开通 `im:message.group_at_msg:readonly`，并把机器人添加到试用群。在本机设置 `FEISHU_BOT_OPEN_ID` 为机器人自身的 Open ID。在查看模式下，由试用人员在群里发「@询盘助手 测试」，终端会显示发送者和群 ID。将获准发送者设置到 `FEISHU_ALLOWED_OPEN_IDS`，将群 ID 设置到 `FEISHU_ALLOWED_GROUP_IDS`。本机已保存加密凭证时，也可分别把这两项放在 `.data/feishu-bot-open-ids.txt` 和 `.data/feishu-bot-group-ids.txt`，由 `scripts/Start-FeishuLeadBot.ps1` 读取。

工作台启动后，私聊机器人发「查微信视频号最近 30 天的床垫围边机询盘」。在授权群里发同一句话时先 @ 询盘助手。机器人逐条调用本机 Agent，并回复触发查询的消息。搜索需要电脑微信保持登录。试点的排队和消息去重状态保存在当前进程内。

「询盘智能体」使用 `Start-FeishuLeadBot.ps1 -Profile agent` 启动。已授权的群使用 `.data/feishu-agent-group-ids.txt` 配置，群成员 @ 智能体即可发起即时查询。私聊和定时任务继续按 `.data/feishu-agent-open-ids.txt` 中的用户授权。

群聊开通飞书 `im:message.group_msg` 后，发起人在最近一次 @ 开始的对话下回复时，可以省略 @。本机只把已授权群里的匹配回复交给 Agent。普通群消息和其他成员的无 @ 回复会被忽略。桥接重启后，在群里 @ 一次即可重新建立回复关系。

在同一会话接着问「抖音也查一下」或「改成最近 7 天」，Agent 会沿用上次的其他搜索参数。历史保存在本机 `.data/feishu-inquiry-sessions/`，私聊和各群按发送者保存独立会话。查看上一轮的结果或原视频链接可以直接追问。

授权用户可以在飞书发「5 分钟后查询微信床垫打纽机」「明天中午 12 点查询微信视频号的床垫打纽机询盘，只查一次」或「每天中午 12 点查微信床垫打纽机」。群里先 @ 询盘智能体。未指定评论时间时沿用当前会话最近一次查询的范围，首次默认近 30 天。定时任务保存在本机，到点与即时查询排队执行。一次性结果回复原指令，每日结果按北京时间发回原会话。停机错过多次每日任务时，恢复后补跑一次，再按原定时间继续。执行需要飞书桥接及工作台运行，微信视频号还需要电脑微信已登录。用「取消定时任务 + 编号」可取消本人在当前会话安排的待执行任务；也可用一句话指定原任务编号或原时间，再说明新的时间、关键词或平台。不能唯一确定原任务或新的条件无效时保留原任务。

## 独立启动

首次使用源码版时先按下面的命令准备后端依赖和前端构建。之后可双击 [Open-Workbench.cmd](Open-Workbench.cmd)，会在本机启动服务。没有 ego lite 时会用默认浏览器打开编辑页面。使用本地上传、草稿和预览无需启动 OPC。账号登录与平台同步另需 ego lite、同步助手和相应平台账号。请保留已有账号和浏览器配置。

- `Open-Workbench.cmd --check` 检查前端构建和后端依赖，不启动服务。
- `Open-Workbench.cmd browser` 在默认浏览器打开页面，不打开平台账号窗口。
- `Open-Workbench.cmd server` 仅启动服务。可手动打开 [发布工作台](http://127.0.0.1:8000/)。

在项目根目录的 PowerShell 执行以下命令。服务默认监听本机回环地址，浏览器打开 [发布工作台](http://127.0.0.1:8000/)。

```powershell
python -m venv .venv
& .\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
npm --prefix frontend ci
npm --prefix frontend run build
& .\.venv\Scripts\python.exe -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000
```

本机试跑使用 SQLite 和项目内的 `.data/` 目录。草稿保存在当前浏览器，确认后的任务写入数据库。各平台均由运营在官方后台核对并发表。

## Windows 免安装包

在已配置项目依赖的 Windows x64 开发机上执行 `pwsh -File scripts/Build-Portable.ps1`。脚本将编译后的前端、Python 服务、Node.js、浏览器和扩展打包到 `dist/` 下的 ZIP。

接收方完整解压后双击「启动工作台.cmd」。首次启动会在 `%LOCALAPPDATA%\ZolytechWorkbench` 建立独立的数据目录和浏览器配置。解压目录里附有使用说明。

## 平台同步扩展

「账号管理」提供各平台的官方登录入口。各平台默认账号使用 ego lite 的默认配置，同一平台新增的账号使用独立的 ego lite 浏览器配置。登录状态及同步助手配置按浏览器配置保存，后续打开账号可以复用。

在对应 ego lite 账号空间登录官方后台后，保留创作者首页或账号资料标签，回到工作台即可检查账号 ID。账号管理还显示同步助手是否在线。

1. 新增的 ego lite 独立配置首次使用时，在扩展管理页选择「加载未打包的扩展程序」，加载 `browser-extension/extension` 目录，再点击工作台中的打开账号。后续启动会自动核对版本和账号绑定。
2. 打开 [本地工作台](http://127.0.0.1:8000/)，创建任务并选择发布账号。工作台将任务路由给对应 ego lite 配置中的同步助手。
3. 如果打开的是登录页，请在该窗口完成官方登录。工作台会显示「等待登录」，登录完成后自动继续。显示「已填好，待确认」后，在官方页面核对并自行发表，再登记结果。

B 站同步会上传视频并填写标题和简介。请在投稿页检查分区和稿件类型，再提交稿件。

扩展来源为 MIT 项目 [auto-publish](https://github.com/xiaoliangliang/auto-publish)，许可证保存在 `browser-extension/LICENSE`。

内部研究笔记、评测输出和运营数据保存在本地。
