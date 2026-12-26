# AgyFold

面向 **Google Antigravity** 的轻量级上下文调度与 Prompt Cache 守护插件，与 `agypull` 保持一致的零依赖轻量化工程风格。

- **零额外 Token 消耗**：通过监听本地会话记录（`transcript.jsonl`）与 Hook 生命周期采集水位，监控链路不发起任何 LLM 请求。
- **Fail-Open（故障开放）**：Sidecar 未启动、端口不可达或请求超时时，Hook 门控在毫秒级返回 `{}` 静默放行，绝不阻塞主会话。
- **运行时零第三方依赖**：纯 Node.js 20+ 原生 ESM API，无需 `npm install` 或构建步骤。

## 核心功能

- **会话级 FIFO 压缩排队**：按 `conversationId` 隔离队列；支持顶栏/侧边栏按钮、输入框回车直达（`compact` / `fold` / `/fold [保留重点]`、忙碌时 `/compact [保留重点]`）及阈值/缓存自动入队。
- **原生 `/compact` 调度**：默认通过宿主注入的本地回环 Connect RPC（`SendUserCascadeMessage`）直接下发原生 `/compact`（保留 `userConfig`/`userAgentSpec` 以保护 Prompt Cache 前缀），不可用时回退官方 `agentapi` CLI 或仅提醒模式。
- **双阈值分级响应与单会话覆盖**：软阈值（默认 `180K`）提醒且带迟滞防抖；硬阈值（默认 `220K`）自动入队压缩；支持针对单个会话覆盖软/硬阈值、自动压缩开关与缓存过期动作。
- **防死循环熔断**：单次压缩完成后水位仍 ≥ 有效硬阈值时，自动临时上浮 `15%`（`backoffRatio`），待水位回落至基准线以下后恢复。
- **Cache TTL 双条件预警与自动压缩**：同时满足 `cachedTokens >= 50K`、`IDLE` 且剩余秒数进入预警区（默认 `300s` 窗口剩余 ≤ `60s`）时高亮倒计时，可选择「仅通知」或「自动压缩」。
- **真实标题、项目分类与子代理过滤**：从宿主 `ConversationService` 同步 `annotations.title`（回退 `state.summary`）和 `metadata.projectId`（读取 `~/.gemini/config/projects/*.json` 显示项目名）；自动识别并隐藏子代理会话（`parentConversationId` 非空），忽略 Windows `fs.watch` 误触发的超过 24 小时旧日志事件。
- **侧边栏 & 顶栏双端控制台**：
  - 浅/深色主题自适应（跟随宿主背景与 `prefers-color-scheme`）
  - 搜索与状态筛选（`全部` / `预警` / `排队`）、项目折叠状态持久化（`localStorage`）
  - 点击会话标题跳转对应会话，调度跳过/失败原因内联提示
  - 历史记录含累计统计汇总（次数 / 节省 Token / 平均节省率）、项目标签与异常/重复清理

## 输入框快捷指令

在 Antigravity 桌面端输入框直接输入并回车（`topbar` 开启时自动拦截，不额外消耗 LLM Token）：

| 输入 | 行为 |
| :--- | :--- |
| `compact` / `fold` | 空闲立即调度原生 `/compact`，忙碌时排队等待本轮结束 |
| `/fold [保留重点]` | 始终拦截并带聚焦备注入队 |
| `/compact [保留重点]` | 空闲直通宿主原生 `/compact`；忙碌/压缩中自动拦截并排队 |

## 目录结构

```text
agyfold/
├── plugin.json                     # Antigravity 插件清单
├── hooks.json                      # 生命周期 Hook 注册（SessionStart/PreInvocation/PostInvocation/Stop）
├── package.json                    # 脚本元数据（零依赖）
├── assets/logo.svg                 # 插件图标
├── skills/fold/SKILL.md            # /fold 斜杠指令
├── scripts/
│   ├── gate.mjs                    # Hook 同步门控（严格 protojson + 毫秒级 Fail-Open）
│   └── fold-cli.mjs                # /fold Skill 队列辅助 CLI
├── sidecars/panel/
│   ├── sidecar.json                # 侧边栏视图注册 (AUX_PANE)
│   ├── main.mjs                    # Sidecar SDK + 127.0.0.1:47890 HTTP/SSE 服务
│   ├── lib/
│   │   ├── config.mjs              # %USERPROFILE%\.config\agyfold\{config,history}.json 原子读写与去重
│   │   ├── dispatcher.mjs          # 原生 LS RPC / agentapi 调度与 ConversationService 元数据同步
│   │   ├── transcript-parser.mjs   # 256KB 尾切、多格式 Token/Cache/CHECKPOINT 容错解析
│   │   ├── watcher.mjs             # 递归监听 ~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain
│   │   ├── queue-manager.mjs       # 状态机、FIFO 队列、单会话覆盖、防死循环熔断与历史统计
│   │   ├── topbar.mjs              # 流式停靠双 Shadow DOM 顶栏注入、热重绑与会话跳转
│   │   └── notifier.mjs            # 可选 Windows 轻量 Toast 通知
│   └── web/
│       ├── shared.js               # 侧边栏与顶栏共享工具（分组、筛选、统计、原因文案、主题/折叠持久化）
│       ├── index.html / styles.css / app.js
│       └── topbar-widget.css / topbar-widget.js
└── tests/                          # Node.js 内置单元测试与 HTTP 集成测试
```

## 默认配置

持久化位置：`%USERPROFILE%\.config\agyfold\config.json`（侧边栏 / 顶栏设置保存即热生效）：

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `port` | `47890` | Sidecar 本地控制与 SSE 端口（仅绑定 `127.0.0.1`） |
| `softThreshold` | `180000` | 全局软阈值（Tokens） |
| `hardThreshold` | `220000` | 全局硬阈值（Tokens） |
| `backoffRatio` | `1.15` | 熔断上浮倍率 |
| `cacheTtlSec` | `300` | Prompt Cache 滑动有效期（秒） |
| `cacheWarnAheadSec` | `60` | 过期前触发提醒/自动压缩的剩余秒数 |
| `minCachedTokens` | `50000` | 最小缓存预警体量 |
| `cacheExpireAction` | `notify` | `notify`（仅通知）或 `compact`（自动压缩） |
| `compactingTimeoutSec` | `90` | `COMPACTING` 最大锁定兜底时间（秒） |
| `hookWaitTimeoutMs` | `20000` | `PreInvocation` 阻塞等待上限（严格低于 `hooks.json` 的 `25s`） |
| `dispatchMode` | `auto` | `auto`（LS RPC 优先）、`lsRpc`、`agentapi`、`hook`、`notify` |
| `injectMode` | `userMessage` | 兼容字段：`userMessage` 或 `notify` |
| `enableDesktopNotify` | `true` | Windows 桌面通知开关 |
| `showTopbar` | `false` | 是否在 Antigravity 顶栏显示 AgyFold 快捷胶囊 |
| `sessionOverrides` | `{}` | 单会话阈值与自动策略覆盖表 |

## 安装与验证

```powershell
# 克隆到全局插件目录
git clone https://github.com/JinSheng-oam/agyfold.git "$env:USERPROFILE\.gemini\config\plugins\agyfold"

# 运行测试与插件清单校验
npm test
npm run validate

# 本地独立启动控制台调试（http://127.0.0.1:47890）
npm run dev
```

## 安全与兜底

- 控制服务仅监听 `127.0.0.1`，严格校验 `Host`、`Origin` 与 `Sec-Fetch-Site`。
- 顶栏桥接端口随机绑定回环地址并使用常量时间令牌校验（`X-AgyFold-Token`）。
- 宿主 RPC 与 `ConversationService` 调用仅允许回环地址（`127.0.0.1` / `localhost` / `[::1]`）。
- Hook 门控超时上限严格低于 `hooks.json` 声明超时，任何异常返回 `{}` 并以 `0` 退出。
- `COMPACTING` 状态内置 `90s` 自动解锁兜底，侧边栏与顶栏同时提供单会话强制重置按钮。
