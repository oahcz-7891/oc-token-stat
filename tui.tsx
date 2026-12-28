import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { PerformanceMonitor } from "./services/performance-monitor.js"
import { UsageController } from "./services/controller.js"
import { createSource } from "./services/source.js"

function withSuffix(value: number, suffix: string) {
  const rounded = value.toFixed(1)
  return `${rounded.endsWith(".0") ? rounded.slice(0, -2) : rounded}${suffix}`
}

function compact(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "0"
  if (value >= 999_500) return withSuffix(value / 1_000_000, "m")
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`
  if (value >= 1_000) return withSuffix(value / 1_000, "k")
  return `${Math.round(value)}`
}

function formatSpeed(value: number) {
  return value >= 100 ? `${Math.round(value)}` : withSuffix(value, "")
}

function TokenStatus(props: {
  context: any
  sessionID?: string
  source: ReturnType<typeof createSource>
  performance: PerformanceMonitor
}) {
  const context = props.context
  const [state, setState] = createSignal<{ status: string; summary?: any; performance?: any }>({ status: "loading" })

  const controller = new UsageController(
    props.source,
    (listener: (event: any) => void) => context.data.listen(({ details }: any) => listener(details)),
    setState,
    props.performance,
  )

  createEffect(() => controller.select(props.sessionID))

  onCleanup(() => controller.dispose())

  const usage = createMemo(() => {
    const data = state()
    // Keep showing the last good numbers when a refresh is stale.
    if (!data.summary) return
    const { tokens, total, cacheRate } = data.summary
    // An empty session has nothing to report.
    if (total === 0) return

    const speed = data.performance?.tps
    return {
      input: tokens.input,
      output: tokens.output + tokens.reasoning,
      read: tokens.cache.read,
      rate: cacheRate * 100,
      speed: typeof speed === "number" && Number.isFinite(speed) ? speed : undefined,
    }
  })

  const icon = context.theme.text.base ?? context.theme.text.muted

  return (
    <Show when={usage()}>
      {(value) => (
        <text wrapMode="none" flexShrink={0} fg={context.theme.text.muted}>
          <span style={{ fg: icon }}>↑</span>
          {compact(value().input)}{" "}
          <span style={{ fg: icon }}>↓</span>
          {compact(value().output)}{" "}
          <span style={{ fg: icon }}>↺</span>
          {compact(value().read)}{" "}
          {`${value().rate.toFixed(1)}%`}
          {value().speed === undefined ? "" : (
            <>
              {" "}
              <span style={{ fg: icon }}>↯</span>
              {formatSpeed(value().speed!)}
            </>
          )}
        </text>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "oc-token-stat",
  setup(context) {
    const source = createSource(context.client)
    const performance = new PerformanceMonitor(
      (listener: (event: any) => void) => context.data.listen(({ details }) => listener(details)),
      { active: source.active },
    )

    const remove = context.ui.slot({
      append: "prompt.footer.status",
      render: (props) => (
        <TokenStatus context={context} sessionID={props.sessionID} source={source} performance={performance} />
      ),
    })

    return () => {
      remove()
      performance.dispose()
    }
  },
})
