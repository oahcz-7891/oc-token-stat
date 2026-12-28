# oc-token-stat

[English](README.md)

OpenCode 插件，在 TUI 底栏和 OpenCode Desktop 中以紧凑胶囊显示当前会话树的 Token 用量。

```text
TUI:     ↑16k ↓3.6k ↺138k 90.0% ↯59
Desktop: ↑15k ↓3.6k ◯ 135k 90.0% ↯52.0
```

## 指标

| 字段 | 含义 |
| --- | --- |
| `↑` | 非缓存输入 Token：`Σ tokens.input` |
| `↓` | 输出 Token：`Σ(tokens.output + tokens.reasoning)` |
| `↺` / `◯` | 缓存读取 Token：`Σ tokens.cache.read` |
| `%` | 缓存命中率：`read / (input + read + write)`，保留 1 位小数 |
| `↯` | 全会话加权生成速度（tokens/s）：`Σ(output + reasoning) / Σ生成时长` |

统计范围是当前会话及其所有后代会话（含 subagent），计入 `assistant` 与 `compaction` 消息。口径与 [`@chenlongapps/opencode-token-usage`](https://github.com/chenlongapps/opencode-token-usage) 一致。速度小于 100 保留 1 位小数，大于等于 100 取整。

## TUI

挂载在 `prompt.footer.status` 的单行状态。图标使用主题主文字色，数字保持 muted 灰色。会话树没有 Token 数据时自动隐藏。

## Desktop GUI

位于 `composer.before`、配额胶囊行下方的左对齐胶囊，分三组显示：带箭头图标的输入与输出、带进度环的缓存命中数与命中率、带金色闪电的生成速度。数字与圆环即时更新，位数或宽度变化时先水平推挤相邻内容约 200ms 再落定，生成期间速度按流式增量实时估算，首次出现时胶囊淡入并从左向右轻推入（约 2s）。没有会话或没有 Token 数据时隐藏。

## 安装

TUI：把仓库的**绝对路径**加入 `~/.config/opencode/cli.json` 的 `plugins`：

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["/path/to/oc-token-stat"]
}
```

Windows 也使用正斜杠，例如 `"D:/plugins/oc-token-stat"`。TUI 会自动重载插件，未生效时执行 `/reload`；无需 `npm install`。

Desktop：把同一路径加入 `opencode.json(c)` 的 `plugins`。GUI 部分通过 `./gui-experimental` 导出自动加载；修改 `gui/` 下的文件后，在 Desktop 中打开 **设置 → 扩展 → 插件 → oc-token-stat → 重新加载**。

## 说明

- 数据从服务端读取，在 usage、compaction、step 和会话树事件触发时重算（80ms 合并、同一时间只发一个请求、失败 3s 重试），包含子会话与 compaction。
- 不显示：上下文窗口、steps、total、reasoning、cache write、费用、TTFT、运行时长。
- `core/performance.js` 与 `services/performance-monitor.js` 来自 MIT 许可的上游插件，见 [LICENSE-UPSTREAM](LICENSE-UPSTREAM)。

[English](README.md)
