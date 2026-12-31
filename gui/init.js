// OpenCode Desktop window half for oc-token-stat.
//
// No Node/Bun/filesystem/DOM APIs are used here. Session-tree data is read
// over the v2 HTTP API through Server.RequestAsync, events arrive through
// Server.OnEvent, and all scheduling uses the host task clock (task.delay /
// task.cancel / task.spawn). Aggregation and historical throughput mirror
// core/usage.js and core/performance.js; the live estimate is a small local
// delta tracker. capsule.js is the pure @opencode/ui view.
const plugin = require("@opencode/plugin")
const { tokenCapsule, compact, formatSpeed, displayedNumber, metricShapeChanged, TIMING } = require("./capsule.js")

// ---------------------------------------------------------------------------
// Aggregation (mirrors core/usage.js + core/performance.js)
// ---------------------------------------------------------------------------
const safe = (n) => (n !== undefined && Number.isFinite(n) ? Math.max(0, n) : 0)
const record = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const nonEmpty = (value) => typeof value === "string" && value.length > 0
const finite = (value) => typeof value === "number" && Number.isFinite(value)
const HISTORICAL_MIN_SPAN_MS = 100

function normalize(tokens) {
  return {
    input: safe(tokens && tokens.input),
    output: safe(tokens && tokens.output),
    reasoning: safe(tokens && tokens.reasoning),
    cache: { read: safe(tokens && tokens.cache && tokens.cache.read), write: safe(tokens && tokens.cache && tokens.cache.write) },
  }
}

const incoming = (t) => t.input + t.cache.read + t.cache.write
const total = (t) => incoming(t) + t.output + t.reasoning

function summarize(messages) {
  const tokens = normalize()
  for (const message of messages) {
    if (message.type !== "assistant" && message.type !== "compaction") continue
    const t = normalize(message.tokens)
    tokens.input += t.input
    tokens.output += t.output
    tokens.reasoning += t.reasoning
    tokens.cache.read += t.cache.read
    tokens.cache.write += t.cache.write
  }
  const prompt = incoming(tokens)
  return { tokens, total: total(tokens), cacheRate: prompt > 0 ? tokens.cache.read / prompt : 0 }
}

function reasoningVisibility(native) {
  if (!record(native)) return undefined
  if (nonEmpty(native.reasoningEncryptedContent) || nonEmpty(native.redactedData)) return "summary"
  const details = native.reasoningDetails
  if (Array.isArray(details)) {
    const types = details.flatMap((detail) => (record(detail) && typeof detail.type === "string" ? [detail.type] : []))
    if (types.some((type) => type === "reasoning.text" || type === "text")) return "full"
    if (types.length > 0 && types.every((type) => ["reasoning.summary", "summary", "reasoning.encrypted", "encrypted"].includes(type))) return "summary"
  }
  if (native.reasoningSummary === true) return "summary"
  if (nonEmpty(native.thoughtSignature) || nonEmpty(native.interactionSignature)) return "summary"
  if (typeof native.reasoningField === "string") return /summary/i.test(native.reasoningField) ? "summary" : "full"
  if (nonEmpty(native.signature)) return "full"
  return undefined
}

function visibleReasoning(message) {
  if (message.reasoning && typeof message.reasoning.any === "boolean") return message.reasoning
  let any = false
  for (const part of message.content || []) {
    if (part.type !== "reasoning" || !part.text) continue
    any = true
    if (reasoningVisibility(part.native) === "full") return { any, full: true }
  }
  return { any, full: false }
}

// Only retain fields used below: message parts (tool output, base64
// screenshots, etc.) can be tens of MB and previously caused the plugin VM to
// be reaped during incremental refreshes.
function compactMessage(message) {
  const time = message.time || {}
  const copy = {
    id: message.id,
    type: message.type,
    tokens: normalize(message.tokens),
    time: {
      created: finite(time.created) ? time.created : undefined,
      firstToken: finite(time.firstToken) ? time.firstToken : undefined,
      streamed: finite(time.streamed) ? time.streamed : undefined,
      completed: finite(time.completed) ? time.completed : undefined,
    },
  }
  const reasoning = visibleReasoning(message)
  if (reasoning.any) copy.reasoning = reasoning
  return copy
}

function nativeFirst(message) {
  const time = message.time
  if (!finite(time && time.created) || !finite(time.firstToken) || time.firstToken < time.created) return undefined
  if (finite(time.streamed) && time.firstToken > time.streamed) return undefined
  if (finite(time.completed) && time.firstToken > time.completed) return undefined
  return time.firstToken
}

function historicalTps(messages) {
  let output = 0
  let duration = 0
  for (const message of messages) {
    if (message.type !== "assistant") continue
    const time = message.time || {}
    const first = nativeFirst(message)
    const tokens = normalize(message.tokens)
    const generated = tokens.output + tokens.reasoning
    if (generated > 0 && finite(time.created) && finite(time.streamed) && (!finite(time.completed) || time.completed >= time.streamed)) {
      const requestSpan = time.streamed - time.created
      if (finite(requestSpan) && requestSpan >= HISTORICAL_MIN_SPAN_MS) {
        const reasoning = visibleReasoning(message)
        const hiddenReasoning = !reasoning.full && (reasoning.any || tokens.reasoning > 0)
        const deliverySpan = first === undefined ? 0 : time.streamed - first
        const useDelivery = !hiddenReasoning && deliverySpan >= HISTORICAL_MIN_SPAN_MS
        output += generated
        duration += useDelivery ? deliverySpan : requestSpan
      }
    }
  }
  return duration > 0 ? output / (duration / 1_000) : undefined
}

// ---------------------------------------------------------------------------
// Host task clock + timer cleanup
// ---------------------------------------------------------------------------
const spawn = (fn) => task.spawn(fn)

function reportError(error) {
  if (typeof console !== "undefined" && console && typeof console.error === "function") console.error("[oc-token-stat]", error)
}

// task.delay / task.cancel are the only timers available to GUI plugins.
const setTimer = (fn, ms) =>
  task.delay(ms / 1_000, () => {
    try {
      fn()
    } catch (error) {
      reportError(error)
    }
  })
const clearTimer = (handle) => {
  if (handle === undefined) return
  try {
    task.cancel(handle)
  } catch (error) {
    reportError(error)
  }
}

// ---------------------------------------------------------------------------
// Live streaming TPS (small delta tracker)
// ---------------------------------------------------------------------------
const LIVE_WINDOW_MS = 2_000
const LIVE_MIN_SPAN_MS = 500
const LIVE_MIN_BYTES = 80
const LIVE_BYTES_PER_TOKEN = 4
const FINISH_EVENTS = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.idle"]
const DELTA_EVENTS = ["session.text.delta", "session.reasoning.delta", "session.tool.input.delta"]

function byteLength(text) {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0)
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

class LiveTpsTracker {
  constructor(publish, now = () => Date.now()) {
    this.publish = publish; this.now = now; this.steps = new Map(); this.disposed = false
  }
  emit(sessionID) { if (!this.disposed) this.publish(sessionID) }
  clear(step) { step.samples = []; step.tps = undefined; step.expiresAt = undefined }
  dispose() { this.disposed = true; clearTimer(this.timer); this.timer = undefined; this.steps.clear() }
  stop(step, boundary) {
    const live = step.tps !== undefined
    if (boundary === undefined) step.finished = true
    else if (boundary !== false) step.boundary = finite(boundary) ? boundary : undefined
    this.clear(step); if (live) this.emit(step.sessionID)
  }
  each(sessionID, fn) { for (const step of this.steps.values()) if (step.sessionID === sessionID) fn(step) }
  schedule() {
    clearTimer(this.timer); this.timer = undefined
    if (this.disposed) return
    const now = this.now(); let next = Infinity
    for (const step of this.steps.values()) if (step.expiresAt !== undefined) next = Math.min(next, step.expiresAt - now)
    if (!Number.isFinite(next)) return
    this.timer = setTimer(() => {
      this.timer = undefined; const current = this.now()
      for (const step of this.steps.values()) if (step.expiresAt !== undefined && step.expiresAt <= current) this.stop(step, false)
      this.schedule()
    }, Math.max(0, next))
  }
  record(step, time, bytes) {
    const last = step.samples[step.samples.length - 1]
    if (last && time - last.time >= LIVE_WINDOW_MS) this.clear(step)
    if (step.boundary !== undefined && time < step.boundary) return
    step.samples.push({ time, bytes })
    while (step.samples.length > 2 && step.samples[1].time <= time - LIVE_WINDOW_MS) step.samples.shift()
    let moved = 0
    for (let index = 1; index < step.samples.length; index++) moved += step.samples[index].bytes
    const span = time - step.samples[0].time
    if (moved < LIVE_MIN_BYTES || span < LIVE_MIN_SPAN_MS) return
    step.tps = moved / LIVE_BYTES_PER_TOKEN / (span / 1_000)
    step.expiresAt = this.now() + LIVE_WINDOW_MS
  }
  handle(event) {
    if (this.disposed) return
    const type = event.type || ""
    const data = event.data || {}
    const created = event.created
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : event.sessionID
    if (type === "server.connected") {
      for (const step of this.steps.values()) this.stop(step, false)
      return this.schedule()
    }
    if (!sessionID) return
    if (type === "session.deleted") {
      for (const [key, step] of this.steps) if (step.sessionID === sessionID) {
        const live = step.tps !== undefined
        this.steps.delete(key); if (live) this.emit(sessionID)
      }
      return this.schedule()
    }
    const status = data.status && data.status.type
    if (FINISH_EVENTS.includes(type) || (type === "session.status" && status === "idle")) {
      this.each(sessionID, (step) => {
        if (finite(created) && created < step.latest) return
        if (finite(created)) step.latest = Math.max(step.latest, created)
        this.stop(step, undefined)
      })
      return this.schedule()
    }
    if (type === "session.execution.started" || (type === "session.status" && ["busy", "retry"].includes(String(status)))) {
      this.each(sessionID, (step) => {
        if (finite(created) && created < step.latest) return
        if (finite(created)) step.latest = Math.max(step.latest, created)
        step.finished = false; if (status === "retry") this.stop(step, created)
      })
      return this.schedule()
    }
    const messageID =
      typeof data.assistantMessageID === "string" ? data.assistantMessageID :
      typeof data.messageID === "string" ? data.messageID : undefined
    if (!messageID) return
    const key = `${sessionID}\0${messageID}`
    if (type === "session.step.started") {
      const started = finite(data.started) ? data.started : created
      if (!finite(started)) return
      const previous = this.steps.get(key)
      if (previous && started <= previous.started) return
      if ([...this.steps.values()].some((step) => step.sessionID === sessionID && step.started > started)) return
      for (const other of [...this.steps.values()]) if (other.sessionID === sessionID && other !== previous) this.stop(other, undefined)
      if (previous) this.stop(previous, undefined)
      this.steps.set(key, {
        sessionID, messageID, started, latest: Math.max(started, finite(created) ? created : started),
        samples: [], events: new Set(), finished: false, skipReasoning: false, tps: undefined, expiresAt: undefined,
      })
      return this.schedule()
    }
    const step = this.steps.get(key)
    if (!step) return
    if (type === "session.step.ended" || type === "session.step.failed") {
      if (finite(created) && created < step.latest) return
      if (finite(created)) step.latest = created
      this.stop(step, undefined); return this.schedule()
    }
    if (type === "session.reasoning.started") {
      if ((finite(created) && created < step.started) || step.finished) return
      step.skipReasoning = reasoningVisibility(data.native) === "summary"
      if (finite(created)) step.latest = Math.max(step.latest, created)
      return
    }
    if (type === "session.step.first-token" || type === "session.step.streamed") {
      if (finite(created) && created >= step.started) step.latest = Math.max(step.latest, created)
      return
    }
    if (type === "session.retry.scheduled" || (type.startsWith("session.tool.") && type !== "session.tool.input.delta")) {
      if (finite(created) && created < step.latest) return
      if (type === "session.retry.scheduled") step.finished = false
      if (finite(created)) step.latest = Math.max(step.latest, created)
      if (!type.startsWith("session.tool.input.")) this.stop(step, created)
      return this.schedule()
    }
    if (!DELTA_EVENTS.includes(type)) return
    if (typeof data.delta !== "string" || !data.delta || !finite(created) || created < step.started) return
    if ((step.last !== undefined && created < step.last) || step.finished) return
    if (event.id && step.events.has(event.id)) return
    if (event.id) step.events.add(event.id)
    step.latest = step.last = created
    const bytes = type === "session.reasoning.delta" && step.skipReasoning ? 0 : byteLength(data.delta)
    if (bytes > 0) this.record(step, created, bytes)
    this.schedule(); this.emit(sessionID)
  }
  liveTps(sessionIDs) {
    const sessions = sessionIDs instanceof Set ? sessionIDs : new Set(sessionIDs || [])
    const now = this.now()
    let weighted = 0
    let duration = 0
    for (const step of this.steps.values()) {
      if (!sessions.has(step.sessionID) || step.finished || step.tps === undefined || step.expiresAt <= now) continue
      const span = step.samples.length > 1 ? step.samples[step.samples.length - 1].time - step.samples[0].time : 0
      weighted += step.tps * span
      duration += span
    }
    return duration > 0 ? weighted / duration : undefined
  }
}

// ---------------------------------------------------------------------------
// HTTP source (mirrors services/source.js)
// ---------------------------------------------------------------------------
function query(params) {
  const parts = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  return parts.length ? `?${parts.join("&")}` : ""
}

async function readBody(res) {
  if (!res || !res.ok) throw new Error(typeof (res && res.error) === "string" ? res.error : "Request failed")
  let value = typeof res.json === "function" ? res.json() : res.json
  if (value === undefined) value = res.data
  value = await value
  return typeof value === "string" ? JSON.parse(value) : value
}

function pageOf(body, key) {
  const data = Array.isArray(body) ? body : (body && [body[key], body.data, body.items].find(Array.isArray))
  if (!Array.isArray(data)) throw new Error("Invalid page response")
  let cursor = body && !Array.isArray(body) ? body.cursor : undefined
  if (cursor && typeof cursor === "object") cursor = cursor.next
  if (typeof cursor !== "string" || !cursor) {
    const alt = body && !Array.isArray(body) ? (body.nextCursor ?? body.next_cursor ?? body.next) : undefined
    cursor = typeof alt === "string" && alt ? alt : undefined
  }
  return { data, cursor: { next: cursor || null } }
}

function unwrapSession(body, fallbackID) {
  let raw = body
  if (raw && typeof raw === "object") {
    if (raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)) raw = raw.data
    else if (raw.session && typeof raw.session === "object" && !Array.isArray(raw.session)) raw = raw.session
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid session response")
  return Object.assign({}, raw, {
    id: nonEmpty(raw.id) ? raw.id : fallbackID,
    parentID: raw.parentID !== undefined ? raw.parentID : raw.parentId,
  })
}

const MESSAGE_PAGE_LIMIT = 50

function createHttpSource(Server) {
  return {
    async session(sessionID) {
      const body = await readBody(await Server.RequestAsync("GET", `/api/session/${encodeURIComponent(sessionID)}`))
      return unwrapSession(body, sessionID)
    },
    async children(parentID, cursor) {
      const params = cursor ? { cursor } : { parentID, order: "asc", limit: 100 }
      const body = await readBody(await Server.RequestAsync("GET", `/api/session${query(params)}`))
      const page = pageOf(body, "sessions")
      return {
        data: page.data.filter((child) => {
          if (!child || typeof child !== "object") return false
          const parent = child.parentID !== undefined ? child.parentID : child.parentId
          return parent === undefined || parent === parentID
        }),
        cursor: page.cursor,
      }
    },
    async messages(sessionID, cursor) {
      const params = cursor ? { cursor } : { order: "asc", limit: MESSAGE_PAGE_LIMIT }
      const body = await readBody(await Server.RequestAsync("GET", `/api/session/${encodeURIComponent(sessionID)}/message${query(params)}`))
      return pageOf(body, "messages")
    },
  }
}

async function pagesVisit(read, visit) {
  const seen = new Set()
  let cursor
  do {
    const page = await read(cursor)
    if (!page || !Array.isArray(page.data)) throw new Error("Invalid page response")
    for (const item of page.data) visit(item)
    cursor = page.cursor && page.cursor.next ? page.cursor.next : undefined
    if (cursor && seen.has(cursor)) throw new Error("Repeated pagination cursor")
    if (cursor) seen.add(cursor)
  } while (cursor)
}

async function pages(read) {
  const result = []
  await pagesVisit(read, (item) => result.push(item))
  return result
}

async function loadSnapshot(source, sessionID, previous, changed) {
  const viewed = await source.session(sessionID)
  let root = viewed
  const ancestors = new Set()
  while (root.parentID) {
    if (ancestors.has(root.id)) throw new Error("Cyclic session ancestry")
    ancestors.add(root.id)
    root = await source.session(root.parentID)
  }
  const sessions = new Map([[root.id, root]])
  const messages = new Map()
  const cache = previous && previous.rootID === root.id && previous.viewedID === viewed.id && changed ? previous.messages : undefined
  let frontier = [root]
  while (frontier.length) {
    const next = []
    const results = await Promise.all(frontier.map(async (session) => {
      const reused = !changed || !changed.has(session.id) ? cache && cache.get(session.id) : undefined
      const children = await pages((cursor) => source.children(session.id, cursor))
      if (reused) return { session, children, history: reused }
      const history = new Map()
      await pagesVisit((cursor) => source.messages(session.id, cursor), (message) => {
        if (message && typeof message === "object") history.set(message.id, compactMessage(message))
      })
      return { session, children, history }
    }))
    for (const { session, children, history } of results) {
      messages.set(session.id, history)
      for (const child of children) {
        if (child.parentID !== session.id) throw new Error("Unexpected child session")
        if (!sessions.has(child.id)) { sessions.set(child.id, child); next.push(child) }
      }
    }
    frontier = next
  }
  if (!sessions.has(viewed.id)) throw new Error("Session tree changed during refresh")
  sessions.set(viewed.id, viewed)
  return { rootID: root.id, viewedID: viewed.id, sessions, messages }
}

function* uniqueMessages(snapshot) {
  const seen = new Set()
  for (const [sessionID, messages] of snapshot.messages) {
    const session = snapshot.sessions.get(sessionID)
    for (const message of messages.values()) {
      if (session && session.fork && /_\d+$/.test(message.id)) continue
      if (seen.has(message.id)) continue
      seen.add(message.id)
      yield message
    }
  }
}

// ---------------------------------------------------------------------------
// Refresh controller + single presentation scheduler
// ---------------------------------------------------------------------------
// Post-initial states publish with a leading-edge 200ms throttle: an update
// after an idle period lands immediately, while updates arriving inside the
// cadence share one timer for the remaining time. Mid-roll publishes still
// queue behind the active layout roll and chain from its target. The first
// ready state still lands at once.
const PRESENTATION_CADENCE_MS = 200

// Consolidated by event family: 18 Server.OnEvent hooks cover
// tree/usage/compaction/execution/step/revert/stream/tool events.
const SUBSCRIPTIONS = [
  "session.created", "session.deleted", "session.moved", "session.forked", "session.updated",
  "session.usage.recorded", "session.usage.updated", "session.compaction.", "session.revert.",
  "session.execution.", "session.step.", "session.idle", "session.status", "session.reasoning.",
  "session.retry.scheduled", "session.text.delta", "session.tool.", "server.connected",
]
const GLOBAL_EVENTS = new Set(["server.connected", "location.shutdown", "global.disposed"])
const REFRESH_EVENTS = new Set([
  "session.created", "session.deleted", "session.moved", "session.forked", "session.updated",
  "session.usage.recorded", "session.usage.updated", "session.compaction.ended", "session.compaction.failed",
  "session.step.ended", "session.step.failed", "session.execution.succeeded", "session.execution.failed",
  "session.execution.interrupted", "session.idle", "session.revert.committed", "session.revert.staged", "session.revert.cleared",
])

function eventSessionID(event) {
  const data = event.data || {}
  return [data.sessionID, data.sessionId, event.sessionID, event.sessionId].find((v) => nonEmpty(v))
}

function normalizeEvent(subscribedType, raw) {
  const event = raw && typeof raw === "object" ? raw : {}
  const type = typeof event.type === "string" && event.type.length > 0 ? event.type : subscribedType
  const data = event.data && typeof event.data === "object" ? event.data : event
  const created = finite(event.created) ? event.created :
    finite(data.created) ? data.created :
    finite(data.eventCreated) ? data.eventCreated :
    finite(data.time) ? data.time : Date.now()
  const id = typeof event.id === "string" ? event.id : typeof data.id === "string" ? data.id : undefined
  return Object.assign({}, event, { type, data, created, ...(id === undefined ? {} : { id }) })
}

class UsageController {
  // delay is the coalescing window after an event before a refresh starts.
  constructor(source, publish, delay = 40, retryDelay = 3_000, tracker) {
    this.source = source; this.publish = publish; this.delay = delay; this.retryDelay = retryDelay; this.tracker = tracker
    this.initialPublished = this.request = this.pending = this.disposed = false
    this.presentationTimer = this.pendingState = this.historical = this.snapshot = this.sessionID = undefined
    this.state = { status: "loading" }; this.generation = 0; this.timer = this.retry = undefined
    this.lastPublishedAt = 0
    this.sessions = new Set(); this.changed = new Set(); this.fullScan = true
  }
  select(sessionID) {
    if (this.disposed || sessionID === this.sessionID) return
    this.generation++; this.request = false
    clearTimer(this.timer); clearTimer(this.retry); clearTimer(this.presentationTimer)
    this.timer = this.retry = this.presentationTimer = undefined
    this.pendingState = this.snapshot = this.historical = undefined
    this.initialPublished = false; this.pending = false; this.fullScan = true
    this.lastPublishedAt = 0
    this.sessions.clear(); this.changed.clear()
    this.sessionID = sessionID; this.state = { status: "loading" }
    if (sessionID) this.schedule(false)
  }
  refresh() { this.schedule(true) }
  dispose() {
    if (this.disposed) return
    this.disposed = true; this.generation++
    clearTimer(this.timer); clearTimer(this.retry); clearTimer(this.presentationTimer)
    this.timer = this.retry = this.presentationTimer = undefined
    this.pendingState = undefined; this.pending = false
    this.changed.clear(); this.sessions.clear()
  }
  schedule(full) {
    if (this.disposed || !this.sessionID) return
    if (full) this.fullScan = true
    clearTimer(this.retry); this.retry = undefined
    if (this.request) { this.pending = true; return }
    if (this.timer !== undefined) return
    this.timer = setTimer(() => { this.timer = undefined; spawn(() => this.run()) }, this.delay)
  }
  publishState(state) { this.state = state; this.publish(state) }
  present(state) {
    if (this.disposed) return
    const next = Object.assign({}, state, { sessionID: this.sessionID })
    if (!this.initialPublished) {
      if (next.status === "ready") this.initialPublished = true
      this.lastPublishedAt = Date.now()
      this.publishState(next)
      return
    }
    this.pendingState = next
    if (this.presentationTimer !== undefined) return
    const elapsed = Date.now() - this.lastPublishedAt
    if (elapsed >= PRESENTATION_CADENCE_MS) {
      const pending = this.pendingState
      this.pendingState = undefined
      this.lastPublishedAt = Date.now()
      this.publishState(pending)
      return
    }
    this.presentationTimer = setTimer(() => {
      this.presentationTimer = undefined
      const pending = this.pendingState
      this.pendingState = undefined
      if (this.disposed || !pending) return
      this.lastPublishedAt = Date.now()
      this.publishState(pending)
    }, Math.max(0, PRESENTATION_CADENCE_MS - elapsed))
  }
  currentPerformance() {
    const live = this.tracker ? this.tracker.liveTps(this.sessions) : undefined
    if (finite(live)) return { tps: live, tpsEstimated: true }
    if (finite(this.historical)) return { tps: this.historical }
    return {}
  }
  performanceChanged(sessionID) {
    if (this.disposed || !this.sessionID) return
    const base = this.pendingState || this.state
    if (!base || !base.summary) return
    if (sessionID !== this.sessionID && !this.sessions.has(sessionID)) return
    this.present(Object.assign({}, base, { performance: this.currentPerformance() }))
  }
  handle(event) {
    if (this.disposed) return
    const type = event.type
    const data = event.data || {}
    if (GLOBAL_EVENTS.has(type)) {
      this.fullScan = true
      this.refresh()
      return
    }
    if (!REFRESH_EVENTS.has(type)) return
    const sessionID = eventSessionID(event)
    if (type === "session.created") {
      const parentID = typeof data.parentID === "string" ? data.parentID : typeof data.parentId === "string" ? data.parentId : undefined
      if (sessionID && parentID && (this.sessions.has(parentID) || parentID === this.sessionID)) {
        this.sessions.add(sessionID)
        this.schedule(false)
      } else if (sessionID === this.sessionID) this.schedule(false)
      return
    }
    if (!sessionID) {
      this.refresh()
      return
    }
    if (sessionID !== this.sessionID && !this.sessions.has(sessionID)) return
    if (type === "session.deleted") this.sessions.delete(sessionID)
    this.changed.add(sessionID)
    this.schedule(type === "session.moved")
  }
  async run() {
    if (this.disposed || !this.sessionID || this.request) return
    const generation = this.generation
    const sessionID = this.sessionID
    this.request = true
    const full = this.fullScan
    const changed = new Set(this.changed)
    this.fullScan = false
    this.changed.clear()
    try {
      const snapshot = await loadSnapshot(this.source, sessionID, full ? undefined : this.snapshot, full ? undefined : changed)
      if (this.disposed || generation !== this.generation) return
      this.snapshot = snapshot
      const messages = [...uniqueMessages(snapshot)]
      this.sessions = new Set(snapshot.sessions.keys())
      const summary = summarize(messages)
      const tps = historicalTps(messages)
      this.historical = finite(tps) ? tps : undefined
      this.present({ status: "ready", summary, performance: this.currentPerformance() })
    } catch (error) {
      if (this.disposed || generation !== this.generation) return
      this.fullScan = true
      const base = this.pendingState || this.state
      this.present(Object.assign({}, base, { status: base.summary ? "stale" : "unavailable" }))
      this.retry = setTimer(() => {
        this.retry = undefined
        this.schedule(false)
      }, this.retryDelay)
    } finally {
      if (generation === this.generation && !this.disposed) {
        this.request = false
        if (this.pending) {
          this.pending = false
          this.schedule(false)
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Window half
// ---------------------------------------------------------------------------
module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  let Theme
  try {
    Theme = typeof ctx.GetService === "function" ? ctx.GetService("Theme") : undefined
  } catch (error) {
    Theme = undefined
  }
  const themeIsDark = () => {
    try {
      if (!Theme) return false
      if (typeof Theme.IsDark === "function") return Boolean(Theme.IsDark())
      return typeof Theme.isDark === "boolean" ? Theme.isDark : false
    } catch (error) {
      return false
    }
  }
  const changed = ctx.CreateSignal()
  const source = createHttpSource(Server)
  let state = { status: "loading" }

  // Only shape-changing updates animate: the numbers push horizontally for
  // 200ms (10 frames at 20ms) with added digits fading/sliding in as their
  // slot opens. Same-shape updates snap immediately and the ring stays static.
  // ROLL_ENABLED = false disables the horizontal push as well.
  const ROLL_ENABLED = true
  const ROLL_INTERVAL_MS = 20
  const LAYOUT_ROLL_MS = TIMING.layoutPushMs + TIMING.layoutSettleMs
  const LAYOUT_ROLL_STEPS = Math.max(1, Math.round(LAYOUT_ROLL_MS / ROLL_INTERVAL_MS))
  // First appearance of the capsule in a session: fade in while sliding right
  // from 18px left over 1s, keeping final height and block size fixed. Driven
  // by the host frame clock (task.wait), not fixed timers.
  const REVEAL_ENABLED = true
  const REVEAL_DURATION_MS = 1000
  const METRIC_KEYS = ["token-input", "token-output", "token-cache-read", "token-cache-rate", "token-speed"]
  let roll = null
  let rollTimer
  let rollGeneration = 0
  let queuedState = null
  let reveal = null
  let revealGeneration = 0
  let reducedMotion = false
  let activeSlotSession

  const metricTexts = (data) => {
    const summary = data && data.summary
    if (!summary) return undefined
    const tokens = summary.tokens
    const speed = ((data && data.performance) || {}).tps
    const rate = Math.max(0, Math.min(100, summary.cacheRate * 100))
    return {
      "token-input": compact(tokens.input),
      "token-output": compact(tokens.output + tokens.reasoning),
      "token-cache-read": compact(tokens.cache.read),
      "token-cache-rate": `${rate.toFixed(1)}%`,
      "token-speed": finite(speed) ? formatSpeed(speed) : "",
    }
  }
  const cancelRoll = () => {
    rollGeneration++
    roll = null
    queuedState = null
    if (rollTimer !== undefined) {
      clearTimer(rollTimer)
      rollTimer = undefined
    }
  }
  const cancelReveal = () => {
    revealGeneration++
    reveal = null
  }
  const easeOutCubic = (value) => 1 - Math.pow(1 - value, 3)
  const startReveal = (next) => {
    revealGeneration++
    const generation = revealGeneration
    state = next
    reveal = { progress: 0 }
    changed.Fire()
    const started = Date.now()
    spawn(async () => {
      while (generation === revealGeneration) {
        await task.wait()
        if (generation !== revealGeneration) return
        const linear = Math.min(1, (Date.now() - started) / REVEAL_DURATION_MS)
        if (linear >= 1) {
          reveal = null
          changed.Fire()
          return
        }
        reveal = { progress: easeOutCubic(linear) }
        changed.Fire()
      }
    })
  }
  const startRoll = (next, fromTexts, toTexts) => {
    rollGeneration++
    const generation = rollGeneration
    if (rollTimer !== undefined) {
      clearTimer(rollTimer)
      rollTimer = undefined
    }
    const from = {}
    const to = {}
    const dir = {}
    for (const key of METRIC_KEYS) {
      if (fromTexts[key] === toTexts[key]) continue
      from[key] = fromTexts[key]
      to[key] = toTexts[key]
      const before = displayedNumber(fromTexts[key])
      const after = displayedNumber(toTexts[key])
      dir[key] = after > before ? "up" : after < before ? "down" : toTexts[key] > fromTexts[key] ? "up" : "down"
    }
    state = next
    if (!Object.keys(from).length) {
      roll = null
      queuedState = null
      changed.Fire()
      return
    }
    roll = { from, to, dir, progress: 0, layoutOnly: true }
    changed.Fire()
    let step = 0
    const tick = () => {
      rollTimer = undefined
      if (generation !== rollGeneration) return
      step++
      if (step >= LAYOUT_ROLL_STEPS) {
        roll = null
        const queued = queuedState
        queuedState = null
        if (queued) {
          const currentTexts = metricTexts(state)
          const queuedTexts = metricTexts(queued)
          if (currentTexts && queuedTexts && metricShapeChanged(currentTexts, queuedTexts)) {
            startRoll(queued, currentTexts, queuedTexts)
            return
          }
          state = queued
        }
        changed.Fire()
        return
      }
      roll = { from, to, dir, progress: step / LAYOUT_ROLL_STEPS, layoutOnly: true }
      changed.Fire()
      rollTimer = setTimer(tick, ROLL_INTERVAL_MS)
    }
    rollTimer = setTimer(tick, ROLL_INTERVAL_MS)
  }
  const publish = (next) => {
    const previous = state
    const previousTexts = metricTexts(previous)
    const nextVisible = Boolean(next && next.summary && next.summary.total > 0)
    if (!nextVisible) {
      cancelRoll()
      cancelReveal()
      state = next
      changed.Fire()
      return
    }
    const previousVisible = Boolean(
      previous && previous.sessionID === next.sessionID &&
      activeSlotSession === next.sessionID &&
      previous.summary && previous.summary.total > 0,
    )
    if (!previousVisible && REVEAL_ENABLED && !reducedMotion) {
      cancelRoll()
      startReveal(next)
      return
    }
    if (!ROLL_ENABLED) {
      cancelRoll()
      state = next
      changed.Fire()
      return
    }
    const canRoll =
      next.status === "ready" && next.summary &&
      previous && previous.status === "ready" && previous.summary && previous.sessionID === next.sessionID
    const toTexts = metricTexts(next)
    const sameTexts = previousTexts && toTexts && METRIC_KEYS.every((key) => previousTexts[key] === toTexts[key])
    if (!canRoll || !previousTexts || !toTexts) {
      cancelRoll()
      state = next
      changed.Fire()
      return
    }
    if (roll) {
      // `state` is the active roll's target. Never snap an in-flight roll to
      // its target or restart from that target (which would jump mid-glyph).
      // Identical targets keep the current roll; changed targets are queued
      // and chained from the completed target without a gap.
      if (sameTexts) {
        queuedState = null
        state = next
        changed.Fire()
      } else {
        queuedState = next
      }
      return
    }
    if (sameTexts) {
      state = next
      changed.Fire()
      return
    }
    const fromTexts = {}
    for (const key of METRIC_KEYS) fromTexts[key] = previousTexts[key]
    if (!metricShapeChanged(fromTexts, toTexts)) {
      state = next
      changed.Fire()
      return
    }
    startRoll(next, fromTexts, toTexts)
  }

  let controller
  const tracker = new LiveTpsTracker((sessionID) => {
    if (controller) controller.performanceChanged(sessionID)
  })
  controller = new UsageController(source, (next) => publish(next), 40, 3_000, tracker)

  const listen = (type) => {
    const signal = Server.OnEvent(type, { allServers: true })
    if (signal && typeof signal.Connect === "function") {
      signal.Connect((event) => {
        try {
          const normalized = normalizeEvent(type, event)
          tracker.handle(normalized)
          controller.handle(normalized)
        } catch (error) {
          reportError(error)
        }
      })
    }
  }
  for (const type of SUBSCRIPTIONS) listen(type)
  if (Server.Connected && typeof Server.Connected.Connect === "function") {
    Server.Connected.Connect((connected) => {
      if (!connected) return
      try {
        const event = normalizeEvent("server.connected", { type: "server.connected" })
        tracker.handle(event)
        controller.handle(event)
      } catch (error) {
        reportError(error)
      }
    })
  }
  if (Theme && Theme.Changed && typeof Theme.Changed.Connect === "function") {
    try {
      Theme.Changed.Connect(() => changed.Fire())
    } catch (error) {
      reportError(error)
    }
  }
  if (ctx.Disposing && typeof ctx.Disposing.Connect === "function") {
    ctx.Disposing.Connect(() => {
      cancelRoll()
      cancelReveal()
      controller.dispose()
      tracker.dispose()
    })
  }
  ctx.AddSlot({
    id: "token-capsule",
    at: "composer.before",
    render(view, props) {
      reducedMotion = Boolean(view && view.reducedMotion)
      if (reducedMotion && reveal) cancelReveal()
      const sessionID = props && typeof props.sessionId === "string" ? props.sessionId : undefined
      if (sessionID !== activeSlotSession) {
        activeSlotSession = sessionID
        cancelRoll()
        cancelReveal()
        state = { status: "loading" }
      }
      controller.select(sessionID)
      const isDark = themeIsDark()
      const version = `${sessionID || ""}:${reducedMotion ? "rm" : ""}:${isDark ? "dark" : "light"}:${changed.Version()}`
      const data = state
      const activeRoll = roll
      const activeReveal = reveal
      return view.Memo("token-capsule", version, () => {
        if (!sessionID || !data || data.sessionID !== sessionID) return null
        return tokenCapsule(data, activeRoll, activeReveal ? activeReveal.progress : undefined, isDark)
      })
    },
  })
})
