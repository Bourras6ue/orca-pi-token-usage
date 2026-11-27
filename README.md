# Pi Token 用量 · Orca 右侧栏插件

**中文** · **[English](./README.en.md)**

在 [Orca](https://github.com/stablyai/orca) 右侧栏中直接查看 [Pi Coding Agent](https://github.com/badlogic/pi-mono) 的 Token 与费用明细。它会跟着你当前打开的工作区自动切换，支持本机和已配对的远端服务器，不需要额外配置 SSH。

## 运行效果

| 单会话自动跟随总览 | 多会话双行切换 |
| :---: | :---: |
| <img src="./docs/images/overview.png" alt="单会话自动跟随总览" width="320" /> | <img src="./docs/images/multiple.png" alt="多会话双行切换" width="320" /> |

| 整轮展开原文 | 精确模式、模型展开与逐请求明细 |
| :---: | :---: |
| <img src="./docs/images/transcript.png" alt="整轮展开原文" width="320" /> | <img src="./docs/images/expanded.png" alt="精确模式、模型展开与逐请求明细" width="320" /> |

## 这个插件能看什么

- **跟着工作区自动走**：切到本机或已配对的远端工作区时，面板会自动切到对应主机上的 Pi 会话（原生聊天和终端模式都支持）。如果当前工作区只有一个 Pi 会话，直接显示数据；有多个会话时，主标题优先显示 Orca 聊天标签名（手动设置的优先，Orca 自动生成的次之），其次用 Pi 会话名或提问摘要；副标题显示最近一次提问，单轮或与主标题相同时省略；切到没有 Pi 的工作区则自动清空，避免看到上一份会话的残留。
- **实时与低频双更新**：切换工作区或本机 Agent 状态变化后会立刻防抖刷新；面板打开在前台时，每 10 秒还会静默刷新一次，方便观察长任务或远端会话的进展。只要当前会话日志没有新变化，刷新不会收起你正在看的原文和请求列表。
- **总用量与活跃模型汇总**：顶部主卡同时给出简写和精确数字，支持一键切换精确模式；输入、输出、缓存读取和缓存写入分成四格展示，严格区分真实的 `0` 和未记录的 `—`。主卡下方按模型汇总当前分支的用量，直接可与总用量对账。
- **每轮合计 + 逐次请求 + 展开原文**：
  - 一次提问里往往包含工具调用前后的多次模型请求，面板默认按轮汇总，让你一眼看清「这一问总共花了多少」；
  - 点「展开原文」固定保留**用户输入**和**最终回复**，中间的思考与工具操作压缩成类似 Orca 聊天的单行步骤（例如 `读取了 ...`、`编辑了 ...`、`执行了 ...`），不会因为步骤多就把最终回复挤掉；
  - 需要排查细节时，点「展开请求」可以逐条查看每次模型请求的耗时、模型、停止原因、Token 分项，以及完整的工具调用参数和输出。

## 环境要求

- **Orca 桌面端**：`>= 1.4.261`（已在 `1.4.279` 验证）
- **Pi Coding Agent**：使用默认或自定义目录的标准 JSONL 会话日志

## 安装与使用

### 本机使用

克隆仓库后，推荐用开发文件夹方式加载（既能在本机看，也支持作为远端被其他配对设备跨机读取）：

```sh
git clone https://github.com/Bourras6ue/orca-pi-token-usage.git
orca plugin dev load ./orca-pi-token-usage --json
```

如果只在本机使用、不需要被其他设备跨机访问，也可以直接安装：

```sh
orca plugin install https://github.com/Bourras6ue/orca-pi-token-usage
```

首次加载时 Orca 会列出所需权限并要求确认，在 **设置 → 插件** 中点批准，或按提示加上 `--approve <fingerprint>` 即可。启用后在右侧活动栏点击柱状图图标打开 **Pi Token 用量**。

用 `install` 安装时会固定在最新的版本标签上，之后发布新版本不会自动跟随。需要升级时在每台已安装的机器上执行 `orca plugin update local.pi-token-usage`（或用 `orca plugin update --all` 处理全部插件）；`dev load` 的目录 `git pull` 后 Orca 会自动重新加载。

### 跨设备查看（已配对的远端工作区）

如果你用 Orca 配对连接了多台电脑（如 Mac、Windows 台式机或 Linux 服务器），在需要被查看的远端机器本机也执行一次 `dev load` 即可通过 Orca 原生加密通道自动互通，无需配置 SSH 或开放额外端口：

- **macOS / Linux**：
  ```sh
  orca plugin dev load /path/to/orca-pi-token-usage --json
  ```
- **Windows（在 Windows 本机 PowerShell 中执行）**：
  ```powershell
  orca plugin dev load "C:\Users\<you>\Projects\orca-pi-token-usage" --json
  ```

> **无头 Linux 服务器提示**：Orca 默认的无头 Node 运行时（`orcad`）不包含插件宿主服务。如果希望在无头 Linux 服务器上启用本插件，需要使用完整版 Orca Linux 包配合 `xvfb-run` 和 `ORCA_SERVE_RUNTIME=electron` 启动 `orca-ide serve`，再执行 `dev load`。

## 插件设置

在 **设置 → 插件 → Pi Token 用量** 中可调整：

| 设置项 | 用途 | 默认值 |
|---|---|---|
| `localSessionsDir` | 本机 Pi 会话日志目录的绝对路径（仅识别标准 Pi 文件名） | 留空（使用 Pi 默认目录） |
| `orcaCliPath` | 跨机查询时调用的 `orca` CLI 路径 | 留空（自动推导同安装包 CLI） |

## 权限与数据说明

- **运行权限（`trusted-worker`）**：在你的系统账号下运行独立 Node 进程，只读扫描配置的 Pi 日志目录，并在切到远端工作区时调用本机 `orca` CLI 与已配对的远端同款插件通信。Orca 1.4.279 的插件接口不返回原生聊天标签名，因此插件也会只读查询 Orca 本机数据库，只取当前工作区内已匹配的 Pi 会话的标签名，手动设置的优先，自动生成的次之，多个标签名字不一致时视为不唯一；数据库不可用时回退到 Pi 日志标题。插件不发外网请求、不调模型，也不写入日志或数据库。
- **Orca 能力（`settings:own`、`workspace:read`、`agent:read`）**：读取插件自身设置，以及当前工作区和活跃 Pi 会话状态。
- **原文按需读取**：折叠列表只传数字、元数据和简短预览，只有点击「展开原文」时才会按当前快照读取日志中实际记录的文本块。在远端批准 `dev load`，即授权已配对的本人设备按已知 `sessionId` 读取远端 Pi 会话目录中的用量与按需原文。

## 统计口径与已知边界

- **只算当前活动分支**：按 JSONL 的 `parentId` 链定位最新落盘节点，不把已切走的旧分支或工具内部单独产生的模型用量重复算进当前对话。
- **总 Token 与缺测处理**：优先读取 Pi 落盘的 `totalTokens`；缺失时只在四个分项齐全时相加。仅缺 `cost` 字段时不会报数据不完整，也不会隐藏模型占比。
- **快照防串数据**：翻页、展开请求和展开原文均绑定同一份日志快照；期间若有新写入或分支切换，面板会提示刷新。
- **同工作区多标签页限制**：Orca 1.4.277 的插件接口目前无法获知同一工作区内当前激活的是哪个聊天标签页，因此同工作区有多个 Pi 会话时会列出供你手动切换。

## 本地开发与验证

代码直接由 Orca 加载，不需要构建步骤：

```sh
orca plugin test . --json
orca plugin check . --json
orca plugin validate . --json
orca plugin inspect . --json
```

## 参与贡献

欢迎基于本项目进行二次开发，也欢迎直接提交 [Issue](https://github.com/Bourras6ue/orca-pi-token-usage/issues) 反馈问题或建议，或者发起 [Pull Request](https://github.com/Bourras6ue/orca-pi-token-usage/pulls) 一起完善功能。

## License

[MIT](./LICENSE)
