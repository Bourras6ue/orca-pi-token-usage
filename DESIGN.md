# Pi Token 用量侧栏设计规范（v0.3）

面向 Orca 右侧栏（目标宽度约 `320px`，兼容 `260px` 窄拖），基于 Orca 原生 `components` 面板（无自定义 CSS、`className`、`style` 或原生 HTML 标签），严格对齐 `src/protocol.ts`（`protocolVersion = 3`）、Orca 宿主组件限制与深浅主题。

本版本相对 v0.2 的核心演进：
1. **彻底移除 SSH 源选择 UI 与全量历史会话下拉框**：基于原生 Orca 配对通道无缝跨机跟随，协议精简为 `piTokens.focus`、`piTokens.report`、`piTokens.requests`、`piTokens.content`；顶部状态栏直接呈现主机身份徽章（`本机` / `远端 · <主机名>`）、工作区名、精确开关与强制刷新按钮。
2. **多会话切换卡升级为双行高区分度布局（`kind === 'multiple'`）**：不再裸露 UUID；每项展示主标题（Orca 聊天标签名（手动优先、自动生成次之）→ Pi 会话名 → 提问摘要 → `Pi · <短 ID>`）、副标题（最后一次用户提问，单轮或相同时隐藏）与元信息行（状态 · 轮数 · 相对活跃时间）。
3. **新增远端工作区不可用状态（`kind === 'remote_unavailable'`）**：立即清空旧数据，按 8 种 `FocusIssueCode` 提供明确的窄栏提示文案、前置条件指引与「重试」操作。
4. **保留 v0.2 已验证的核心结构**：Hero 双粒度总用量主卡、活跃模型总用量汇总（仅缺 `cost` 不隐藏占比）、2×2 四分项语义色矩阵、轮次短预览折叠与单槽位按需展开原文、事件刷新不误收起同快照展开态。

---

## 1. 布局结构与视觉层级

侧栏自上而下分为 6 个固定分区。正常状态下首屏同时呈现：顶部主机与工作区状态栏、Hero 总用量与估算费用、缓存读占比与四分项 2×2 矩阵、活跃模型折叠摘要，以及最新 1–2 轮带短预览的折叠卡片。

| 顺序 | 分区 | 承担问题 | 空间预算 |
| --- | --- | --- | --- |
| 1 | 顶部状态与会话跟随区 | 主机身份徽章（本机 / 远端）、工作区名、精确开关与强制刷新；单会话 1 行主题条，多会话双行切换卡 | 单会话 2 行；多会话 1 行状态栏 + 活跃切换卡 |
| 2 | 告警提示区 | 仅在 `report.partial === true`、刷新失败或快照过期时出现 | 正常态 0px |
| 3 | 主指标卡（Hero） | 展示活跃分支总 Token（简写 + 精确双粒度）、估算费用、缓存读占比与四分项分布 | 首屏核心视觉锚点 |
| 4 | 活跃模型总用量区 | 展示本会话活跃分支用过的模型及消耗分布（按总 Token 降序） | 紧贴 Hero 下方，默认紧凑折叠 |
| 5 | 轮次与原文/请求区 | 最新在前；每轮默认展示问答短预览，按需分别展开「原文内容」或「逐请求明细」 | 主滚动内容区 |
| 6 | 极简注脚 | 说明统计口径（仅统计活跃分支、费用为 Pi 记录估算、仅展示日志已记录内容） | 1–2 行 `xs muted` |

---

## 2. 顶部主机状态栏与工作区四态跟随（原生配对通道）

协议不再暴露 SSH 源列表或全量历史会话选择。前端每次状态同步仅依赖 `piTokens.focus` 返回的 `FocusState`，再携带 `environmentId`（本机为 `null`，远端为配对环境 ID）与 `sessionId` 请求 `piTokens.report` / `requests` / `content`。

### 2.1 顶部固定状态栏（四态统一）

顶部第 1 行在所有 `focus.kind` 下保持固定骨架，切换本机/远端工作区时不跳动：

- **左侧（弹性截断）**：
  - **主机身份徽章**：
    - 本机（`focus.environmentId === null`）：`<Badge tone="neutral">本机</Badge>`
    - 远端（`focus.environmentId !== null`）：`<Badge tone="accent">远端 · {focus.hostName}</Badge>`（如 `远端 · workstation`、`远端 · gpu-server`）
  - **工作区名**：`focus.workspaceName !== null` 时紧跟 `<Text size="xs" weight="medium" truncate>{focus.workspaceName}</Text>`；为 `null` 时省略。
- **右侧（固定不收缩）**：
  - `[精确]` 开关按钮（`<Button size="xs">精确</Button>`，控制全局千分位精确显示；`none` 或 `remote_unavailable` 无数据时可禁用或弱化）。
  - `↻` 刷新图标按钮（`<IconButton icon="refresh" />`）：**点击时必须传入 `{ forceRefresh: true }` 调用 `piTokens.focus`**，清除本地环境列表、工作区归属与远端离线负缓存后再探测，并刷新当前会话报告。
  - 静默刷新进行中（已有旧数据时）在右侧按钮旁显示紧凑 `<Spinner label="刷新中" labelHidden />`。

### 2.2 工作区四态呈现与切换规则（`focus.kind`）

| `focus.kind` | 顶部会话区呈现 | 数据清理与选中规则 |
| --- | --- | --- |
| `'single'` | **无下拉框、无切换卡**。状态栏下方仅 1 行紧凑已跟随主题条：左侧 `<Text size="xs" muted truncate>{agent.title}</Text>`，右侧仅在 `agent.state !== 'done'` 时附状态 `<Badge>` | 自动锁定 `activeSessions[0].sessionId`；若 `(environmentId, sessionId, snapshot)` 与上次一致则保留已展开状态，否则重置 |
| `'multiple'` | 状态栏下方展示诚实提示行：`当前工作区有 {N} 个 Pi 会话（无法感知标签页焦点）`，紧接**双行高区分度活跃会话切换卡**（见 2.3 节） | **不猜测焦点**。若当前已选 `sessionId` 仍在同一 `environmentId` 的 `activeSessions` 中则保持不变；否则默认选中 `activeSessions[0]`。点击任意卡片立即切换 |
| `'none'` | 隐藏 Hero、活跃模型与轮次区；主区展示 `<EmptyState icon="activity">`（区分有工作区无会话 vs 未聚焦工作区） | **立即清空** `report`、模型、轮次、请求与原文缓存，绝不残留上一工作区数字或原文 |
| `'remote_unavailable'` | 隐藏 Hero、活跃模型与轮次区；主区展示对应 `focus.issue.code` 的窄栏提示卡片与「重试」按钮（见 2.4 节） | **立即清空** `report`、模型、轮次、请求与原文缓存，绝不残留上一工作区数字或原文 |

### 2.3 多会话双行高区分度切换卡（`kind === 'multiple'`）

每个活跃会话项（`FocusAgent`）使用 `<List label="活跃 Pi 会话">` 内的 `<ListItem current={isSelected} onPress={() => selectSession(agent.sessionId)}>` 实现整卡可点与原生当前态高亮，彻底消除裸露 UUID：

| 层级 | 来源字段 | 渲染规则与截断约束 |
| --- | --- | --- |
| **主标题**（1 行截断） | `agent.title` | 优先用 Orca 聊天标签名（手动设置的优先，自动生成的次之），其次用 Pi 会话名、首条提问；大日志读不到首问时可用最近提问，最后用 `Pi · <短 ID>`。Orca 的标签名由工作进程按工作区（identity 与 `<projectId>::<path>` 两种写法都参与匹配）和 Pi 会话 ID 从本机 Orca 元数据只读匹配，手动名优先于自动名；不存在或匹配不唯一时回退到 Pi 日志。前端防御性裁剪单行上限 `80` 字符（压缩换行为空格），传给 `ListItem.title` |
| **副标题**（1 行截断，柔和色） | `agent.lastPrompt` | 仅当 `agent.lastPrompt !== null` 且非空时展示，前缀 `最新：`（前端裁剪单行上限 `80` 字符），传给 `ListItem.description`。**单轮会话或 `lastPrompt === null` 时不传 `description`，整行隐藏，绝不重复主标题** |
| **元信息行**（1 行紧凑） | `agent.state`、`agent.turnCount`、`agent.updatedAt` | 作为 `ListItem` 的 `children` 渲染：`<Row gap="xs" align="center" wrap>` 内放状态 `<Badge>` + `<Text size="xs" muted>` 拼接轮数与活跃时间：<br>- `turnCount !== null` 时显示 `{turnCount} 轮`<br>- `updatedAt !== null` 时显示 `<RelativeTime at={agent.updatedAt} muted />`<br>- 两者同时存在时以 `·` 分隔（如 `12 轮 · 2分钟前`） |

`FocusAgent.state` 语义标签映射：

| `state` | 中文标签 | `Badge` `tone` | 显示策略 |
| --- | --- | --- | --- |
| `'working'` | `运行中` | `accent` | 单会话与多会话均显示 |
| `'blocked'` | `待确认` | `danger` | 单会话与多会话均显示 |
| `'waiting'` | `等待` | `warning` | 单会话与多会话均显示 |
| `'done'` | `已完成` | `neutral` | 单会话省略（降噪）；多会话切换卡中显示，便于区分仍在运行与已结束会话 |

**多会话数量有界约束**：
- `activeSessions.length <= 4`：全部直接渲染为双行 `<ListItem>`。
- `activeSessions.length > 4`：默认展示前 4 项（若当前选中项排在第 4 项之后，将其置入第 4 槽位确保可见），下方提供 `<Button size="xs" variant="ghost">展开其余 {rest} 个会话</Button>`；展开上限 20 项，避免过多活跃会话挤占首屏与节点预算。

### 2.4 远端工作区不可用状态（`kind === 'remote_unavailable'`）

当 `focus.kind === 'remote_unavailable'` 时，**立即清空所有旧会话数据**，主区按 `focus.issue?.code` 渲染 `<EmptyState>`，底部统一附 `<Button variant="outline" size="sm" onPress={handleForceRefresh}>重试</Button>`（触发 `piTokens.focus({ forceRefresh: true })`）。

| `FocusIssueCode` | `EmptyState` 图标 | 标题 | 窄栏中文说明文案（320px 适配） | 附加元素 / 操作 |
| --- | --- | --- | --- | --- |
| `remote_plugin_not_dev` | `plug` | `远端插件未以开发模式加载` | `跨机读取目前要求远端主机以 dev 模式加载本插件。请在「{hostName}」本机终端执行：` | `<Code block>orca plugin dev load &lt;插件目录&gt;</Code>` + `重试` 按钮 |
| `remote_plugin_missing` | `plug` | `远端未加载本插件` | `「{hostName}」尚未以开发模式加载 local.pi-token-usage。请在远端本机执行：` | `<Code block>orca plugin dev load &lt;插件目录&gt;</Code>` + `重试` 按钮 |
| `remote_offline` | `cloud` | `远端主机离线` | `无法连接到已配对主机「{hostName}」。请确认远端 Orca 正在运行且配对连接正常。` | `重试` 按钮（清除离线负缓存） |
| `remote_timeout` | `warning` | `远端响应超时` | `等待「{hostName}」返回会话状态超时，可能网络较慢或远端正在扫描日志。` | `重试` 按钮 |
| `remote_unresolved` | `warning` | `未找到工作区归属主机` | `当前工作区不在本机，也未在已配对在线主机中找到对应工作区。请确认远端在线后重试。` | `重试` 按钮（清除环境与归属缓存） |
| `remote_plugin_outdated` | `warning` | `远端插件版本过旧` | `「{hostName}」上的本插件版本低于 v0.3，缺少跨机接口。请更新远端插件后重新 dev load。` | `重试` 按钮 |
| `cli_unavailable` | `terminal` | `本机 Orca CLI 不可用` | `无法在本机找到可执行的 orca CLI，暂时不能通过配对通道访问远端工作区。请在插件设置中检查 orcaCliPath。` | `重试` 按钮 |
| `remote_error` | `error` | `远端读取失败` | 优先展示裁剪后的 `issue.message`（兜底：`无法从「{hostName}」获取 Pi 会话状态。`） | 若 `issue.detail` 非空，下方附 1 行 `<Text size="xs" muted>{clip(detail, 160)}</Text>` + `重试` 按钮 |

> 兜底规则：若 `focus.kind === 'remote_unavailable'` 但 `focus.issue === null` 或收到未识别错误码，按 `remote_error` 兜底展示并保留「重试」按钮。Windows 远端首次 `dev load` 必须在远端本机执行（macOS 本地 CLI 不接受 Windows 盘符路径），文案中均明确写“请在远端本机执行”。

---

## 3. 数值粒度、模型统计与语义色规范

### 3.1 双粒度与格式化规则（严格区分 `null` 与 `0`）

保留 v0.2 已验证的双层常驻 + 一键精确模式（`atom('exactNumbers', false, { persist: 'plugin' })`）：
1. **Hero 主指标常驻双粒度**：左侧 `Heading level={1}` 显示简写总量（如 `1.42M`），右侧 `Text size="xs" muted` 常驻精确千分位整数（如 `1,423,890 tok`）。
2. **顶部一键「精确」开关**：开启后，四分项矩阵、活跃模型总用量行、轮次标题均切换为千分位精确整数。
3. **逐请求明细直显精确数**：单次请求 Token 直接展示千分位精确整数，便于排查单次异常。

| 数据类型 | 简写模式 | 精确模式 | `0` | `null` |
| --- | --- | --- | --- | --- |
| Token（`< 1,000`） | `842` | `842` | `0`（`muted`） | `—`（`muted`） |
| Token（`1,000 – 999,999`） | `184.2K`（1 位小数，`.0` 省略） | `184,210` | `0` | `—` |
| Token（`≥ 1,000,000`） | `1.42M`（2 位小数，尾零省略） | `1,423,890` | `0` | `—` |
| 费用（USD） | `> 0` 且 `< $0.01` 显示 `≈ <$0.01`；常规 `≈ $1.84`；`≥ $100` 显示 `≈ $128.4` | `> 0` 且 `< $0.01` 显示 `≈ $0.0042`；常规 `≈ $1.84` | `≈ $0.00` | Hero/行内省略费用标签；详情表显示 `—` |
| 耗时（`durationMs`） | `< 1000ms` 显示 `480ms`；`< 60s` 显示 `3.2s`；`≥ 60s` 显示 `1m 14s` | 同左 | `0ms` | 省略不显示 |
| 缓存读占比 | `cacheRead / (input + cacheRead)` 1 位小数（如 `68.4%`） | 同左 | 分母为 0 或 `cacheRead <= 0` 时隐藏进度条 | 隐藏进度条 |

> 硬约束：绝不将 `null` 格式化为 `0` 或 `$0.00`。值为 `0` 时保留数字 `0` 并加 `muted` 降噪；值为 `null` 时显示 `—`（`muted`）。

### 3.2 四分项语义色与 2×2 固定槽位

仅使用 Orca 原生 `Tone`，深浅主题自动适配，Hero 矩阵、活跃模型展开明细与轮次摘要保持完全一致：

| 槽位（2×2） | 协议字段 | 中文标签 / 紧凑缩写 | Orca `Tone` | 语义 |
| --- | --- | --- | --- | --- |
| 左上 | `usage.input` | `输入` / `入` | `neutral` | 常规基准消耗 |
| 右上 | `usage.output` | `输出` / `出` | `accent` | 单价最高、最敏感的生成消耗 |
| 左下 | `usage.cacheRead` | `缓存读` / `读` | `success` | 命中缓存、节省成本的正向信号 |
| 右下 | `usage.cacheWrite` | `缓存写` / `写` | `warning` | 写入预热开销 |
| （保留） | 错误 / 异常停止 / 待确认 | — | `danger` | 专用于异常、错误与待确认阻塞，不污染正常指标 |

### 3.3 活跃模型总用量规则（`report.models`）

- **位置与排序**：紧贴 Hero 卡片下方；直接按后端返回的 `report.models` 顺序（总 Token 降序）展示；`report.models.length === 0` 时隐藏整块区域。
- **标题栏**：`活跃模型`（左，`xs muted`）+ `<N> 个模型`（右，`xs muted`）。
- **未知模型**：`model === null` 或 `key === 'unknown'` 时显示 `未知模型`（`muted`）。
- **窄栏长模型名处理**：
  - 折叠行优先展示 `model` 短名（如 `gpt-6.2-sol`、`gemini-4-hydrogen-tiered`）并启用截断，确保右侧总 Token 不被挤出。
  - 若同一会话中存在同名 `model` 对应不同 `provider` 的冲突，折叠行自动回退显示 `provider/model`。
  - 展开该模型后，首行完整展示 `provider / model`（允许换行，不截断）。
- **占比与缺测诚实规则（仅缺 `cost` 不隐藏占比）**：
  - 当且仅当 `report.usage.total != null && report.usage.total > 0 && item.usage.total != null && report.measuredRequests === report.requestCount && item.measuredRequests === item.requestCount` 时，在副行显示模型 Token 占比（如 `83.0%`；`< 0.1%` 且 `> 0` 显示 `<0.1%`）。
  - **仅缺 `usage.cost`（`cost === null`）时绝不隐藏模型占比或四分项占比**，只省略对应费用标签（详情表显示 `—`）。
  - 若 `item.usage.total === null` 或存在未测请求（`measuredRequests < requestCount`），不编造占比，改为在副行显示已测比例（如 `10/12 次已测`）与真实总量（缺失则为 `—`）。
- **默认折叠与展开**：
  - 每个模型默认以紧凑 `Collapsible` 展示 1 行标题（`<短模型名> · <total>`）+ 1 行副信息（`<占比或已测比> · <requestCount> 次请求 [· ≈ $1.52]`）。
  - 点击展开后显示：完整 `provider / model`、请求统计（`已测/总计`）、四分项 2×2（沿用语义色与 `0`/`—` 规范）、估算费用（`null` 显示 `—`）。
  - 若活跃分支使用超过 5 个模型，默认展示前 5 个 +「展开其余 N 个模型」按钮。

---

## 4. 文字线框图（320px 实物比例）

### 4.1 单会话自动跟随（本机 / 远端统一结构）

```text
场景 A：本机单会话（environmentId === null, kind === 'single'）
┌──────────────────────────────────────────┐  ≈ 320px
│ [本机] orca-pi-token-usage      [精确] ↻ │  <- 顶部固定状态栏：Badge(neutral) + workspaceName + 控制
│ 重构原生配对通道与双行标题        [运行中]│  <- 紧凑主题条：agent.title(truncate) + 非 done 状态 Badge
│                                          │
│ ┌──────────────────────────────────────┐ │  <- Hero 卡 (Box padding=sm radius=md card border)
│ │ 活跃分支总用量               [≈ $1.84]│ │  <- Row between: xs muted + Badge(accent)
│ │ 1.42M                   1,423,890 tok│ │  <- Heading(1) + Text xs muted（双粒度常驻）
│ │ 14 轮 · 38 次请求                      │ │
│ │ ──────────────────────────────────── │ │  <- Separator
│ │ 缓存读占比                       68.4%│ │  <- 仅 cacheRead > 0 时渲染
│ │ [█████████████████████░░░░░░░░░░░░░] │ │  <- Progress (labelHidden)
│ │ ┌────────────────┐ ┌────────────────┐│ │  <- Grid columns=2 gap=xs
│ │ │ 输入       29% │ │ 输出        4% ││ │  <- Box padding=xs radius=sm muted
│ │ │ 412.5K         │ │ 56.8K  (accent)││ │
│ │ └────────────────┘ └────────────────┘│ │
│ │ ┌────────────────┐ ┌────────────────┐│ │
│ │ │ 缓存读     63% │ │ 缓存写      4% ││ │
│ │ │ 896.2K(success)│ │ 58.3K (warning)││ │
│ │ └────────────────┘ └────────────────┘│ │
│ └──────────────────────────────────────┘ │
│                                          │
│ 活跃模型                           2 个模型│  <- Row between xs muted (report.models)
│ ▸ gemini-4-hydrogen-tiered · 1.18M       │  <- Collapsible title (短名截断 + total)
│   83.0% · 28 次请求 · ≈ $1.48            │  <- Collapsible description（仅缺 cost 仍显示 83.0%）
│ ▸ gpt-6.2-sol · 241.5K                   │
│   17.0% · 10 次请求 · ≈ $0.36            │
│                                          │
│ 按轮次（最新在前）            显示 10/14 轮│  <- Row between xs muted
│ ┌──────────────────────────────────────┐ │  <- Turn 卡片 (Box padding=xs radius=sm card border)
│ │ 第 14 轮                       184.2K│ │  <- Row between: semibold + total
│ │ 3 次请求 · ≈ $0.24 · 2分钟前           │ │  <- Text xs muted
│ │ 问  把 v0.3 的双行标题与跨机方案写入… │ │  <- promptPreview (1 行截断)
│ │ 答  已完成 DESIGN.md 更新，移除 SSH…  │ │  <- answerPreview (1 行截断)
│ │ [ 展开原文 ]          [ 展开请求 (3) ▾ ]│ │  <- Row between: 按需独立触发
│ └──────────────────────────────────────┘ │
│ [            加载更早轮次            ]   │  <- hasOlder === true (Button outline sm)
│                                          │
│ 仅统计活跃分支 · 费用为估算 · 原文仅含日志记录│  <- 极简注脚 (xs muted)
└──────────────────────────────────────────┘

场景 B：远端单会话（environmentId !== null, hostName === 'workstation', kind === 'single'）
┌──────────────────────────────────────────┐
│ [远端 · workstation] demo-repo     [精确] ↻ │  <- Badge(accent) 清晰标识远端主机 + 远端工作区名
│ 排查训练脚本显存溢出问题          [等待] │  <- 主题标题 + 状态 Badge（done 时省略）
│ ... 下接 Hero 卡 / 活跃模型 / 轮次列表 ... │
└──────────────────────────────────────────┘
```

### 4.2 多会话双行高区分度切换卡（`kind === 'multiple'`，本机或远端通用）

```text
┌──────────────────────────────────────────┐  ≈ 320px
│ [远端 · workstation] demo-repo     [精确] ↻ │  <- 顶部固定状态栏
│ 当前工作区有 3 个 Pi 会话（无法感知标签页焦点）│  <- Text xs muted
│ ┌──────────────────────────────────────┐ │  <- List label="活跃 Pi 会话"
│ │ ▎把特征提取脚本改成多卡 DataParallel  │ │  <- ListItem (current=true): 主标题(首次提问, 1行截断)
│ │ ▎最新：再把 batch size 调成 64 跑一轮 │ │  <- description: 副标题(lastPrompt, 柔和色, 1行截断)
│ │ ▎[运行中] 12 轮 · 刚刚                │ │  <- children: Badge(accent) + 轮数 + RelativeTime
│ │ ──────────────────────────────────── │ │
│ │  排查 CUDA OOM 与梯度累积步数         │ │  <- ListItem: 单轮会话(lastPrompt === null)
│ │  [待确认] 1 轮 · 4分钟前              │ │  <- 隐藏副标题行，不重复显示主标题
│ │ ──────────────────────────────────── │ │
│ │  Pi · 8f3a1c2b                       │ │  <- ListItem: 无消息空会话才兜底短 ID
│ │  [已完成] 18分钟前                    │ │  <- turnCount === null 时省略轮数
│ └──────────────────────────────────────┘ │
│ ... 下接当前选中会话的 Hero / 模型 / 轮次 ...│
└──────────────────────────────────────────┘
```

### 4.3 远端工作区不可用状态（`kind === 'remote_unavailable'`）与无会话空态（`kind === 'none'`）

```text
场景 A：远端未以 dev 模式加载（code === 'remote_plugin_not_dev' / 'remote_plugin_missing'）
┌──────────────────────────────────────────┐  ≈ 320px
│ [远端 · workstation] demo-repo          ↻  │  <- 已立即清空旧会话数据；无数据时可隐藏/禁用[精确]
│                                          │
│                  (🔌)                    │  <- EmptyState icon="plug"
│         远端插件未以开发模式加载          │
│  跨机读取目前要求远端主机以 dev 模式加载  │
│  本插件。请在「workstation」本机终端执行：      │
│  ┌────────────────────────────────────┐  │  <- Code block
│  │ orca plugin dev load <插件目录>    │  │
│  └────────────────────────────────────┘  │
│               [  重试  ]                 │  <- Button outline sm (forceRefresh: true)
└──────────────────────────────────────────┘

场景 B：远端主机离线（code === 'remote_offline'）
┌──────────────────────────────────────────┐
│ [远端 · gpu-server] train-v3               ↻  │
│                                          │
│                  (☁)                     │  <- EmptyState icon="cloud"
│              远端主机离线                │
│  无法连接到已配对主机「gpu-server」。请确认远端 │
│  Orca 正在运行且配对连接正常。            │
│               [  重试  ]                 │
└──────────────────────────────────────────┘

场景 C：无活跃 Pi 会话（kind === 'none'，本机或远端均可出现）
┌──────────────────────────────────────────┐
│ [本机] docs-site                     ↻  │  <- 已立即清空旧会话数据
│                                          │
│                  (◉)                     │  <- EmptyState icon="activity"
│          当前工作区无活跃 Pi 会话          │
│   工作区「docs-site」暂无运行中的 Pi 会话。│
│   切换回含 Pi 的工作区后将自动跟随。       │
└──────────────────────────────────────────┘
```

### 4.4 活跃模型展开态、轮次原文展开态与逐请求明细（保留 v0.2 验证结构）

```text
┌──────────────────────────────────────────┐
│ ▾ gemini-4-hydrogen-tiered · 1.18M       │  <- 活跃模型展开态
│   83.0% · 28 次请求 · ≈ $1.48            │
│   ┌────────────────────────────────────┐ │  <- Box padding=xs radius=sm muted
│   │ 模型  antigravity/gemini-4-        │ │  <- 完整 provider/model，允许换行
│   │       hydrogen-tiered              │ │
│   │ 请求  28 / 28 次已测 · 估算 ≈ $1.48 │ │
│   │ ┌──────────────┐ ┌──────────────┐  │ │  <- 2×2 四分项，严守 0(muted) vs —(null)
│   │ │ 输入   342.1K│ │ 输出    48.2K│  │ │
│   │ └──────────────┘ └──────────────┘  │ │
│   │ ┌──────────────┐ ┌──────────────┐  │ │
│   │ │ 缓存读 744.0K│ │ 缓存写  48.1K│  │ │
│   │ └──────────────┘ └──────────────┘  │ │
│   └────────────────────────────────────┘ │
│                                          │
│ ┌──────────────────────────────────────┐ │  <- 轮次「原文内容」展开态（全局单槽位互斥）
│ │ 第 14 轮                       184.2K│ │
│ │ 3 次请求 · ≈ $0.24 · 2分钟前           │ │
│ │ [ 收起原文 ]          [ 展开请求 (3) ▾ ]│ │
│ │ ┌──────────────────────────────────┐ │ │  <- Box muted border maxHeight=md scroll=y
│ │ │ [用户]                           │ │ │  <- Badge neutral + Text xs
│ │ │ 把 v0.3 的双行标题与跨机方案写入…  │ │ │
│ │ │ ──────────────────────────────── │ │ │
│ │ │ [思考]                           │ │ │  <- Badge neutral + Text xs muted
│ │ │ 先核对 protocol.ts 中的 v3 字段…  │ │ │
│ │ │ ──────────────────────────────── │ │ │
│ │ │ [调用 · read]                    │ │ │  <- Badge warning + CodeView wrap maxHeight=sm
│ │ │ {"path": "src/protocol.ts"}      │ │ │
│ │ │ ──────────────────────────────── │ │ │
│ │ │ [结果 · read]                    │ │ │  <- Badge success + CodeView wrap maxHeight=sm
│ │ │ export const protocolVersion = 3 │ │ │
│ │ │ （此块内容已截断）                 │ │ │  <- block.truncated === true (Text xs warning)
│ │ │ ──────────────────────────────── │ │ │
│ │ │ [助手]                           │ │ │  <- Badge accent + Text xs
│ │ │ 已完成 v0.3 设计规范更新……        │ │ │
│ │ │ ──────────────────────────────── │ │ │
│ │ │ ⚠ 已达展示上限，部分记录未完整加载  │ │ │  <- response.truncated === true
│ │ │ 仅展示日志实际记录内容，不重建系统提示│ │ │  <- 固定口径说明 (xs muted)
│ │ └──────────────────────────────────┘ │ │
│ └──────────────────────────────────────┘ │
│                                          │
│ ┌──────────────────────────────────────┐ │  <- 轮次「逐请求明细」展开态（最多同时 2 轮）
│ │ 第 13 轮                        96.4K│ │
│ │ 2 次请求 · ≈ $0.11 · 9分钟前           │ │
│ │ [ 展开原文 ]          [ 收起请求 (2) ▴ ]│ │
│ │ ──────────────────────────────────── │ │
│ │ 入 28.4K · 出 3.1K · 读 61.2K · 写 3.7K│ │
│ │ ┌──────────────────────────────────┐ │ │  <- 请求 #1（时间正序，Box muted）
│ │ │ gemini-4-hydrogen-tiered   52,180│ │ │  <- model(truncate) + 精确 total
│ │ │ 入 14,200 · 出 1,480 · 读 36,500 │ │ │  <- 仅渲染 >0 分项
│ │ │ 2.4s · ≈ $0.06                   │ │ │  <- 异常 stopReason 时附 Badge
│ │ │ [read] [grep]                    │ │ │  <- toolCalls (Badge neutral，最多 4 个 + +N)
│ │ │ 先核对协议版本与远端错误码定义…   │ │ │  <- outputPreview (1 行 xs muted truncate)
│ │ │ [ 展开原文 ]                     │ │ │  <- hasContent=true，与轮次原文共享单槽位
│ │ └──────────────────────────────────┘ │ │
│ │ [           加载更多请求           ] │ │  <- requestPage.hasMore === true
│ └──────────────────────────────────────┘ │
└──────────────────────────────────────────┘
```

---

## 5. Orca 原生组件落地映射

所有组件名、属性名、图标名与子节点类型均核对自 `orca-plugin-authoring` `references/components.md`：

| 视觉元素 | Orca 组件与关键 Props | 实现要点与限制核对 |
| --- | --- | --- |
| 根容器 | `<Stack gap="sm">` | 紧凑纵向流 |
| 顶部固定状态栏 | `<Row justify="between" align="center" gap="xs">`<br>- 左 `<Box grow shrink>` 内放 `<Row gap="xs" align="center">` + 主机 `<Badge tone={isRemote ? 'accent' : 'neutral'}>{isRemote ? '远端 · ' + hostName : '本机'}</Badge>` + 可选 `<Text size="xs" weight="medium" truncate>{workspaceName}</Text>`<br>- 右 `<Row gap="xs" align="center">` 放精确 `<Button size="xs">` + 刷新 `<IconButton icon="refresh" size="xs" variant="ghost" />` + 刷新中 `<Spinner labelHidden />` | `Badge` 与 `Button` 子节点均为纯文本；刷新按钮触发 `piTokens.focus({ forceRefresh: true })` |
| 单会话紧凑主题条（`single`） | `<Row justify="between" align="center" gap="xs">`<br>- 左 `<Box grow shrink><Text size="xs" muted truncate>{agent.title}</Text></Box>`<br>- 右（仅 `agent.state !== 'done'`）：`<Badge tone={stateTone}>{stateLabel}</Badge>` | **不渲染 `<Select>`**；总计 1 行高度 |
| 多会话双行切换卡（`multiple`） | `<Stack gap="xs">` 内放提示 `<Text size="xs" muted>当前工作区有 {n} 个 Pi 会话（无法感知标签页焦点）</Text>` + `<List label="活跃 Pi 会话">`；每项 `<ListItem title={clip(agent.title, 80)} description={agent.lastPrompt ? '最新：' + clip(agent.lastPrompt, 80) : undefined} current={isSelected} onPress={() => select(agent.sessionId)}>`，其 `children` 为 `<Row gap="xs" align="center" wrap>` 内放状态 `<Badge>` + `<Text size="xs" muted>`（含 `{turnCount} 轮` 与 `<RelativeTime at={updatedAt} muted />`） | `List` 子节点仅允许 `ListItem`；`Text` 合法子节点含 `RelativeTime`；`lastPrompt === null` 时不传 `description` 自动隐藏副标题行；超过 4 项时折叠余项并用 `<Button size="xs" variant="ghost">` 展开 |
| 无会话空态（`none`） | `<EmptyState icon="activity" title="当前工作区无活跃 Pi 会话" description={...} />` | 无工作区时标题用 `未聚焦工作区` |
| 远端不可用卡片（`remote_unavailable`） | `<EmptyState icon={issueIcon} title={issueTitle} description={issueDesc}>` 内放可选 `<Code block>orca plugin dev load &lt;插件目录&gt;</Code>`（仅 `remote_plugin_not_dev` / `remote_plugin_missing`）、可选 `<Text size="xs" muted>`（`remote_error` 的 `detail`）与 `<Button variant="outline" size="sm" onPress={forceRefresh}>重试</Button>` | `EmptyState` 支持任意 `children`；所有 `IconName`（`plug`、`cloud`、`warning`、`terminal`、`error`）均在合法列表内 |
| 告警 / `partial` / 快照过期 | `<Callout tone="warning" icon="warning" title="数据不完整">` 内放 `<Text size="xs">` | 放在 Hero 紧上方 |
| Hero 主卡 | `<Box padding="sm" radius="md" background="card" border>` 内嵌 `<Stack gap="xs">` | 保留简写 `Heading(1)` + 精确 `Text xs muted`、单条缓存读 `Progress`、`<Grid columns={2} gap="xs">` 四分项 |
| 活跃模型列表 | 每项 `<Collapsible title={...} description={...} open={isOpen} onChange={...}>`，展开内容 `<Box padding="xs" radius="sm" background="muted">` 内嵌完整 `provider / model`、请求统计、`<Grid columns={2} gap="xs">` 四分项与估算费用 | `Collapsible` 的 `title` / `description` 均为纯 `string`（≤ 1 KiB）；超过 5 个模型默认折叠余项 |
| 轮次卡片（折叠态） | `<Box padding="xs" radius="sm" background="card" border>` 内嵌 `<Stack gap="xs">`：轮次头 `<Row justify="between">` + 副行 `<Text size="xs" muted>` + 问答短预览行 + 底部操作行 `<Row justify="between">` 放「展开原文」与「展开请求 (N)」按钮 | `hasContent === false` 时隐藏「展开原文」按钮 |
| 逐请求明细卡片 | `<Box padding="xs" radius="sm" background="muted">` 内嵌 `<Stack gap="xs">`：模型名（`truncate`）+ 精确总计、四分项摘要（仅 `> 0`）+ 耗时 + 费用 + 异常 `stopReason` `<Badge>`、工具标签 `<Row gap="xs" wrap>`（最多 4 个 `<Badge tone="neutral">` + `+N`）、`outputPreview`、`hasContent` 时「展开原文」按钮 | 不使用 `Table`；同时最多展开 2 个轮次的请求明细 |
| 原文内容容器（`ContentBlock[]`） | `<Box padding="xs" radius="sm" background="muted" border maxHeight="md" scroll="y">` 内嵌 `<Stack gap="xs">`，块间 `<Separator />`：<br>- `user`：`<Badge tone="neutral">用户</Badge>` + `<Text size="xs">`<br>- `assistant`：`<Badge tone="accent">助手</Badge>` + `<Text size="xs">`<br>- `thinking`：`<Badge tone="neutral">思考</Badge>` + `<Text size="xs" muted>`<br>- `tool_call`：`<Badge tone="warning">调用 · {label}</Badge>` + `<CodeView code={text} wrap maxHeight="sm" />`<br>- `tool_result`：`<Badge tone="success">结果 · {label}</Badge>` + `<CodeView code={text} wrap maxHeight="sm" />` | **不使用 `Markdown`**，避免展开不可控节点；全局同时仅展开 1 处原文 |

---

## 6. 交互状态与稀有状态完整矩阵

### 6.1 核心交互与异步状态

| 状态 | 触发条件 | 界面呈现与状态清理行为 |
| --- | --- | --- |
| 初始加载 | 首次调用 `piTokens.focus` 与 `piTokens.report` | 控制区禁用 + Hero 位置 `<Skeleton shape="block" lines={3} label="加载用量" />` + 模型/轮次区 `<Skeleton shape="text" lines={4} />` |
| 事件驱动 / 手动刷新（**同快照保活**） | 收到 `workspace.changed` / `agent.status.changed` 或点击 `↻`（`forceRefresh: true`）后，返回的 `(environmentId, sessionId, snapshot)` 与当前完全一致 | **不收起、不清空**当前已展开的模型详情、已展开轮次请求明细、已翻页轮次与已展开原文内容；顶部仅在请求期间显示紧凑 `<Spinner labelHidden />` |
| 切换会话 / 切换工作区 / 快照变化 | `environmentId` 或 `sessionId` 变化，或同一会话返回了新的 `report.snapshot` | **立即清空**已展开原文、已展开请求明细与旧分页缓存；递增请求序号丢弃过期响应，防止慢远端响应覆盖快本机响应 |
| 无活跃会话（`focus.kind === 'none'`） | 切到无 Pi 工作区或当前无聚焦工作区 | **立即清空** `report`、模型、轮次、请求与原文所有状态，展示 `<EmptyState icon="activity">` |
| 远端不可用（`focus.kind === 'remote_unavailable'`） | 聚焦到远端工作区但通道/插件异常 | **立即清空** `report`、模型、轮次、请求与原文所有状态，按 `focus.issue.code` 展示对应提示卡片与「重试」按钮（见 2.4 节） |
| 空会话（0 请求） | `report.requestCount === 0` | Hero 显示 `0`（精确 `0 tok`），隐藏活跃模型区，轮次区展示 `<EmptyState icon="activity" title="暂无模型请求" description="该会话尚未记录到模型调用。" />` |
| 首次加载失败 | 无旧数据时 `piTokens.focus` 或 `piTokens.report` 抛错 | `<EmptyState icon="error" title="无法读取用量" description={可读错误摘要}>` + `<Button variant="outline" size="sm" onPress={forceRefresh}>重试</Button>` |
| 刷新失败（有旧数据） | 同一 `(environmentId, sessionId)` 已有报告时刷新失败 | 顶部渲染 `<Callout tone="danger" icon="error" title="刷新失败">` + 行内重试按钮，下方保留上一次成功数据（仅在同工作区同会话时保留；若工作区已切走则清零） |
| 展开原文加载中 / 失败 | 点击「展开原文」调用 `piTokens.content` | 加载中显示紧凑 `<Spinner labelHidden />` + `加载已记录内容…`；失败在对应槽位内渲染 `<Callout tone="danger">` + `重试` 按钮，不影响其余数据 |
| 快照失效（`snapshot` 过期） | `requests` / `content` / 翻页携带旧 `snapshot` 被后端拒绝 | 顶部提示「会话日志已更新，请刷新」，清空失效的明细/原文展开态并提供一键刷新按钮 |
| 轮次 / 请求分页 | `report.hasOlder` / `requestPage.hasMore` | 分别在轮次列表底部（`Button outline sm`「加载更早轮次」）与单轮请求底部（`Button ghost xs`「加载更多请求」）携带同一 `environmentId`、`offset`、`snapshot` 追加合并（按 `id` 去重） |

### 6.2 稀有与边界数据处理

| 边界条件 | 协议字段 | 视觉与文案处理 |
| --- | --- | --- |
| 活跃分支不完整 | `report.partial === true` | 顶部 `<Callout tone="warning" icon="warning" title="数据不完整">`，说明“部分日志跳过或活跃分支未完整组装” |
| 存在未统计请求 | `measuredRequests < requestCount` | Hero 副行加 `<Badge tone="warning">含 {diff} 次未计入</Badge>`；模型副行显示 `{measured}/{total} 次已测` 且**不编造占比**；轮次副行显示 `{requestCount} 次请求({diff}未计)` |
| 仅缺费用（Token 完整） | `usage.cost === null` 且 `measuredRequests === requestCount` | **正常显示模型占比与四分项占比**；Hero 与模型/轮次副行省略费用标签，模型展开详情显示 `—`，绝不显示 `$0.00` |
| 未知模型 | `model === null` / `key === 'unknown'` | 活跃模型与逐请求卡片均显示 `未知模型`（`muted`） |
| 首条用户消息前请求 | `turn.number === 0` | 轮次标题显示 `首条消息前`，省略 `问` 预览行 |
| 单轮或空会话（多会话卡） | `agent.lastPrompt === null` / `agent.turnCount === null` | `lastPrompt === null` 时隐藏副标题行（不重复主标题）；`turnCount === null` 时元信息行省略轮数；`updatedAt === null` 时省略相对时间 |
| 无可展开原文 | `turn.hasContent === false` / `req.hasContent === false` | 隐藏对应「展开原文」按钮 |
| 原文块为空 / 被截断 | `blocks.length === 0` / `truncated === true` | 空块显示 `日志中未记录可展示的文本内容。`；单块截断尾注 `（此块内容已截断）`（`warning`）；整体截断底注 `已达展示上限，部分记录未完整加载`（`warning`） |
| 异常停止原因 | `stopReason` 非空且非 `stop` / `end_turn` / `tool_use` / `tool_calls` | `length` / `max_tokens` → `warning`（`长度截断`）；`error` / `aborted` / `cancelled` → `danger`（`请求异常` / `已中止`）；其余非空值 → `neutral` 短标签；常规结束不显示 Badge |

---

## 7. 深浅主题、窄屏退让（260–320px）与 5000 节点预算规则

### 7.1 深浅主题适配
- **零硬编码色值**：所有表面层次严格采用 Orca 语义令牌三层阶梯：面板底面 → Hero 与轮次卡 `background="card" border` → 四分项、模型详情、逐请求卡与原文框 `background="muted"`。深浅主题自动保持边界清晰。
- **语义色克制**：主机徽章仅用 `neutral`（本机）与 `accent`（远端），四分项与状态徽章沿用原生 `Tone`，不铺满大面积高饱和底色。

### 7.2 窄屏截断与退让规则（260px – 320px）
1. **顶部状态栏防挤压**：主机 `<Badge>` 与右侧 `[精确]` + `↻` 保持不收缩，中间 `workspaceName` 放在 `<Box grow shrink>` 内 `truncate`；单会话主题条 `agent.title` 同理 `truncate`，保障状态徽章完整可见。
2. **多会话双行文本裁剪**：`agent.title` 与 `agent.lastPrompt` 均压缩连续换行为空格并裁剪至 ≤ 80 字符，配合单行截断，防止单张切换卡撑高首屏。
3. **长模型名双态可读**：折叠行优先展示 `model` 短名并 `truncate`，右侧 Token 总计不收缩；展开态首行完整换行展示 `provider / model`。
4. **预览文本限长**：`promptPreview`、`answerPreview`、`outputPreview` 在前端裁剪至 ≤ 90 字符并单行截断。
5. **四分项 2×2 不退化为 1 列**：精确模式下若数值 ≥ 7 位数（如 `1,423,890`），隐藏该格右上角占比百分比，保证数字单行完整展示。
6. **工具标签上限裁剪**：单次请求的 `toolCalls` 最多直显前 4 个标签，超出合并为 `+{rest}`；逐请求四分项只渲染 `> 0` 的分项。

### 7.3 5000 节点、16 KiB 单文本与 1 MiB 跨机响应预算

Orca 宿主渲染硬上限：**5000 节点、深度 64、512 KiB 面板数据、单条文本 16 KiB、单条 label 1 KiB**；跨机 `orca plugin dev request` 单次响应硬上限 **1 MiB（`1,048,576` bytes）**。

| 区域 | 预估节点数 | 有界约束策略 |
| --- | --- | --- |
| 顶部状态栏 + 多会话切换卡（4 项）+ Hero + 活跃模型（5 个折叠） | ~140–190 | 多会话超过 4 项默认折叠；模型超过 5 个默认折叠 |
| 轮次折叠列表（每轮 ~16 节点） | 10 轮 ≈ 160；30 轮 ≈ 480 | 分页按需追加（`hasOlder`） |
| 逐请求明细（每请求 ~14 节点） | 1 轮 10 请求 ≈ 140 | **同时最多展开 2 个轮次的请求明细**；展开第 3 轮时自动收起最早一轮 |
| 原文内容区（每 `ContentBlock` ~7 节点） | 单次展开（20 块）≈ 150 | **全局单槽位互斥展开**：同时只允许展开 **1 处原文**（轮次原文或单请求原文）；点开新原文时自动收起上一处 |
| **峰值总计** | **≤ 980 节点** | 远低于 5000 节点上限，树深度恒定 ≤ 14（远低于 64） |

附加硬防御：
- **单文本 16 KiB 保护**：前端在把 `ContentBlock.text` 传给 `<Text>` 或 `<CodeView>` 前做防御性字符裁剪（上限 `12,000` 字符，低于 16 KiB UTF-8 上限），触发裁剪时自动在块尾显示 `（此块内容已截断）`。
- **1 MiB 跨机响应保护**：`piTokens.content`、`piTokens.requests` 与 `piTokens.report` 的单次返回体由 worker 端严格截断在 1 MiB 以内，避免触发远端 RPC `too_large` 错误。
- **禁用 `Markdown` 渲染原始日志**：原文内容统一使用 `<Text>` 与 `<CodeView>`，保证节点数可预测。
