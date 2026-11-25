import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createMemo, onCleanup, Show } from "solid-js"

function withSuffix(value: number, suffix: string) {
  const rounded = value.toFixed(1)
  return `${rounded.endsWith(".0") ? rounded.slice(0, -2) : rounded}${suffix}`
}

function compact(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "0"
  if (value >= 999_500) return withSuffix(value / 1_000_000, "M")
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`
  if (value >= 1_000) return withSuffix(value / 1_000, "k")
  return `${Math.round(value)}`
}

function formatSpeed(value: number) {
  return `${value >= 100 ? Math.round(value) : withSuffix(value, "")} t/s`
}

// Earliest timestamp on the message content parts (reasoning/tool), used when
// the dedicated first-token timestamp is unavailable.
function contentStart(message: any) {
  let earliest: number | undefined
  for (const part of message.content ?? []) {
    const created = part?.time?.created
    if (typeof created === "number" && (earliest === undefined || created < earliest)) earliest = created
  }
  return earliest
}

// Speed of the latest finished assistant step: (output + reasoning) tokens over
// the time between the first streamed token and the end of the response body.
// Messages arrive in either order, so pick the newest by `time.created`.
function latestSpeed(messages: ReadonlyArray<any>, firstTokens: ReadonlyMap<string, number>) {
  let latest: { created: number; speed: number } | undefined

  for (const message of messages) {
    if (message?.type !== "assistant" || !message.tokens) continue

    // The message cache does not keep `firstToken` for live steps, so the first
    // streamed content event is recorded separately and takes precedence.
    const start =
      firstTokens.get(message.id) ??
      message.time?.firstToken ??
      contentStart(message) ??
      message.time?.created
    const end = message.time?.streamed ?? message.time?.completed
    if (typeof start !== "number" || typeof end !== "number" || end <= start) continue

    const seconds = (end - start) / 1_000
    if (seconds <= 0.05) continue

    const tokens = (message.tokens.output ?? 0) + (message.tokens.reasoning ?? 0)
    if (tokens <= 0) continue

    const speed = tokens / seconds
    if (!Number.isFinite(speed)) continue

    const created = message.time.created ?? 0
    if (!latest || created > latest.created) latest = { created, speed }
  }

  return latest?.speed
}

function TokenStatus(props: { sessionID?: string }) {
  const context = usePlugin()

  // `time.firstToken` only survives API hydration, not live step events, so
  // record the first streamed content event for each assistant message.
  const firstTokens = new Map<string, number>()
  const rememberFirstToken = (event: any) => {
    const messageID = event?.data?.assistantMessageID
    if (!messageID || firstTokens.has(messageID)) return
    firstTokens.set(messageID, event.created)
    if (firstTokens.size > 500) {
      const oldest = firstTokens.keys().next().value
      if (oldest !== undefined) firstTokens.delete(oldest)
    }
  }

  const stopStep = context.data.on("session.step.started", (event: any) => {
    firstTokens.delete(event?.data?.assistantMessageID)
  })
  const stopText = context.data.on("session.text.started", rememberFirstToken)
  const stopReasoning = context.data.on("session.reasoning.started", rememberFirstToken)
  const stopTool = context.data.on("session.tool.input.started", rememberFirstToken)
  onCleanup(() => {
    stopStep()
    stopText()
    stopReasoning()
    stopTool()
  })

  const usage = createMemo(() => {
    if (!props.sessionID) return
    const session = context.data.session.get(props.sessionID)
    if (!session?.tokens?.cache) return

    const { input, output, cache } = session.tokens
    if (input === 0 && output === 0 && cache.read === 0) return

    // Hit rate over all prompt tokens: cached reads vs. non-cached + cached input.
    const prompt = input + cache.read
    const rate = prompt > 0 ? Math.round((cache.read / prompt) * 100) : 0

    const speed = latestSpeed(context.data.session.message.list(props.sessionID), firstTokens)

    return { input, output, read: cache.read, rate, speed }
  })

  const rateColor = (rate: number) =>
    rate >= 70
      ? context.theme.text.feedback.success.base
      : rate >= 40
        ? context.theme.text.feedback.warning.base
        : context.theme.text.feedback.error.base

  return (
    <Show when={usage()}>
      {(value) => (
        <text wrapMode="none" flexShrink={0} fg={context.theme.text.muted}>
          {`↑ ${compact(value().input)}  ↓ ${compact(value().output)}  cache ${compact(value().read)} `}
          <span style={{ fg: rateColor(value().rate) }}>{value().rate}%</span>
          {value().speed === undefined ? "" : `  ${formatSpeed(value().speed)}`}
        </text>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "oc-token-stat",
  setup(context) {
    return context.ui.slot({
      append: "prompt.footer.status",
      render: (props) => <TokenStatus sessionID={props.sessionID} />,
    })
  },
})
