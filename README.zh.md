# oc-token-stat

[English](README.md)

OpenCode TUI 状态栏插件，在输入框底部显示当前会话树的 Token 用量：

```text
↑16k ↓3.6k ↺138k 90.0% ↯59
```

- `↑` 非缓存输入 Token：`Σ tokens.input`
- `↓` 输出 Token：`Σ tokens.output`（不含 reasoning）
- `↺` 缓存读取 Token：`Σ tokens.cache.read`
- `90.0%` 缓存命中率：`read / (input + read + write)`，保留 1 位小数
- `↯` 全会话加权生成速度：`Σ(output + reasoning) / Σ生成时长`

图标使用主题主文字色（白），数字保持 muted 灰色。会话树没有 Token 数据时自动隐藏。

## 统计口径

口径与 [`@chenlongapps/opencode-token-usage`](https://github.com/chenlongapps/opencode-token-usage) 一致：

- **范围**：当前会话所在的整棵树 —— 当前会话 + 所有后代会话（含 subagent）。消息按 ID 去重，fork 复制出来的 `ID_数字` 消息剔除。
- **参与统计的消息**：`assistant` 与 `compaction`。Token 字段直接累加；`cache.write` 计入命中率分母，但不单独显示。
- **TPS**：只统计有生成量（`output + reasoning`）且请求跨度 ≥100ms 的 assistant 调用。reasoning 完整可见时用交付窗口（`firstToken → streamed`），reasoning 为摘要/隐藏时用整个请求（`created → streamed`）。总生成量除以总时长，所以是全会话加权平均，不是最近一步。
- **流式 TPS**：流式过程中显示与上游插件同一套实时采样结果（100ms 采样桶、2s 窗口、≥3 批、≥500ms、≥20 token、EWMA 0.35，另有慢速流判定；2s 无数据后估算过期）。step 结束后由服务端上报的用量替换估算值。

## 数据更新机制

不再读取 `SessionInfo.tokens` 聚合值，而是从服务端按消息重算，因此 compaction 与子会话都计入。刷新策略与上游插件一致：

- 在 `session.usage.recorded/updated`、`session.step.ended/failed`、`session.compaction.ended/failed`、`session.message.content.updated`、`session.revert.*`、`session.execution.*`、会话树变化以及全局配置/重连事件上触发重读。
- 刷新合并进固定的 80ms 窗口，同一时间只有一个请求在跑；失败后 3s 重试，并保留上一次成功的数据。
- 只重读发生变更的会话，未变更的历史直接复用；消息按 `order: "asc"`、`limit: 100` 分页拉取，单次读取 30s 超时。

## 加载

把仓库克隆到任意目录，然后在 `~/.config/opencode/cli.json` 的 `plugins` 中加入该目录的**绝对路径**：

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["/path/to/oc-token-stat"]
}
```

Windows 使用正斜杠，例如 `"D:/plugins/oc-token-stat"`。

保存后 TUI 会自动重载插件；如果没有生效，执行 `/reload`。

本地 TUI 插件不需要 `npm install`，`@opencode/plugin/tui` 由 OpenCode 运行时解析。

## 目录结构

```text
oc-token-stat/
├─ package.json                    # 只导出 ./tui
├─ tui.tsx                         # 渲染与挂载（单行 footer）
├─ core/
│  ├─ usage.js                     # 逐消息求和、命中率
│  └─ performance.js               # 历史 TPS/TTFT（上游 MIT 代码）
├─ services/
│  ├─ source.js                    # 会话树 + 消息分页
│  ├─ controller.js                # 事件集 + 80ms 节流 + 3s 重试
│  └─ performance-monitor.js       # 实时流采样（上游 MIT 代码）
├─ LICENSE-UPSTREAM                # 上游 MIT 声明
├─ README.md / README.zh.md
```

## 说明

- 显示格式：单行，图标为白色、数字为 muted 灰色，命中率保留 1 位小数，速度 <100 保留 1 位小数、≥100 取整；实时估算不加 `~`。
- 不显示：上下文窗口、steps、total、reasoning、cache.write、预估费用、TTFT、运行时长。
- `core/performance.js` 与 `services/performance-monitor.js` 来自 MIT 许可的上游插件，见 [LICENSE-UPSTREAM](LICENSE-UPSTREAM)。
- 插件挂载点为 `prompt.footer.status`。
