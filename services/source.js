// Reads the viewed session's whole tree (root + descendants) from the server.
//
// A changed set permits reuse of unchanged histories; omitting it forces a full
// read. Mirrors @chenlongapps/opencode-token-usage/source.js without the model
// catalog and context-composition reads, which the footer does not need.
export function createSource(client) {
  return {
    async active(signal) {
      // V2 returns the process-wide foreground-drain set; cached TUI status can
      // be stale after a reconnect, so a malformed snapshot is an error.
      const active = await client.session.active({ signal });
      if (
        !active ||
        typeof active !== "object" ||
        Array.isArray(active) ||
        Object.values(active).some((value) => !value || value.type !== "running")
      ) {
        throw new Error("Invalid active session snapshot");
      }
      return new Set(Object.keys(active));
    },
    session: (sessionID, signal) => client.session.get({ sessionID }, { signal }),
    children: (parentID, cursor, signal) =>
      client.session.list(cursor ? { cursor } : { parentID, order: "asc", limit: 100 }, { signal }),
    // Unlike session.context(), message.list() includes pre-compaction history.
    messages: (sessionID, cursor, signal) =>
      client.message.list(cursor ? { sessionID, cursor } : { sessionID, order: "asc", limit: 100 }, { signal }),
  };
}

export async function pages(read, signal) {
  const result = [];
  const seen = new Set();
  let cursor;
  do {
    signal.throwIfAborted();
    const page = await read(cursor);
    signal.throwIfAborted();
    result.push(...page.data);
    cursor = page.cursor.next ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error("Repeated pagination cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return result;
}

export async function loadSnapshot(source, sessionID, signal, previous, changed) {
  const viewed = await source.session(sessionID, signal);
  let root = viewed;
  const ancestors = new Set();
  while (root.parentID) {
    if (ancestors.has(root.id)) throw new Error("Cyclic session ancestry");
    ancestors.add(root.id);
    signal.throwIfAborted();
    root = await source.session(root.parentID, signal);
  }

  const sessions = new Map([[root.id, root]]);
  const messages = new Map();
  const cache =
    previous?.rootID === root.id && previous.viewedID === viewed.id && changed ? previous.messages : undefined;

  // Traverse every branch so additions and removals replace the tree atomically.
  // Each wave reads at most four sessions concurrently; pagination within one
  // stays ordered.
  let frontier = [root];
  while (frontier.length) {
    const next = [];
    for (let offset = 0; offset < frontier.length; offset += 4) {
      signal.throwIfAborted();
      const batch = frontier.slice(offset, offset + 4);
      const results = await Promise.all(
        batch.map(async (session) => {
          const reused = !changed?.has(session.id) ? cache?.get(session.id) : undefined;
          const children = await pages((cursor) => source.children(session.id, cursor, signal), signal);
          const history =
            reused ??
            new Map(
              (await pages((cursor) => source.messages(session.id, cursor, signal), signal)).map((message) => [
                message.id,
                message,
              ]),
            );
          return { session, children, history };
        }),
      );
      for (const { session, children, history } of results) {
        messages.set(session.id, history);
        for (const child of children) {
          if (child.parentID !== session.id) throw new Error("Unexpected child session");
          if (!sessions.has(child.id)) {
            sessions.set(child.id, child);
            next.push(child);
          }
        }
      }
    }
    frontier = next;
  }

  if (!sessions.has(viewed.id)) throw new Error("Session tree changed during refresh");
  sessions.set(viewed.id, viewed);

  return { rootID: root.id, viewedID: viewed.id, sessions, messages };
}

export function* uniqueMessages(snapshot) {
  const seen = new Set();
  for (const [sessionID, messages] of snapshot.messages) {
    const session = snapshot.sessions.get(sessionID);
    for (const message of messages.values()) {
      // Fork copies history with IDs `${forkMessageID}_${sourceSeq}`; those calls
      // belong to the source session, even though the copy has a new ID.
      if (session.fork && /_\d+$/.test(message.id)) continue;
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      yield message;
    }
  }
}
