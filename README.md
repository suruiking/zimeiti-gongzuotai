# 卓力格多平台发布工作台

让运营上传一次设备短视频，在同一页编写文案、勾选平台并查看发布结果。首批平台为抖音、微信视频号、小红书和 B 站。

## 首版流程

上传一条已剪辑的视频 → 写通用文案 → 按平台修改 → 选择平台和账号 → 预览确认 → 提交并查看结果。

首版采用手写文案和人工确认，模型与 Python Harness 留待后续按需接入。一次确认可以提交多个平台，作品公开时间由各平台处理和审核进度决定。首版暂按每个平台一个公司号、一次提交一条视频设计。

## 功能与模块分工

当前可在本机试跑人工发布流程。平台授权和自动发布接入见进度记录。

| 模块 | 职责 |
| --- | --- |
| 发布工作台 | 上传和预览视频，编辑通用及各平台文案，选择账号与平台，确认提交和查看结果。 |
| 发布服务 | 保存素材和草稿，校验权限及平台必填项，将一次提交拆为逐平台任务。 |
| 发布 Worker 与平台接入 | 通过已授权的官方接口上传和提交，跟踪作品状态。需人工提交的平台由工作台提供素材、文案和结果登记入口。 |

首版验收用一条真实设备短视频验证一次上传、两个平台的文案独立编辑和同批提交。至少一个平台由系统自动提交并核对作品状态，另一路可走人工提交。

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

本机日常使用可双击 [Open-Workbench.cmd](Open-Workbench.cmd)。它复用之前运营测试用的 Chrome 配置，并在本地服务停止时启动服务。请保留项目内的 `.data/qa/workbench-extension-v030` 配置目录。平台登录状态由 Chrome 保存，扩展升级后在同一个浏览器重新加载。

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
