// Pure Desktop view for oc-token-stat.
//
// Renders one fit-content capsule in normal flow below the composer quota
// pills. The layout and compact three-group style match the approved version:
//   1. non-cached input and output, each with its own arrow icon
//   2. hit-rate ring + cache-hit token count + percentage
//   3. solid rounded lightning bolt + session throughput
//
// Numbers transition horizontally: init.js drives per-frame progress. Static
// and animated values share the same explicit glyph-cell model, so settling
// never swaps font-measured text for approximate column widths. Same-shape
// values switch immediately. Digit-count changes use place-aware columns whose
// widths tween with the shared layout progress: integer parts align right,
// while fractional digits and suffixes stay separate. Changed places crossfade
// in place and added leading digits fade/slide in as their slot opens, so
// nothing waits below a clip window or jumps vertically into place. Each metric
// reserves safety gutters so wider real glyphs cannot cover the neighbouring
// metric.
// The capsule keeps the native raised elevation and composer-pill hover style;
// the lightning stays on the semantic warning tone.
const ui = require("@opencode/ui")

const ROLL_HEIGHT = 16
const TIMING = Object.freeze({
  layoutPushMs: 200,
  layoutSettleMs: 0,
})
const LAYOUT_PHASE = TIMING.layoutPushMs / (TIMING.layoutPushMs + TIMING.layoutSettleMs)
// Keep only the horizontal layout push and disable the vertical odometer roll.
// Set back to true to restore vertical glyph motion.
const VERTICAL_ROLL_ENABLED = false
const HORIZONTAL_REVEAL_SHIFT = 3
const REVEAL_SLIDE_PX = 18
const TEXT_PROPS = Object.freeze({
  size: 12,
  weight: 440,
  color: "text-strong",
  tabular: true,
  noWrap: true,
  lineHeight: ROLL_HEIGHT,
})

function withSuffix(value, suffix) {
  const rounded = value.toFixed(1)
  return `${rounded.endsWith(".0") ? rounded.slice(0, -2) : rounded}${suffix}`
}

function compact(value) {
  if (!Number.isFinite(value) || value <= 0) return "0"
  if (value >= 999_500) return withSuffix(value / 1_000_000, "m")
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`
  if (value >= 1_000) return withSuffix(value / 1_000, "k")
  return `${Math.round(value)}`
}

function formatSpeed(value) {
  // TPS below 100 always keeps one decimal, including exact integers (52 -> "52.0").
  return value >= 100 ? `${Math.round(value)}` : value.toFixed(1)
}

function displayedNumber(text) {
  const numeric = parseFloat(text)
  if (!Number.isFinite(numeric)) return 0
  if (text.endsWith("m")) return Math.round(numeric * 1_000_000)
  if (text.endsWith("k")) return Math.round(numeric * 1_000)
  return numeric
}

// Approximate tabular advance widths at 12pt for clipped column boxes.
function glyphWidth(ch) {
  if (!ch) return 0
  if (ch === "." || ch === ",") return 3.6
  if (ch === "%") return 10.6
  if (ch === "-") return 4.4
  if (ch === "m") return 10.0
  if (ch === "k") return 6.8
  if (ch >= "0" && ch <= "9") return 7.2
  return 7.0
}

function textWidth(text) {
  let width = 0
  for (const char of text || "") width += glyphWidth(char)
  return width
}

// Match the native Desktop composer pill: h:32, px:10, gap:8, radius:8,
// raised shadow and surface-hover hover, with no explicit border. The fill
// follows the theme: bg-base in light mode and layer-1 (surface-1) in dark.
const CAPSULE_PROPS_LIGHT = Object.freeze({
  direction: "row",
  align: "center",
  gap: 8,
  h: 32,
  px: 10,
  fill: "bg-base",
  radius: 8,
  shadow: "raised",
  hover: "surface-hover",
  hoverTransition: "default",
  hoverGroup: true,
})

const CAPSULE_PROPS_DARK = Object.freeze({
  direction: "row",
  align: "center",
  gap: 8,
  h: 32,
  px: 10,
  fill: "surface-1",
  radius: 8,
  shadow: "raised",
  hover: "surface-hover",
  hoverTransition: "default",
  hoverGroup: true,
})

function group(children, gap = 4) {
  return ui.row({ direction: "row", align: "center", gap }, children)
}

function glyphCell(char) {
  return ui.row(
    {
      w: glyphWidth(char),
      h: ROLL_HEIGHT,
      direction: "row",
      align: "center",
      justify: "center",
    },
    [ui.text(char, TEXT_PROPS)],
  )
}

function textCells(text) {
  return Array.from(text || "", glyphCell)
}

function glyphLayer(char, y, x = 0, opacity = 1) {
  return ui.box(
    {
      pin: { left: 0, top: 0 },
      offset: { x, y },
      opacity,
      w: glyphWidth(char),
      h: ROLL_HEIGHT,
      align: "center",
      justify: "center",
    },
    [ui.text(char, TEXT_PROPS)],
  )
}

// Horizontal-only digit transition used when the vertical roll is disabled.
// The slot width still follows the shared layout progress, while glyphs stay
// on the text baseline: changed places crossfade in place, and added leading
// digits fade/slide in from the left as their slot opens instead of waiting
// below the clip window for a one-frame jump into place.
function horizontalColumn(oldChar, newChar, progress) {
  const oldWidth = glyphWidth(oldChar)
  const newWidth = glyphWidth(newChar)
  const width = oldWidth + (newWidth - oldWidth) * progress
  const alpha = Math.max(0, Math.min(1, progress))
  const children = []
  if (oldChar && newChar) {
    if (alpha < 1) children.push(glyphLayer(oldChar, 0, (width - oldWidth) / 2, 1 - alpha))
    if (alpha > 0) children.push(glyphLayer(newChar, 0, (width - newWidth) / 2, alpha))
  } else if (oldChar) {
    if (alpha < 1) children.push(glyphLayer(oldChar, 0, (width - oldWidth) / 2, 1 - alpha))
  } else if (newChar) {
    if (alpha > 0) {
      children.push(glyphLayer(newChar, 0, (width - newWidth) / 2 - HORIZONTAL_REVEAL_SHIFT * (1 - alpha), alpha))
    }
  }
  return ui.box(
    {
      w: width,
      h: ROLL_HEIGHT,
      clip: true,
      direction: "row",
      align: "center",
    },
    children,
  )
}

function rollingColumn(oldChar, newChar, progress, direction, vertical = true, widthProgress = progress) {
  const oldWidth = glyphWidth(oldChar)
  const newWidth = glyphWidth(newChar)
  // The layout slot tweens horizontally, while each glyph keeps its own fixed
  // cell width. The glyph is clipped by the slot, never stretched or centered
  // in a changing box, so it does not shift or resize while the slot moves.
  const width = oldWidth + (newWidth - oldWidth) * widthProgress
  const travel = vertical ? ROLL_HEIGHT : 0
  const up = direction !== "down"
  const oldY = travel === 0 || progress === 0 ? 0 : up ? -travel * progress : travel * progress
  const newY = travel === 0 || progress === 1 ? 0 : up ? travel * (1 - progress) : travel * (progress - 1)
  const children = []
  if (oldChar) children.push(glyphLayer(oldChar, oldY))
  if (newChar) children.push(glyphLayer(newChar, newY))
  return ui.box(
    {
      w: width,
      h: ROLL_HEIGHT,
      clip: true,
      direction: "row",
      align: "center",
    },
    children,
  )
}

function rollingWholeText(from, to, progress, direction) {
  const width = textWidth(from)
  const travel = ROLL_HEIGHT
  const up = direction !== "down"
  const oldY = progress === 0 ? 0 : up ? -travel * progress : travel * progress
  const newY = progress === 1 ? 0 : up ? travel * (1 - progress) : travel * (progress - 1)
  const glyph = (text, y) =>
    ui.box(
      {
        pin: { left: 0, top: 0 },
        offset: { x: 0, y },
        w: width,
        h: ROLL_HEIGHT,
        direction: "row",
        align: "center",
        justify: "end",
        gap: 0,
      },
      textCells(text),
    )
  return ui.box(
    {
      w: width,
      h: ROLL_HEIGHT,
      clip: true,
      direction: "row",
      align: "center",
    },
    [glyph(from, oldY), glyph(to, newY)],
  )
}

function rollingText(from, to, progress, direction) {
  const width = Math.max(from.length, to.length)
  const columns = []
  for (let place = width - 1; place >= 0; place--) {
    const oldChar = from[from.length - 1 - place] || ""
    const newChar = to[to.length - 1 - place] || ""
    if (oldChar === newChar) {
      if (oldChar) columns.push(glyphCell(oldChar))
    } else {
      columns.push(rollingColumn(oldChar, newChar, progress, direction))
    }
  }
  return columns
}

// Every formatted metric uses the same visual places: integer digits align
// from the right, while fractional digits and suffixes have separate columns.
// This keeps the units digit stable when another integer digit is added or
// removed, instead of pairing unrelated digits across a decimal point.
function metricParts(text) {
  if (typeof text !== "string") return undefined
  const match = text.match(/^(\d+)(?:\.(\d+))?(.*)$/)
  if (!match) return undefined
  return {
    integer: match[1],
    point: match[2] !== undefined,
    fraction: match[2] || "",
    suffix: match[3],
  }
}

function sameMetricShape(before, after) {
  return (
    before.integer.length === after.integer.length &&
    before.fraction.length === after.fraction.length &&
    before.point === after.point &&
    before.suffix === after.suffix
  )
}

// True when any formatted metric changes digit count, decimal point, fraction
// digits or suffix, i.e. when the capsule needs a horizontal layout push.
function metricShapeChanged(fromTexts, toTexts) {
  if (!fromTexts || !toTexts) return false
  const keys = new Set([...Object.keys(fromTexts), ...Object.keys(toTexts)])
  for (const key of keys) {
    const from = fromTexts[key]
    const to = toTexts[key]
    if (from === to) continue
    const before = metricParts(from)
    const after = metricParts(to)
    if (!before || !after || !sameMetricShape(before, after)) return true
  }
  return false
}

function easeInOutCubic(value) {
  return value < 0.5 ? 4 * value * value * value : 1 - Math.pow(-2 * value + 2, 3) / 2
}

function ringPercentage(rate, roll) {
  if (!roll || roll.layoutOnly || !(roll.progress < 1)) return rate
  const from = roll.from && roll.from["token-cache-rate"]
  const to = roll.to && roll.to["token-cache-rate"]
  if (from === undefined || to === undefined) return rate
  const start = parseFloat(from)
  const end = parseFloat(to)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return rate
  const clamp = (value) => Math.max(0, Math.min(100, value))
  const eased = easeInOutCubic(Math.max(0, Math.min(1, roll.progress)))
  return clamp(start) + (clamp(end) - clamp(start)) * eased
}

function animationProgress(before, after, progress) {
  const raw = Math.max(0, Math.min(1, progress))
  if (sameMetricShape(before, after)) {
    const eased = easeInOutCubic(raw)
    return { layout: eased, glyph: eased }
  }
  // Horizontal layout and vertical glyph roll use their own ease-in-out
  // curves, so each segment starts and ends at zero velocity. With
  // layoutSettleMs = 0 the layout phase spans the whole roll.
  if (raw < LAYOUT_PHASE) {
    return { layout: easeInOutCubic(raw / LAYOUT_PHASE), glyph: 0 }
  }
  const settle = 1 - LAYOUT_PHASE
  return {
    layout: 1,
    glyph: settle > 0 ? easeInOutCubic((raw - LAYOUT_PHASE) / settle) : 1,
  }
}

function rollingMetricText(from, to, progress, direction) {
  const raw = Math.max(0, Math.min(1, progress))
  const before = metricParts(from)
  const after = metricParts(to)
  if (!before || !after) {
    if (!VERTICAL_ROLL_ENABLED) return textCells(raw < LAYOUT_PHASE ? from : to)
    return rollingText(from, to, progress, direction)
  }

  const sameShape = sameMetricShape(before, after)
  if (!VERTICAL_ROLL_ENABLED) {
    // No vertical glyph motion: same-shape values show the new number as soon
    // as it is published; shape changes run one horizontal push to completion
    // and settle directly to the exact static value.
    if (sameShape) return textCells(to)
    if (raw >= LAYOUT_PHASE) return textCells(to)
  }

  const phases = animationProgress(before, after, progress)
  if (sameMetricShape(before, after)) {
    // No digit count changed: lock the whole value to one fixed-width clip.
    // The whole value uses one full-duration ease-in-out curve.
    return [rollingWholeText(from, to, easeInOutCubic(Math.max(0, Math.min(1, progress))), direction)]
  }

  const columns = []
  const push = (oldChar, newChar, vertical = true) => {
    if (oldChar === newChar) {
      if (oldChar) columns.push(glyphCell(oldChar))
    } else if (VERTICAL_ROLL_ENABLED) {
      columns.push(rollingColumn(oldChar, newChar, phases.glyph, direction, vertical, phases.layout))
    } else {
      columns.push(horizontalColumn(oldChar, newChar, phases.layout))
    }
  }

  // Right-align integer parts. Added/removed leading columns push the other
  // digits horizontally while they keep their units/tens/hundreds places.
  const integerWidth = Math.max(before.integer.length, after.integer.length)
  for (let place = integerWidth - 1; place >= 0; place--) {
    push(
      before.integer[before.integer.length - 1 - place] || "",
      after.integer[after.integer.length - 1 - place] || "",
    )
  }

  // The point never rolls vertically; only its width opens or closes.
  if (before.point || after.point) push(before.point ? "." : "", after.point ? "." : "", false)

  // Fractional digits extend to the right and never shift integer places.
  const fractionWidth = Math.max(before.fraction.length, after.fraction.length)
  for (let index = 0; index < fractionWidth; index++) {
    push(before.fraction[index] || "", after.fraction[index] || "")
  }

  const suffixWidth = Math.max(before.suffix.length, after.suffix.length)
  for (let index = 0; index < suffixWidth; index++) {
    push(before.suffix[index] || "", after.suffix[index] || "")
  }
  return columns
}

// Reserve a small safe gutter on both sides of every metric. Cell widths are
// approximate font advances and a real rendered glyph can be slightly wider,
// especially for wide suffixes like m/% and decimals. The gutter keeps that
// ink inside the metric's own layout slot instead of letting it cover the
// next metric while still avoiding any clipping of normal glyphs.
const METRIC_SAFETY = 3

function metricValue(key, text, roll) {
  const entry =
    roll && roll.from && roll.to && roll.from[key] !== undefined && roll.to[key] !== undefined
      ? roll.from[key] !== roll.to[key]
        ? roll.from[key]
        : undefined
      : undefined
  const rolling = entry !== undefined && roll.progress < 1
  let children
  let contentWidth
  if (rolling) {
    const fromText = roll.from[key]
    const toText = roll.to[key]
    const direction = roll.dir && roll.dir[key]
    const oldWidth = textWidth(fromText)
    const newWidth = textWidth(toText)
    const before = metricParts(fromText)
    const after = metricParts(toText)
    const raw = Math.max(0, Math.min(1, roll.progress))
    const layoutProgress = before && after
      ? animationProgress(before, after, raw).layout
      : !VERTICAL_ROLL_ENABLED
        ? raw < LAYOUT_PHASE
          ? easeInOutCubic(raw / LAYOUT_PHASE)
          : 1
        : raw
    contentWidth = oldWidth + (newWidth - oldWidth) * layoutProgress
    children = rollingMetricText(fromText, toText, roll.progress, direction)
  } else {
    contentWidth = textWidth(text)
    // Static values use the exact same explicit cells as animated values, so
    // settling never swaps font-measured text for approximate column widths.
    children = textCells(text)
  }
  const width = contentWidth + METRIC_SAFETY * 2
  return ui.row(
    { key, direction: "row", align: "center", justify: "center", gap: 0, w: width, h: ROLL_HEIGHT },
    children,
  )
}

function iconMetric(icon, text, key, roll, iconProps = {}) {
  return group([
    ui.icon(icon, { size: 12, color: "icon-base", hoverGroupColor: "icon-strong", ...iconProps }),
    metricValue(key, text, roll),
  ])
}

function tokenCapsule(data, roll, reveal, dark = false) {
  if (!data || !data.summary) return null
  const summary = data.summary
  if (!summary.total) return null

  const tokens = summary.tokens
  const performance = data.performance || {}
  const speed = performance.tps
  const hasSpeed = typeof speed === "number" && Number.isFinite(speed)
  const rate = Math.max(0, Math.min(100, summary.cacheRate * 100))
  const inputText = compact(tokens.input)
  const outputText = compact(tokens.output + tokens.reasoning)
  const cacheReadText = compact(tokens.cache.read)
  const rateText = `${rate.toFixed(1)}%`
  const speedText = hasSpeed ? formatSpeed(speed) : undefined

  const capsule = ui.frame(dark ? CAPSULE_PROPS_DARK : CAPSULE_PROPS_LIGHT, [
    group([
      iconMetric("oc-token-stat:input", inputText, "token-input", roll),
      iconMetric("oc-token-stat:output", outputText, "token-output", roll),
    ], 10),
    group([
      ui.progressCircle({
        percentage: ringPercentage(rate, roll),
        size: 14,
        strokeWidth: 2.4,
        track: "border-weak",
        progress: "icon-base",
      }),
      metricValue("token-cache-read", cacheReadText, roll),
      metricValue("token-cache-rate", rateText, roll),
    ], 6),
    ...(hasSpeed
      ? [
          group([
            ui.icon("oc-token-stat:speed", {
              size: 12,
              color: "status-warning",
            }),
            metricValue("token-speed", speedText, roll),
          ]),
        ]
      : []),
  ])

  // The host composer dock adds mb(8); the extra 2pt here makes the gap below
  // the capsule match the host's fixed 10pt gap above it.
  const rootProps = { direction: "row", w: "full", justify: "start", align: "center", mb: 2 }
  if (typeof reveal === "number" && reveal < 1) {
    const progress = Math.max(0, reveal)
    // Fade in while sliding right from 18px left to the final position. The
    // layout slot and height stay fixed so first appearance never shifts the
    // rows below.
    return ui.row(rootProps, [
      ui.box(
        {
          direction: "row",
          w: "full",
          justify: "start",
          align: "center",
          opacity: progress,
          offset: { x: -REVEAL_SLIDE_PX * (1 - progress), y: 0 },
        },
        [capsule],
      ),
    ])
  }
  return ui.row(rootProps, [capsule])
}

module.exports = {
  tokenCapsule,
  compact,
  formatSpeed,
  displayedNumber,
  ringPercentage,
  metricShapeChanged,
  TIMING,
}
