// Owns one mounted view: refreshes the session tree on the events that can add
// tokens or timing, and republishes the recomputed totals.
//
// Refresh policy matches @chenlongapps/opencode-token-usage:
//   - fixed 80ms window (streams cannot starve refreshes),
//   - one in-flight read; events during it coalesce into a single follow-up,
//   - 3s retry after a failure, keeping the last good state on screen,
//   - changed-set refreshes reuse unchanged session histories.
import { preparePerformance } from "../core/performance.js";
import { summarize } from "../core/usage.js";
import { loadSnapshot, uniqueMessages } from "./source.js";

const sessionEvents = new Set([
  "session.created",
  "session.deleted",
  "session.forked",
  "session.moved",
  "session.model.selected",
  "session.agent.selected",
  "session.step.ended",
  "session.step.failed",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.message.content.updated",
  "session.usage.recorded",
  "session.usage.updated",
  "session.revert.committed",
  "session.revert.staged",
  "session.revert.cleared",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

const globalEvents = new Set([
  "server.connected",
  "model.updated",
  "provider.updated",
  "models-dev.refreshed",
  "config.updated",
  "location.shutdown",
  "global.disposed",
]);

export class UsageController {
  state = { status: "loading" };
  snapshot;
  prepared;
  performance;
  sessionID;
  generation = 0;
  request;
  timer;
  retry;
  performanceTimer;
  sessions = new Set();
  changed = new Set();
  fullScan = true;
  pending = false;
  disposed = false;
  unsubscribe;
  unsubscribePerformance;

  constructor(source, subscribe, publish, performance, delay = 80, retryDelay = 3_000, performanceDelay = 100) {
    this.source = source;
    this.publish = publish;
    this.delay = delay;
    this.retryDelay = retryDelay;
    this.performanceDelay = performanceDelay;
    this.performance = performance;
    this.unsubscribePerformance = this.performance.listen((sessionID) => {
      if (this.sessions.has(sessionID)) this.refreshPerformance();
    });
    this.unsubscribe = subscribe((event) => {
      const data = event.data && typeof event.data === "object" ? event.data : {};
      if (globalEvents.has(event.type)) {
        if (["server.connected", "location.shutdown", "global.disposed"].includes(event.type)) {
          // Force a full re-read after a reconnect.
          this.fullScan = true;
        }
        return this.refresh();
      }
      if (!sessionEvents.has(event.type)) return;
      if (event.type === "session.created") {
        if (data.sessionID && data.parentID && (this.sessions.has(data.parentID) || data.parentID === this.sessionID)) {
          this.sessions.add(data.sessionID); // Stream updates can precede discovery.
          this.schedule(false);
        } else if (data.sessionID === this.sessionID) this.schedule(false);
        return;
      }
      const related = data.sessionID === this.sessionID || !!(data.sessionID && this.sessions.has(data.sessionID));
      if (!related) return;
      if (event.type === "session.deleted" && data.sessionID) this.sessions.delete(data.sessionID);
      if (data.sessionID) this.changed.add(data.sessionID);
      this.schedule(event.type === "session.moved");
    });
  }

  select(sessionID) {
    if (this.disposed || sessionID === this.sessionID) return;
    this.generation++;
    this.request?.abort();
    this.request = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.retry);
    clearTimeout(this.performanceTimer);
    this.timer = undefined;
    this.performanceTimer = undefined;
    this.pending = false;
    this.snapshot = undefined;
    this.prepared = undefined;
    this.sessions.clear();
    this.changed.clear();
    this.fullScan = true;
    this.sessionID = sessionID;
    this.update({ status: "loading" });
    if (!sessionID) return;
    void this.run();
  }

  refresh() {
    this.schedule(true);
  }

  schedule(full) {
    if (this.disposed || !this.sessionID) return;
    if (full) this.fullScan = true;
    clearTimeout(this.retry);
    if (this.request) {
      this.pending = true;
      return;
    }
    // Fixed window, rather than resetting on every event: streams cannot starve
    // refreshes.
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, this.delay);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.request?.abort();
    clearTimeout(this.timer);
    clearTimeout(this.retry);
    clearTimeout(this.performanceTimer);
    this.unsubscribePerformance();
    this.unsubscribe();
  }

  update(state) {
    this.state = state;
    this.publish(state);
  }

  refreshPerformance() {
    if (this.disposed || !this.snapshot || this.performanceTimer) return;
    this.performanceTimer = setTimeout(() => {
      this.performanceTimer = undefined;
      if (this.disposed || !this.snapshot || !this.state.summary) return;
      if (this.prepared) {
        this.update({ ...this.state, performance: this.performance.summaryPrepared(this.prepared, this.sessions) });
      }
    }, this.performanceDelay);
  }

  async run() {
    if (this.disposed || !this.sessionID) return;
    const generation = this.generation;
    const request = new AbortController();
    this.request = request;
    const full = this.fullScan;
    const changed = new Set(this.changed);
    this.fullScan = false;
    this.changed.clear();

    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
      const snapshot = await loadSnapshot(
        this.source,
        this.sessionID,
        signal,
        full ? undefined : this.snapshot,
        full ? undefined : changed,
      );
      if (this.disposed || generation !== this.generation) return;

      this.snapshot = snapshot;
      const messages = [...uniqueMessages(snapshot)];
      this.sessions = new Set(snapshot.sessions.keys());
      this.performance.reconcile(messages, this.sessions);
      this.prepared = preparePerformance(messages);

      clearTimeout(this.performanceTimer);
      this.performanceTimer = undefined;

      this.update({
        status: "ready",
        summary: summarize(messages),
        performance: this.performance.summaryPrepared(this.prepared, this.sessions),
      });
    } catch {
      if (this.disposed || generation !== this.generation) return;
      this.fullScan = true;
      this.update({
        ...this.state,
        status: this.state.summary ? "stale" : "unavailable",
      });
      this.retry = setTimeout(() => this.schedule(false), this.retryDelay);
    } finally {
      if (generation === this.generation && !this.disposed) {
        this.request = undefined;
        if (this.pending) {
          this.pending = false;
          this.schedule(false);
        }
      }
    }
  }
}
