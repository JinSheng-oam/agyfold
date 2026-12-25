---
name: fold
description: Schedule a safe FIFO context compaction via AgyFold (/fold [focus], /fold status, /fold cancel, /fold reset) without racing an active turn or losing cache timing.
---

# /fold — AgyFold 会话级压缩排队

当用户输入 `/fold` 时，通过本地 AgyFold Sidecar 提交或查看压缩队列任务（零额外 LLM 推理消耗）：

## 用法

- `/fold`：将当前会话加入压缩队列（空闲时返回可立即执行的 `/compact`，忙碌时等待本轮结束由 Hook 衔接）。
- `/fold <保留重点>`：附带聚焦指令入队，例如 `/fold 保留当前报错堆栈与迁移脚本`。
- `/fold status`：查看活跃会话状态、Token 水位、Cache 剩余秒数与队列长度。
- `/fold cancel`：取消当前会话最新一条待执行压缩任务。
- `/fold reset`：强制解锁卡在 `COMPACTING` 或熔断中的会话状态。

## 执行步骤

使用 `run_command` 调用插件目录下的 `scripts/fold-cli.mjs`（若 Sidecar 未启动，脚本会自动返回可直接复制的 `/compact` 指令）：

```powershell
# 示例：排队聚焦压缩
node "$env:USERPROFILE\.gemini\config\plugins\agyfold\scripts\fold-cli.mjs" enqueue "<保留重点>"

# 示例：查看状态
node "$env:USERPROFILE\.gemini\config\plugins\agyfold\scripts\fold-cli.mjs" status

# 示例：取消 / 重置
node "$env:USERPROFILE\.gemini\config\plugins\agyfold\scripts\fold-cli.mjs" cancel
node "$env:USERPROFILE\.gemini\config\plugins\agyfold\scripts\fold-cli.mjs" reset
```

将命令输出简洁回显给用户；若返回 `已入队`，不要重复发起额外 `/compact` 或多余解释。
