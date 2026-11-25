# oc-token-stat

[English](README.md)

OpenCode TUI 状态栏插件，在输入框底部显示当前会话的 Token 用量：

```text
↑ 16k  ↓ 3.6k  cache 138k 90%  59 t/s
```

- `↑` 非缓存输入 Token（`tokens.input`）
- `↓` 输出 Token（`tokens.output`）
- `cache` 缓存读取 Token（`tokens.cache.read`）
- `90%` 缓存命中率：`cache.read / (input + cache.read)`
- `59 t/s` 最近一步的生成速度：`(output + reasoning) / 首个 token→流结束耗时`

命中率颜色：≥70% 绿色、40–69% 黄色、<40% 红色。会话没有 Token 数据时自动隐藏。

## 数据来源

读取 `SessionInfo.tokens`，由服务端在每个 step 结束时通过 `session.usage.updated` 更新。一个回合内多次工具调用会产生多次 step，数字会随之多次刷新。

`t/s` 从当前会话最近的 assistant step 计算，分子为 `tokens.output + tokens.reasoning`，分母为「首个生成 token → 响应流结束」。首个 token 优先取插件监听到的首个内容事件，其次取消息上的 `time.firstToken` 或内容分片时间；都没有时回退到请求开始时间。数值取最近一个已完成的 step，不是整段会话的平均值；正常情况下不含首 token 等待时间（TTFT），也不含工具执行时间。消息缓存里没有可用计时数据时只隐藏 `t/s`。

插件不做轮询，也不估算流式过程中的 Token 数。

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
├─ package.json   # 只导出 ./tui
├─ tui.tsx        # 插件实现
├─ README.md      # 英文说明
└─ README.zh.md   # 中文说明
```

## 说明

- 只统计当前会话自身，不包含子代理会话
- `cache.write` 不展示，也不计入命中率分母
- `t/s` 只反映最近一个 step；切换会话或插件重载后直接从消息缓存恢复，不额外请求
- 插件挂载点为 `prompt.footer.status`
