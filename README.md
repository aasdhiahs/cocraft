# CoCraft · AI 守密人跑团台（Windows 桌面版）v0.5.0

> 一个装完即用、双击就开团的 **CoC 7th（克苏鲁的呼唤第 7 版）** 跑团软件：39 部模组的公开简介已全部爬进入库，选好就能开团；也可以导入自己的正文、自建剧本、让 AI 或离线模板守秘把团带完。所有剧本、角色卡与存档只保存在本机。

![首页](smoke/01-home.png)

---

## v0.5.0 更新（联机分线 + 八项体验修复）

- **联机分线（视角分开）**：每位玩家拥有独立剧情线（场景、日志、线索、选项、检定、幕间成长、结束态）；A 选 1、B 选 2 各自走自己的分支，互不串线。事件按收件人定向广播、`lastSeq` 重连只补发公共 + 自己的事件；AI 守密人每线单角色会话；人类守密人 GM 通过「视角对象」单线操作，可勾选「旁白发给全体」。大厅新增「开团导语」卡片。
- **成长结算后恢复选项**：`pending` 才压制选项，`done` 立即重算并下发 2–4 条；关闭结果弹层后新选项立刻出现且可点击推进（单机 / 联机 / 终幕前后）。
- **开团第一条是正文**：不再把 `scenario.intro` 塞进叙事流（只作大厅/提示词导语）；导入正文自动识别并归入前言/简介标题，不占第一幕；仅含简介的爬取条目会给出明确提示。
- **行动反馈兜底**：所有拒绝/空响应/异常路径都写入可见系统条目；前端单飞锁防连点；联机 15 秒超时提示并恢复输入；打字机后台节流不卡半截；滚动仅在底部跟随。
- **中继稳定与自动重连**：Hub 旧连接代际校验 + 2.5 秒离线宽限去抖 + 60 秒最终散房；房主中继连接加入应用层心跳（12s/36s）、自动 `relay:hostResume` 重连并重发全量状态；LiteWebSocket keepalive 与死连接清理；客户端 pong 超时主动重连。E2E 强断房主全部 WS 后约 43ms 恢复、无离线刷屏、房间未解散。
- **角色面板完整属性**：本人角色摘要含 STR/DEX/INT/CON/APP/POW/SIZ/EDU、幸运/神话/年龄/移动/技能/武器/物品/背景；他人仅公开摘要，不下发技能与属性；面板所有字段 `—` 兜底。
- **旧版本残留自动清理**：发版端 `scripts/clean-old.cjs`（`npm run clean:old` / `release-github --clean-only`）清理旧 release 产物与旧 Release/tag；客户端启动异步清空 updater `pending/`、旧版安装包与过期 `cocraft-*` 临时目录，绝不触碰用户存档数据。
- **中继地址不再切页失效**：共享 `shared/relay-url.cjs` 统一规范化（https→wss、保留 `?sharecode=`、空/空白/非法协议明确报错）；设置页防抖自动保存 + localStorage 草稿 + 卸载 flush；联机页就地填写/规范化预览/测试中继/「使用内置中继」，加入地址自动带入。
- **测试**：`npm test` 共 **81 项**全过（新增 `v05-fixes.test.cjs` 12 项 + 流程/联机补充）；`npm run smoke` **16 步**、`COCRAFT_SMOKE_ROOM=1 npm run smoke` **25 步**全过；真实 Electron + 中继重连 E2E 通过（`docs/v05-e2e-relay-reconnect.json`）。
- 安装包：`CoCraft-Setup-0.5.0.exe` / `CoCraft-0.5.0-portable.exe`。详细改动见 `docs/M4-分线与修复.md`。

## v0.4.1 更新（OpenCode 网关会话头兼容）

- **修复「导入自己的 API 测试连接报 HTTP 400 `MissingSessionID`」**：OpenCode Go / Zen 网关（`https://opencode.ai/zen/go/v1`）要求请求带稳定的 `x-opencode-session` 会话头，否则返回 400。现在：
  - 设置页/存档新增稳定的安装会话 id `llmSessionId`（`oc_` + 32 位随机十六进制，首次加载生成并持久化，重启不变）；
  - 地址主机匹配 `opencode.ai`（或含 opencode 的反代）时首次请求即附带 `x-opencode-session`；
  - 其它自定义地址/反代若返回 `HTTP 400` 且内容含 `MissingSessionID` / `x-opencode-session`，自动补头重试一次，并记住该地址后续直接带头；
  - 网关错误体压缩成「HTTP 400: MissingSessionID: …」可读提示，不再直接抛出整段 JSON。
- 设置页「接口地址」下方增加 OpenCode 网关说明。
- 测试：新增 `electron/tests/opencode-session.test.cjs` 5 项（本地 mock 400→补头重试→成功、稳定 session 复用、强制带头、持续失败可读报错、Store 持久化），`npm test` 共 **68 项**。
- 安装包：`CoCraft-Setup-0.4.1.exe` / `CoCraft-0.4.1-portable.exe`。
- **发版自动清理旧版本残留**：`npm run release:github` 成功后自动只保留当前版本（`release/` 仅留当前安装版/便携版/blockmap/latest.yml 与当前 `win-unpacked`；删除 `release-v*`、`release-github*` 临时构建目录与 `updates/` 测试更新源；GitHub 上删除旧 Release、旧资产与旧 tag，只保留当前 tag）。`--no-clean` 可跳过清理；本地若文件被占用会打印提示，关闭占用程序后手动删除即可。

## v0.4.0 更新（行动选项 + 幕间成长）

- **每回合行动选项可直接点击发送**：进行中每回合给出 2–4 条完整可执行的行动选项（AI 守密人固定要求 3 条并强化解析容错；本地模板守秘保证 2–4 条且每条都能被规则引擎承接）。**点主按钮 = 直接作为本轮行动提交**；每条右侧铅笔按钮 = 只填入输入框供修改。联机行动模式同样可用，选项中不出现未发现线索名称/揭示文本。旧存档缺选项自动补齐。
- **幕间成长机制**：进入下一幕前与结局后弹出「幕间 · 成长结算」——统计本幕**成功使用过的技能**（同技能去重），逐项做 CoC 成长检定（d100 > 当前值或 >95 → 成长 1d10，上限 99，写回技能表、基础技能自动补入）；同时休整：HP +1d3（不超上限，HP≤0 不自动恢复）、SAN +1d3（上限 99−神话技能）、MP 回满。单机可勾选「同时写回我的角色卡」（默认勾选）；联机每位玩家各自结算自己的角色，离线队友由房主端自动代结算；待结算期间禁止行动，结算后恢复下一幕选项；回溯上一轮会把幕间/成长/恢复一并撤销；成长结果写入日志卡片并包含在 Markdown 导出中。
- **防剧透与联机同步**：新增 `room:interlude` 客户端消息与 `games:interlude` 本地 IPC；宾客只拿到公开进度与**本人**的 ticks/结果，他人 ticks、完整前后值、骰点与技能表不下发；`done` 状态保留结果给最后结算的玩家，下一次行动/守密人操作或回退时清除。公开 `growth` 日志条目只含技能名/是否成长/成长值与休整增量，不写技能绝对值。
- **测试与文档**：新增 `electron/tests/growth-options.test.cjs` 14 项，`npm test` 共 **63 项**；`npm run smoke` **16 步**（新增选项点击、幕间弹层、结算结果），`COCRAFT_SMOKE_ROOM=1 npm run smoke` **25 步**（新增联机幕间：房主与脚本玩家分别结算→done→继续），截图见 `smoke/18-interlude-modal.png`、`smoke/19-interlude-result.png`、`smoke/20-option-click.png`、`smoke/21-room-interlude.png`。规则、数据与投影清单见 `docs/M3-选项与成长.md`。
- 安装包：`CoCraft-Setup-0.4.0.exe` / `CoCraft-0.4.0-portable.exe`。

## v0.3.1 更新（GitHub Releases 更新源）

- **更新源改为 GitHub Releases**：`package.json → build.publish[0].url` 指向 `https://github.com/aasdhiahs/cocraft/releases/latest/download/`，客户端默认直接检查该仓库最新 Release 的 `latest.yml` 与安装包；设置页「自定义更新源地址」也可以只填仓库链接 `https://github.com/aasdhiahs/cocraft`，会自动映射到同一地址。
- **一键发版**：`npm run release:github`（`GITHUB_TOKEN=…`，仓库默认取 `package.json` 的 `repository`）→ 构建 0.3.1 安装版 / 便携版 → 创建或复用 `v0.3.1` Release → 上传 `latest.yml`、`CoCraft-Setup-0.3.1.exe`、`.blockmap`、便携版。
- **仓库**：https://github.com/aasdhiahs/cocraft（Public；源码 + 文档 + 每次发布的 Release 资产即更新源）。
- 安装包：`CoCraft-Setup-0.3.1.exe` / `CoCraft-0.3.1-portable.exe`。
- 测试：`npm test` 49 项全过。

## v0.3.0 更新（联机模式 M2）

- **多人联机（房主直连 + 中继）**：首页/侧栏新增「联机」。房主选剧本、守密人模式（AI 守密人 / 人类守密人）、联机方式（本机直连 / 中继服务器）→ 生成 6 位房间码与局域网地址 → 其他玩家输入地址 + 房间码 + 昵称 + 角色卡加入大厅 → 准备 → 开始后所有人进入同一场团：共享叙事流、线索板、场景进度与玩家状态，各自看到自己的角色卡。最多 8 人（含房主）。
- **双模式共用一份核心**：新增 `shared/protocol.cjs`（协议校验 + 服务端防剧透投影 `guestView`）与 `shared/room-hub.cjs`（与传输无关的 RoomHub：房间码、成员、seq 事件环形缓冲 300 条、lastSeq 重连补发、断线宽限、同 IP 5 次错码限流）。直连模式 hub 跑在房主主进程（内嵌 ws 7799+）；中继模式 hub 跑在仓库内 `server/index.cjs`（只做房间码/成员/路由/广播，不跑 GM、不存 API Key；附 `Dockerfile` 与 `docker-compose.yml`）。
- **权威端与规则**：`electron/services/room-game.cjs` 维护多角色会话；`fallback.cjs` / `gm.cjs` 向后兼容改造（`fallback.act(..., {character})`、系统提示列出全部调查员与「本轮行动者」、`skill_check/san_check/apply_effect` 支持 `actor` 参数），单人路径 17 项旧测试保持原样通过；行动队列串行处理，`gm_thinking` 期间禁用提交。
- **防剧透硬边界**：宾客拿到的每条 `room:state` / `room:event` 都经过服务端投影：物理删除 `synopsis/secrets/npc.secret/endings/world/rawText` 与未发现线索，他人 `skills` 不下发；`hostToken/resumeToken` 不出现在任何广播、邀请或导出中。单测对序列化后的宾客消息做字符串级断言。
- **对局体验（M2.2）**：大厅准备/取消准备、复制邀请、踢人、移交房主、开始校验；对局三栏复用 Play 抽出的 `EntryView / CharacterPanel / ClueBoard`，支持行动 / 聊天 / 掷骰三种输入、行动建议芯片、线索板与每人 HP/SAN 迷你条、连接状态圆点（已连接/重连中）、断线自动重连（0.5→1→2→4→8s 退避，带 lastSeq 只补发缺失事件）、离线标记、房主结束房间归档 `roomArchives`（最多 20 场）、房主导出整场 Markdown。
- **人类守密人模式**：房主不挂角色卡，输入旁白/裁定；「守密人面板」提供发起技能检定 / SAN 检定、发放线索、调整 HP/SAN/MP 与状态、发放物件、推进/回退幕、以输入框内容作结局（均走规则引擎记账并广播）。未实现「AI 辅助生成台词」。
- **中继部署**：`cd server && npm install && npm start`（默认 8799）或根目录 `docker compose up -d`；设置页新增「联机与中继」面板（中继地址、昵称、测试中继）。
- **测试**：新增 `electron/tests/room.test.cjs` 12 项（协议投影、直连全流程与事件序列、踢人/移交/迟到者、混入秘密的投影、错误码/限流、lastSeq 重连与缺口回全量、人类守密人、多角色引擎与 AI GM actor 闭环、中继转发等价），`npm test` 共 47 项；`COCRAFT_SMOKE_ROOM=1 npm run smoke` 新增联机 8 步（建角/加入/准备/开始/行动/离线/重连），截图见 `smoke/13-multi-page.png` ~ `smoke/17-room-reconnected.png`。设计说明见 `docs/M2-联机设计.md`。

## v0.3.0 更新（远程更新模块）

- **远程更新（M2.5）**：设置页底部新增「更新」面板，显示当前版本与状态（检查中 / 已是最新 / 发现新版本 + 更新说明 / 下载进度条 / 已就绪 / 温和错误提示）。技术路线：`electron-updater`（生产依赖）+ 可配置的 HTTPS 静态更新源（generic feed，0.3.1 起默认指向 GitHub Releases `https://github.com/aasdhiahs/cocraft/releases/latest/download/`，可在设置页改成自己的地址，或由环境变量 `COCRAFT_UPDATE_FEED` 覆盖）。
- **绝不静默安装**：`autoDownload=false`、`autoInstallOnAppQuit=false`；只有用户点「重启并安装」才执行 `quitAndInstall`。启动 5 秒后静默检查（每 24 小时最多一次、失败静默、不阻塞首屏），发现新版本只在右下角提示一次；点「稍后」记入 `dismissedUpdateVersion`，同一版本不再提醒。
- **便携版**：不参与 NSIS 自动安装，只请求 feed 的 `latest.yml` 做数值版本比较，提示手动下载，且只允许打开与 feed 同源的下载页。
- **安全**：feed 只接受 `https://`（仅 `127.0.0.1` / `localhost` 允许 http 用于本地测试），主进程二次校验；安装包按 `latest.yml` 的 `sha512` 校验，校验失败进入错误状态且不可安装；更新说明纯文本渲染并截断 600 字；未打包/开发模式禁止安装。
- **GitHub 仓库更新源**：设置页「自定义更新源地址」可直接填 GitHub 仓库链接（`https://github.com/用户名/仓库`），软件自动映射为 `…/releases/latest/download/` 拉取 `latest.yml` 与安装包；`npm run release:github`（`GITHUB_TOKEN` + `GITHUB_REPO=owner/repo`）一键构建并发布到 GitHub Releases，详见 `docs/发布与更新.md` 第 6 节。
- **测试与文档**：新增 `electron/tests/updater.test.cjs`（20 项：版本比较、状态机、安装门禁、静默频率与忽略版本、feed 校验与优先级、便携版分支），`npm test` 共 35 项；`npm run smoke` 新增「更新面板」步骤（只验证 IPC 与状态机，不联网）；发布步骤与本地测试源见 `docs/发布与更新.md`。
- 安装包：`CoCraft-Setup-0.3.0.exe` / `CoCraft-0.3.0-portable.exe`（0.3.0 产线），`latest.yml` 随包产出；0.3.1 起默认更新源为 GitHub Releases。

## v0.2.0 更新

- **剧本库 39 部模组简介一键爬取入库**：`scripts/fetch-seed.cjs` 抓取克苏鲁公社 39 个模组详情页的公开正文（作者的话 / 简介 / 背景）与下载页链接，生成 `electron/seed-scenarios.json`；首次启动自动并入剧本库，每部都是可开局的剧本（单幕「模组简介」），并带「可开团」标记。应用内「剧本库 → 重新爬取全部简介」可随时重抓；「开始这个团」一键带内置调查员开局，「编辑剧本」可继续扩写。
- **全新视觉（台灯下的夜读）**：深焙褐底 `#221B16`、暖栗壳卡片 `#2E251E`、米白正文 `#F2E5D3`、亚麻棕次要文字 `#B9A58F`、焙茶棕分隔线 `#40342A`；炉火橙 `#F08A3E`（深焙褐字）只用于主按钮与进度；橄榄绿 `#9DB46A` 作图形与次要标记（标签、检定徽章、血条、成功状态）；杏橙 `#F4A261` 用于链接与小字强调。圆润无衬线 700 标题、黑体正文、放宽行距、14px 圆角、`0 10px 28px rgba(0,0,0,.4)` 深阴影；去掉全部发光、渐变与冷黑。
- **删掉多余小字**：首页不再堆叠眉标、说明与脚注；各页只保留必要的字段标签、状态与操作提示；播放页去掉 token 计数、底注等装饰性小字。
- 首页插画换成「台灯下的夜读」纯色块 SVG（无发光）；修复模组详情页正文抽取时残留半截 `<a>` 标签的问题；检定结果文案不再重复「成功/失败」。
- 安装包升级为 `CoCraft-Setup-0.2.0.exe` / `CoCraft-0.2.0-portable.exe`。

---

## 功能总览

| 模块 | 说明 |
| --- | --- |
| 剧本库（39 部） | 克苏鲁公社模组元数据：标题、作者、规则版本、人数、难度、年代、地域、类别、评分、封面、原帖与下载页链接；搜索 + 难度/年代/人数/类别筛选 + 排序；「刷新元数据」「重新爬取全部简介」 |
| 模组简介剧本 | 39 部模组的公开简介/作者的话/背景，30–520 字，已在剧本库就绪；带下载页链接（微云），可跳转获取完整模组 |
| 剧本工坊 | 可视化编辑：基本信息、开团导语、真相与禁区、场景（描述/氛围/线索技能+难度/SAN 检定）、NPC、结局；一句话生成 3 幕剧本（有 LLM 用 AI，没配置用本地模板）；导入 `.md / .txt / .json` 正文自动切幕；导出 `.cocmod` |
| 角色卡 | 表单新建、随机属性、JSON 导入导出；自动派生 HP/MP/SAN 初始/闪避/母语；内置示例调查员「林默」 |
| 单人跑团 | 三栏对局界面：角色卡（HP/SAN/MP、8 项属性+幸运/神话/年龄/移动、技能、武器、物品）、打字机叙事流（旁白 / 检定卡 / 线索卡 / 手头物件 / 成长卡）、线索板；每回合 2–4 条可点击行动选项（点击直发）；换幕前/结局后幕间成长结算 |
| AI 守密人 | OpenAI 兼容接口（OpenAI / DeepSeek / Ollama / LM Studio 快捷填充）；工具调用闭环 `skill_check`、`san_check`、`roll_dice`、`apply_effect`、`reveal_clue`、`advance_scene`、`npc_profile`、`add_handout`、`finish_game`；防剧透铁律；失败自动降级 |
| 离线模板守秘 | 无 Key、断网或模型报错时接手：关键词识别调查意图 → 规则引擎检定 → 线索 → 推进 → 结局；内置示例《雾屿灯塔》可拔网线通关 |
| CoC 7th 规则引擎 | 骰子表达式（`NdM`、`4d6k3`、`d100`）、奖励/惩罚骰、大成功 01、大失败（技能值 50 分界）、极难/困难/常规门槛、理智检定与单次损失≥5 标记、技能成长；**AI 只调工具，不能自算骰点或改数值** |
| 多人联机（M2/M4） | 房主直连（内嵌 ws 7799+，6 位房间码、局域网地址、复制邀请）与零依赖中继（`server/`、`relay-deploy/`、Docker）；**每人独立剧情线**（视角/日志/线索/选项/幕间/成长/结束态互不干扰）；AI 守密人（每线单角色）/人类守密人（GM 按视角对象单线操作，可旁白发全体）；大厅准备/踢人/移交房主、开团导语；聊天公共频道、掷骰；房主心跳与断线自动恢复、玩家重连 lastSeq 补发；导出各线记录与本地归档 |
| 远程更新 | 设置页检查/下载/重启并安装；启动静默检查（每 24 小时最多一次）；GitHub Releases 更新源；便携版手动下载提示；发版/启动自动清理旧版本残留（不碰用户数据）；详见 `docs/发布与更新.md` |
| 存档与安全 | 本地 JSON 原子写入；回溯上一轮（最多 40 快照，30 个存档）；导出 Markdown 记录；API Key 用 Windows 系统加密（safeStorage/DPAPI）保存，仅主进程解密；数据目录一键打开；JSON 备份 |

### 规划中（尚未包含）

- Excel（`.xlsx`）角色卡导入；`.docx / .pdf` 正文解析
- 战斗轮、武器表编辑、临时疯狂表结算

---

## 联机怎么玩

1. **房主**：侧栏「联机」→「创建房间」→ 选剧本、AI 守密人（或人类守密人）、本机直连（或中继服务器）、自己的角色卡与昵称 →「创建联机房间」，大厅会显示 6 位房间码与局域网地址（如 `192.168.1.23:7799`）。把「复制邀请信息」发给朋友。
2. **玩家**：同一 Wi-Fi 下打开 CoCraft →「联机」→「加入房间」→ 填地址（`IP:端口`）、房间码、昵称、角色卡 → 加入大厅 → 点「准备」。
3. **房主**：自己也选好角色卡点「准备」→「开始游戏」→ 所有人进入同一场团。对局中输入框支持「行动 / 聊天 / 掷骰」切换；**每位玩家走自己的剧情线**（各自场景、线索、检定、选项与幕间，聊天公共可见）；掉线会自动重连并恢复原座位与原剧情线。
4. **中继（跨网络）**：中继服务为**零依赖**（内置 `shared/ws-lite.cjs`，无需 `npm install`）：有公网的机器上 `node server/index.cjs`（或根目录 `docker compose up -d`，默认 8799；公网建议用 Nginx/Caddy 反代为 `wss://`）。`relay-deploy/` 是自包含单目录部署包（`node index.cjs` 即可跑，也可整目录拖到任意 Node PaaS）。房主在设置页或联机页的「中继服务器地址」填 `ws://<主机>:8799` 或 `wss://<域名>`（设置页修改会自动保存，也可直接点「使用内置中继」），测试中继后在创建房间时选「中继服务器」，玩家填同一中继地址 + 房间码即可。**v0.5 起中继需部署新版**（支持定向事件 `to` 与房主心跳恢复）。
5. **公共测试中继（已部署，可直接体验）**：设置页「联机与中继」→ 中继服务器地址填 `wss://cocraft-relay.app.workbuddy.host/?sharecode=CCJW7XQERM` → 保存 → 测试中继；创建房间时选「中继服务器」；玩家「加入房间」的服务器地址填同一串 + 6 位房间码即可（双方都能上外网即可，不限同一 Wi-Fi）。这是随项目部署的测试实例，不承诺长期可用；长期联机建议按下一条自建。
6. **同机多开测试**：`CoCraft.exe --multi --data-dir=<独立数据目录>`（或设置 `COCRAFT_ALLOW_MULTI=1`）可跳过单实例锁；第二个窗口照常用「加入房间」填 `127.0.0.1:7799`。

> 安全说明：房间码 6 位数字，同 IP 每分钟 5 次失败会被限流 30 秒；单条 WS 消息上限 16KB；仅房主运行 AI 与持有 API Key；宾客只能收到投影后的公开状态、看不到未发现线索与剧本真相。房主直连仅适合可信局域网；公网请用中继并加 `wss://`。

## 安装与运行

1. 运行 `release/CoCraft-Setup-0.5.0.exe`（NSIS 安装，可选目录、建快捷方式），或直接双击 `release/CoCraft-0.5.0-portable.exe` 绿色运行。
2. 首次启动写入本地种子：39 部模组元数据 + 39 个简介剧本 + 内置示例《雾屿灯塔》+ 调查员「林默」，共 40 个可玩剧本，离线即可开团。

> 安装包未签名，Windows SmartScreen 可能提示「已保护你的电脑」：点「更多信息 → 仍要运行」。介意的话可用自己的证书重签（`CSC_LINK` / `CSC_KEY_PASSWORD` 后 `npm run dist`）。

### 三分钟上手

- **玩模组简介**：首页「快速开团」→ 剧本下拉选框「模组库 · 简介」→ 选一部 → 调查员选「林默」→「开始单人团」。建议在「设置」配好 LLM，AI 会依据简介即兴铺开；没配 Key 时离线模板守秘也能把序幕与结局走完。
- **要完整模组**：剧本库点开该模组 →「下载完整模组」/「打开原帖」取得作者发布的文件 →「导入正文并编辑」（`.md / .txt / .json`，目前不支持 docx/pdf）→ 在工坊补线索后开团。
- **自己写/生成**：首页输入一句灵感 →「生成」；或进「剧本工坊」新建、扩写、导出。
- **配 AI**：「设置」填接口地址、模型、API Key → 保存 → 测试连接。也可用本地 Ollama（`http://localhost:11434/v1`）/ LM Studio（`http://localhost:1234/v1`）。

![对局界面](smoke/07-play-after-check.png)

---

## 剧本库说明（数据来源与边界）

- 数据来源：克苏鲁公社 `https://www.cthulhuclub.com/coc-modules/`（WordPress REST `wp-json/wp/v2/coc-mod` 列表 + 详情页固定标签/正文区 `et_pb_post_content` + 列表页评分封面卡片）。
- 抓取脚本 `scripts/fetch-seed.cjs` 与应用内抓取同逻辑：约 1.1 秒/请求、三次重试、请求 UA 注明 CoCraft；只截取「模组类别：」标签之前的正文与「下载链接」锚点，不下载附件文件、不绕过网盘。
- 站点公开页面只有模组简介/作者的话/背景；完整模组在作者放的微云分享链接里（36/39 部有）。应用内提供跳转（白名单：cthulhuclub.com、weiyun.com、pan.baidu.com、lanzou*.com、123pan.com），不代下、不内置完整正文。
- 简介与封面版权归原作者所有；抓取入库仅为个人离线游玩便利，请尊重作者的使用约定并支持原版。
- 本软件与 Chaosium 及克苏鲁公社无隶属关系。

---

## 项目结构

```
cocraft/
├─ shared/                      共享核心（protocol.cjs 协议/分线投影、room-hub.cjs 房间/定向事件/宽限、ws-lite.cjs、relay-url.cjs、builtin-relay.cjs；无 electron 依赖）
├─ server/                      可选中继服务器（index.cjs / package.json / Dockerfile）
├─ docker-compose.yml           中继一键部署
├─ electron/                    主进程（打包进 asar；生产依赖 electron-updater + ws）
│  ├─ main.cjs                  窗口、IPC、API Key 加密、冒烟自检、外链白名单、封面 Referer
│  ├─ preload.cjs               contextBridge 白名单通道
│  ├─ store.cjs                 本地 JSON 存储（原子写入；并入 39 个简介剧本）
│  ├─ builtin.cjs               内置示例《雾屿灯塔》与角色「林默」
│  ├─ seed-modules.json         39 部模组元数据（脚本生成）
│  ├─ seed-scenarios.json       39 个模组简介剧本（脚本生成）
│  ├─ engine/                   dice.cjs 骰子 / coc.cjs 规则 / fallback.cjs 离线模板守秘 / growth.cjs 幕间成长
│  ├─ services/                 llm.cjs / gm.cjs（AI 守密人）/ games.cjs / room-game.cjs（多人房间状态机）/ scenario-gen.cjs / modules.cjs / updater.cjs（远程更新）
│  └─ tests/                    68 项 node:test 单测（含 updater 20 项、room 12 项、growth-options 14 项、opencode-session 5 项）
├─ src/                         渲染进程（React 19 + TS + Vite 8）
│  ├─ theme.css                 新主题（暖褐台灯配色）
│  ├─ components/               Icon.tsx / HeroArt.tsx / play/（EntryView、CharacterPanel、ClueBoard、OptionChips、InterludePanel）
│  ├─ pages/                    Home / Library / Workshop / Characters / Multiplayer / RoomPlay / Settings / Play
│  ├─ room-client.ts            联机 WebSocket 客户端（pong 超时检测、抖动退避重连 + lastSeq 去重补发、共享地址规范化）
│  └─ api.ts
├─ scripts/fetch-seed.cjs       抓取 39 部模组元数据 + 正文生成两份种子（约 1 分钟）
├─ scripts/make-icon.cjs        纯 Node 生成 icon.png / icon.ico
├─ scripts/clean-old.cjs        旧版本残留清理（发版端 + updater 缓存/临时目录；可单独运行）
├─ scripts/e2e-relay-reconnect.cjs 真实 Electron + 中继 + 代理强断重连/自动保存 E2E
├─ scripts/serve-updates.cjs    零依赖本地更新源（测试用，127.0.0.1:9000）
├─ scripts/e2e-update.cjs       真实 electron-updater 端到端验证脚本（CDP 驱动）
├─ docs/M2-联机设计.md          联机架构、时序、消息表、投影清单
├─ docs/M3-选项与成长.md        行动选项与幕间成长规则、数据结构、协议/投影、验收
├─ docs/M4-分线与修复.md        v0.5 八项修复根因/改动、分线数据结构、事件投影清单、清理边界与验收
├─ docs/发布与更新.md           更新源目录结构、发布步骤、本地测试源与排查
├─ docs/updates-e2e/            0.3.0→0.3.1 实测截图与结果（可用/校验失败/便携版）
├─ docs/发布与更新.md           更新源目录结构、发布步骤、本地测试源与排查
├─ dev-app-update.yml           开发态 electron-updater 占位配置
├─ smoke/                       冒烟自检截图 + result.json
└─ release/                     安装包 / 便携版（打包产物）
```

**本地数据**：`%APPDATA%/CoCraft/data/cocraft-db.json`（设置、模组元数据、剧本、角色卡、存档）。

---

## 开发

```bash
npm install          # 国内可加 ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm run dev          # Vite(5173) + Electron 窗口
npm test             # 81 项测试（引擎 9 / 流程 7 / AI 守密人 3 / 远程更新 20 / 联机 12 / 选项与成长 13 / OpenCode 5 / v0.5 修复 12）
npm run smoke        # 构建 + Electron 冒烟（16 步：页面/更新面板/开局首条正文/属性/连点单飞/幕间结算后选项/搜索）
COCRAFT_SMOKE_ROOM=1 npm run smoke   # 完整 25 步（额外 9 步联机：建房→加入→准备→开始→分线行动→房主分线幕间/宾客不受影响→离线→重连）
npm run seed         # 重新抓取 39 部模组元数据与简介（约 1 分钟）
npm run dist         # 打包 release/CoCraft-Setup-0.5.0.exe + portable + latest.yml
npm run clean:old    # 仅清理旧版本残留（release/ 旧产物、release-*、updates/）
node scripts/e2e-relay-reconnect.cjs  # 打包版/开发版 Electron + 中继强断重连与设置自动保存 E2E
```

- 终端若带 `ELECTRON_RUN_AS_NODE=1`（部分 IDE 自带终端），启动前 `env -u ELECTRON_RUN_AS_NODE`，否则 Electron 会以纯 Node 运行。
- 冒烟模式使用临时数据/用户目录（`%TEMP%/cocraft-smoke*`），不碰正式数据；`COCRAFT_SMOKE_CRAWL=1 npm run smoke` 会额外真实调用一次「重新爬取全部简介」。
- 打包镜像：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`、`ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/`。

### 测试覆盖（`npm test`，81 项）

- 规则引擎（9）：`4d6k3`/`2d6+2`/`1d6+1d4-1`、`rollD100` 奖励惩罚与 `00+0=100`、大成功/极难/困难/常规/失败/大失败全边界、难度门槛、技能值来源、派生属性、理智检定与大失败、单次损失≥5、默认技能与随机属性范围。
- 流程（7）：离线模板守秘通关《雾屿灯塔》（9 线索、两次入场 SAN、结局、持久化）、线索未齐时被拦下与「坚持离开」、本地模板生成 3 幕剧本并开局检定、Markdown 按幕切分与 JSON 归一化、模组简介正文提取（去标签/切链接）与 39 份种子无残留校验；**新增** 导入前言/简介标题不占第一幕并保留 intro、crawl 仅简介条目标记与开局提示。
- 选项与成长（13）：多格式选项解析/过滤/不足 2 条回退；模板守秘进行中 2–4 条、≤32 字、无未发现线索名/揭示文本且每条可直发；AI 漏选项回退与超量截断；collectTicks 只记成功技能并去重/按 actor 归属；roll/skip 成长与休整上限（HP≤0 阻断、SAN 上限 99−神话、MP 回满、基础技能补入）；单机换幕/终幕幕间门禁→结算→写回角色卡→导出→回溯撤销；**分线** A/B 独立场景/日志/线索/幕间/成长、投影隔离、`done` 快照保留选项、拒绝提示写入本线日志；结局只影响本人线；人类 GM 按目标线操作/回退/公共旁白；Hub 校验转发；旧存档字段与选项兜底。
- OpenCode 网关兼容（5）：`needsOpenCodeSession` 识别；自定义反代 400 MissingSessionID 自动补 `x-opencode-session` 重试成功且后续复用稳定 session；显式/已知网关首次带头；持续 400 时错误压缩为可读文案；Store `llmSessionId` 生成/持久化/旧数据补齐。
- AI 守密人（3）：建议行动解析；本地 mock OpenAI 服务验证 tools 请求、技能检定回填真实引擎结果、reveal_clue 记账、日志顺序与建议解析、token 统计；模型 HTTP 500 自动降级到离线模板守秘。
- 联机（12）：协议/房间码/昵称/宾客投影物理删除秘密；直连创建→加入→准备→开始→**分线**行动事件序列 action→check→gm→clue 与 seq 严格递增、宾客只收自己线事件、非行动者不被扣血、技能/属性仅本人可见；踢人/移交房主/迟到者 ROOM_STARTED；混入秘密的投影断言；BAD_CODE/ROOM_NOT_FOUND/ROOM_FULL/TOO_LARGE/NOT_HOST 与 5 次错码限流；lastSeq 重连只补发缺失事件、缺口过大回全量 state、原身份回座；人类守密人 GM 按线操作全套；多角色引擎与 AI GM 分线单角色闭环（不串线）；中继模式转发等价（含 `to` 定向）、seq 递增、投影与聊天广播。
- v0.5 修复（12）：中继地址规范化/健康检查保留 sharecode；updater 缓存清理（pending/旧包/保留当前/下载中跳过/不碰用户数据）；发版端 release 清理（保留源码/docs/node_modules）；临时目录清理；已结束/空响应/拒绝路径可见反馈并写日志；AI choices 为空重试与工具后空正文补写；Hub 定向事件与 lastSeq 补发隔离；房主离线宽限去抖/旧连接不顶新 agent/只提示一次；LiteWebSocket 心跳与死连接清理；角色摘要本人完整属性/他人仅公开摘要；RoomGame 与单机结算后选项恢复。
- 远程更新（20）：版本比较（数值 semver / 不降级 / v 前缀 / 忽略预发布）、状态机（checking→available→downloading→downloaded 与检查失败/下载中断/校验失败分支）、`autoDownload=false` 与安装门禁（未下载/开发模式拒绝）、静默检查 24 小时节流与忽略版本重新提醒、feed 校验（https 与回环例外）及优先级与持久化、便携版 latest.yml 解析/非 2xx/超时/跨源拒绝；GitHub 仓库链接→releases/latest/download/ 映射与便携版取源、环境变量同样生效。

### 远程更新手工验收清单

1. 发布 `0.3.1` 到本地测试源 `updates/`（`latest.yml` + `CoCraft-Setup-0.3.1.exe` + `.blockmap`），`npx http-server ./updates -p 9000 --cors`；
2. 启动 `0.3.0` → 设置页填 `http://127.0.0.1:9000` → 检查更新 → 发现 `v0.3.1` → 立即下载（进度条前进，期间可正常游玩）→ 重启并安装 → 重启后版本显示 `v0.3.1`；
3. 篡改 `latest.yml` 的 `sha512` 重试：提示「更新包校验未通过，已取消本次更新」，不出现「重启并安装」；
4. 断网时启动静默检查不弹错；有新版时右下角只提示一次，点「稍后」后重启同一版本不再提醒；
5. 便携版只提示新版本并给「打开下载页」，不出现「重启并安装」。详见 `docs/发布与更新.md`。

---

## 已知限制

- 联机分线：每位玩家独立推进自己的剧情线，聊天为公共频道；人类守密人模式的「AI 辅助生成 NPC 台词」未实现；玩家中途加入需等本局结束（断线 30 分钟内可原身份重连）；公网中继需自行部署或使用已更新的内置测试中继。
- 39 部模组入库的是**公开简介/背景**（约 30–520 字/部），不是完整模组；完整剧情需通过原帖/网盘下载后导入（`.md / .txt / .json`，docx/pdf 未支持），或在剧本工坊自行扩写线索。
- 离线模板守秘按「线索 + 技能」推进：只有简介、尚未补充线索的模组简介剧本在离线模式下仅能走完序幕与结局性旁白；配了 AI 守密人才能自由主持。
- 封面图联网从原站加载（带 Referer），离线时退回首字占位图；评分/封面来自列表页公开卡片（19/39 有数据）。
- 未签名安装包会触发 SmartScreen；自动更新只支持 NSIS 安装版，便携版仅提示手动下载；窗口最小 1100×700。
- 幕间成长：联机只更新本局会话角色、不写回玩家本机角色卡；人类守密人模式的行动选项由本地模板按场景/线索生成（无 AI 生成选项）；结算完成后的 `done` 状态用于保留结果弹层并**照常显示选项**，在下一次行动/守密人操作或回退时清除。
- 若使用旧版中继（v0.4 及以前）：它不识别定向事件 `to` 且快照协议不同，v0.5 客户端会拒绝在其上创建房间并提示「中继版本过旧」，请先部署 v0.5 的 `server/` / `relay-deploy/`（内置公共中继也需要重新部署 v0.5 版）。
