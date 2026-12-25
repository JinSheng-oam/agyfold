# AgyFold

面向 **Google Antigravity** 的轻量级上下文调度与 Prompt Cache 守护插件，与 `agypull` 保持一致的零依赖轻量化工程风格。

- **零额外 Token 消耗**：通过监听本地会话记录（`transcript.jsonl`）与 Hook 生命周期采集水位，监控链路不发起任何 LLM 请求。
- **Fail-Open（故障开放）**：Sidecar 未启动、端口不可达或请求超时时，Hook 门控在毫秒级返回 `{}` 静默放行，绝不阻塞主会话。
- **运行时零第三方依赖**：纯 Node.js 20+ 原生 ESM API，无需 `npm install` 或构建步骤。

## 核心功能

- **会话级 FIFO 压缩排队**：按 `conversationId` 隔离队列；支持 `/fold [保留重点]`、侧边栏一键排队及自动阈值入队。
- **双阈值分级响应**：软阈值（默认 `180K`）提醒且带迟滞防抖；硬阈值（默认 `220K`）自动入队压缩。
- **防死循环熔断**：单次压缩完成后水位仍 ≥ 有效硬阈值时，自动临时上浮 `15%`（`backoffRatio`），待水位回落至基准线以下后恢复。
- **Cache TTL 双条件预警**：同时满足 `cachedTokens >= 50K`、`IDLE` 且剩余秒数进入预警区（默认 `300s` 窗口剩余 ≤ `60s`）时高亮倒计时并提醒。
- **侧边栏控制台（浅色极简）**：基于 Antigravity `SIDECAR_UI_ENTRYPOINT_AUX_PANE`，实时展示会话状态、双阈值进度条、Cache 倒计时、待执行队列、聚焦备注、压缩审计历史与阈值热更新。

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
│   │   ├── config.mjs              # %USERPROFILE%\.config\agyfold\config.json 与 history.json 原子读写
│   │   ├── transcript-parser.mjs   # 256KB 尾切、多格式 Token/Cache/CHECKPOINT 容错解析
│   │   ├── watcher.mjs             # 递归监听 ~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain
│   │   ├── queue-manager.mjs       # 状态机、FIFO 队列、阈值防抖、防死循环熔断与超时兜底
│   │   └── notifier.mjs            # 可选 Windows 轻量 Toast 通知
│   └── web/                        # 浅色极简侧边栏前端（无冗余说明）
└── tests/                          # Node.js 内置单元测试与 HTTP 集成测试
```

## Phase 0 实测字段契约

在本地 Antigravity Desktop 与 CLI 环境中实测确认：

- 会话路径：`~/.gemini/{antigravity,antigravity-cli}/brain/<conversationId>/.system_generated/logs/transcript.jsonl`
- 原生 `PLANNER_RESPONSE` 字段：
  - `input_tokens` 为**未缓存**输入 Token
  - `cache_read_tokens` 为缓存命中 Token
  - **上下文总输入** = `input_tokens + cache_read_tokens`（同时兼容 Gemini `usageMetadata` 与 Claude `usage`）
- 压缩完成标记：`type === "CHECKPOINT"`
- Hook 注入兼容性：若部分宿主版本不展开 `injectSteps: [{ userMessage: "/compact ..." }]`，可在侧边栏设置将触发方式切换为「仅提醒」，或点击卡片上的复制按钮手动粘贴 `/compact`。

## 默认配置

持久化位置：`%USERPROFILE%\.config\agyfold\config.json`（侧边栏保存即热生效）：

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `port` | `47890` | Sidecar 本地控制与 SSE 端口（仅绑定 `127.0.0.1`） |
| `softThreshold` | `180000` | 软阈值（Tokens） |
| `hardThreshold` | `220000` | 硬阈值（Tokens） |
| `backoffRatio` | `1.15` | 熔断上浮倍率 |
| `cacheTtlSec` | `300` | Prompt Cache 滑动有效期（秒） |
| `cacheWarnAheadSec` | `60` | 过期前触发提醒/自动压缩的剩余秒数 |
| `minCachedTokens` | `50000` | 最小缓存预警体量 |
| `cacheExpireAction` | `notify` | `notify`（仅通知）或 `compact`（自动压缩） |
| `compactingTimeoutSec` | `90` | `COMPACTING` 最大锁定兜底时间（秒） |
| `hookWaitTimeoutMs` | `20000` | `PreInvocation` 阻塞等待上限（严格低于 `hooks.json` 的 `25s`） |
| `injectMode` | `userMessage` | `userMessage`（自动注入）或 `notify`（仅提醒） |
| `enableDesktopNotify` | `true` | Windows 桌面通知开关 |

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
- Hook 门控超时上限严格低于 `hooks.json` 声明超时，任何异常返回 `{}` 并以 `0` 退出。
- `COMPACTING` 状态内置 `90s` 自动解锁兜底，侧边栏同时提供单会话强制重置按钮。
