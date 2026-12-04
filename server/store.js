// Node-side pending-event journal and HMAC-SHA256 signing.
//
// The server thread must never wait on the disk or touch the whole queue at
// once, however long the API stays unreachable. Lua hands over each record a
// single time as a short string; every write, fsync, rename and compaction runs
// on libuv's thread pool, and the work done between awaits is capped at one
// chunk.
//
// One record per line:
//   E <id> <event json>    an event joined the queue
//   D <id> <id> ...        events left it: sent, rejected or dropped
//   B <id,id,...> <body>   the exact body of the batch being sent
//   U <count>              drops not yet reported to the API
//   R                      forget every record before this one
// Applying a record twice leaves the same state, so the shutdown tail may
// repeat records the journal already holds.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const { createHash, createHmac, randomBytes } = require('node:crypto');

const JOURNAL_FILE = '.vanishlogs-journal.log';
const TAIL_FILE = '.vanishlogs-journal.tail';
const LEGACY_FILE = '.vanishlogs-spool.json';

const DEFAULTS = {
  chunkBytes: 256 * 1024,
  // Rewrite the journal once it holds three times what is still pending.
  compactMinBytes: 8 * 1024 * 1024,
  // A disk that stops keeping up is replaced by one compaction, not a backlog.
  maxPendingBytes: 16 * 1024 * 1024,
  retryDelay: 5000,
};

function newState() {
  return { live: new Map(), bytes: 0, flight: null, dropped: 0 };
}

function isEventJson(json) {
  try {
    const value = JSON.parse(json);
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function isBatchBody(body, count) {
  try {
    const value = JSON.parse(body);
    return value !== null && Array.isArray(value.events) && value.events.length === count;
  } catch {
    return false;
  }
}

function forget(state, ids) {
  for (const id of ids) {
    const json = state.live.get(id);
    if (json === undefined) continue;
    state.bytes -= json.length;
    state.live.delete(id);
    if (state.flight && state.flight.idSet.has(id)) state.flight = null;
  }
}

// Records read back from disk are validated, so the torn last line of a crash
// is skipped instead of turning into a batch the API refuses.
function applyRecord(state, line, validate) {
  const type = line[0];
  if (type === 'R' && line.length === 1) {
    state.live.clear();
    state.bytes = 0;
    state.flight = null;
    state.dropped = 0;
    return true;
  }
  if (line[1] !== ' ') return false;

  if (type === 'E') {
    const space = line.indexOf(' ', 2);
    if (space < 3) return false;
    const id = line.slice(2, space);
    const json = line.slice(space + 1);
    if (validate && !isEventJson(json)) return false;
    const previous = state.live.get(id);
    if (previous !== undefined) state.bytes -= previous.length;
    state.live.set(id, json);
    state.bytes += json.length;
    return true;
  }
  if (type === 'D') {
    forget(state, line.slice(2).split(' '));
    return true;
  }
  if (type === 'B') {
    const space = line.indexOf(' ', 2);
    if (space < 3) return false;
    const ids = line.slice(2, space).split(',');
    const body = line.slice(space + 1);
    if (validate && !isBatchBody(body, ids.length)) return false;
    state.flight = { ids, idSet: new Set(ids), body };
    return true;
  }
  if (type === 'U') {
    const count = Number(line.slice(2));
    if (!Number.isSafeInteger(count) || count < 0) return false;
    state.dropped = count;
    return true;
  }
  return false;
}

function snapshotRecords(state) {
  const records = [];
  for (const [id, json] of state.live) records.push(`E ${id} ${json}`);
  if (state.flight) records.push(`B ${state.flight.ids.join(',')} ${state.flight.body}`);
  if (state.dropped) records.push(`U ${state.dropped}`);
  return records;
}

async function exists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

async function unlinkIfPresent(file) {
  try {
    await fsp.unlink(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

async function replay(file, into) {
  let skipped = 0;
  const input = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line !== '' && !applyRecord(into, line, true)) skipped += 1;
  }
  return skipped;
}

const LEGACY_UNREADABLE =
  'The spool from before 1.6 is unreadable. It was kept as .vanishlogs-spool.json.damaged for recovery.';

// Converts the single-snapshot spool written before 1.6. Runs once per server.
async function readLegacy(file) {
  let snapshot;
  try {
    const entry = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (
      typeof entry.data !== 'string' ||
      createHash('sha256').update(entry.data).digest('hex') !== entry.sha256
    ) {
      return { error: LEGACY_UNREADABLE };
    }
    snapshot = JSON.parse(entry.data);
  } catch {
    return { error: LEGACY_UNREADABLE };
  }
  if (!snapshot || snapshot.v !== 1 || !Array.isArray(snapshot.queued)) return { error: LEGACY_UNREADABLE };

  const records = [];
  let serial = 0;
  const flight = snapshot.flight;
  if (flight && typeof flight.body === 'string') {
    // The batch in flight left the queue before the snapshot, so it goes first.
    let events = null;
    try {
      events = JSON.parse(flight.body).events;
    } catch {
      events = null;
    }
    if (Array.isArray(events) && events.length > 0) {
      const ids = events.map((event) => {
        serial += 1;
        const id = `m-${serial}`;
        records.push(`E ${id} ${JSON.stringify(event)}`);
        return id;
      });
      records.push(`B ${ids.join(',')} ${flight.body}`);
    }
  }
  for (const item of snapshot.queued) {
    if (!item || item.payload === null || typeof item.payload !== 'object') continue;
    serial += 1;
    records.push(`E m-${serial} ${JSON.stringify(item.payload)}`);
  }
  if (Number.isSafeInteger(snapshot.dropped) && snapshot.dropped > 0) records.push(`U ${snapshot.dropped}`);
  return { records };
}

function errorText(prefix, err) {
  const reason = (err && err.code) || (err && err.message) || String(err);
  return `${prefix} (${reason}). Check free disk space and resource write permissions.`;
}

function createJournal(directory, options = {}) {
  const config = { ...DEFAULTS, ...options };
  const files = {
    journal: path.join(directory, JOURNAL_FILE),
    temporary: path.join(directory, JOURNAL_FILE + '.tmp'),
    tail: path.join(directory, TAIL_FILE),
    legacy: path.join(directory, LEGACY_FILE),
  };

  // new -> restoring -> ready -> closed; disabled when the journal cannot be read.
  let phase = 'new';
  let state = newState();
  let pending = [];
  let pendingBytes = 0;
  let writing = null;
  let busy = false;
  let compactWanted = false;
  let compacting = false;
  let handle = null;
  let journalBytes = 0;
  let error = null;
  let retryTimer = null;
  let removeLegacy = false;
  let restored = null;

  function closeHandle() {
    const open = handle;
    handle = null;
    if (open) open.close().catch(() => {});
  }

  function fail(err) {
    error = errorText('Could not write pending logs', err);
    // A failed append can leave half a line behind. Rewriting from the
    // mirrored state recovers from that; appending again would not.
    writing = null;
    pending = [];
    pendingBytes = 0;
    compactWanted = true;
    closeHandle();
    if (phase === 'ready' && !retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        pump();
      }, config.retryDelay);
    }
  }

  async function compact() {
    compactWanted = false;
    compacting = true;
    // Every record still pending is already part of the state written below.
    pending = [];
    pendingBytes = 0;
    const entries = Array.from(state.live);
    const flight = state.flight;
    const dropped = state.dropped;
    try {
      if (handle) {
        // Windows refuses to rename over a file that is still open.
        const open = handle;
        handle = null;
        await open.close();
      }
      let written = 0;
      const out = await fsp.open(files.temporary, 'w', 0o600);
      try {
        let parts = ['R'];
        let size = 2;
        const writeParts = async () => {
          const data = parts.join('\n') + '\n';
          parts = [];
          size = 0;
          await out.write(data);
          written += data.length;
        };
        for (const [id, json] of entries) {
          const record = `E ${id} ${json}`;
          parts.push(record);
          size += record.length + 1;
          if (size >= config.chunkBytes) {
            await writeParts();
            if (phase !== 'ready') return;
          }
        }
        if (flight) parts.push(`B ${flight.ids.join(',')} ${flight.body}`);
        if (dropped) parts.push(`U ${dropped}`);
        if (parts.length > 0) await writeParts();
        await out.datasync();
      } finally {
        await out.close();
      }
      if (phase !== 'ready') return;
      await fsp.rename(files.temporary, files.journal);
      journalBytes = written;
      if (phase !== 'ready') return;
      await unlinkIfPresent(files.tail);
      if (removeLegacy) {
        await unlinkIfPresent(files.legacy);
        removeLegacy = false;
      }
      error = null;
    } finally {
      compacting = false;
    }
  }

  async function drain() {
    while (phase === 'ready') {
      if (compactWanted) {
        await compact();
        continue;
      }
      if (pending.length === 0) return;

      let count = 0;
      let size = 0;
      while (count < pending.length && (count === 0 || size + pending[count].length + 1 <= config.chunkBytes)) {
        size += pending[count].length + 1;
        count += 1;
      }
      writing = pending.splice(0, count);
      pendingBytes -= size;
      const data = writing.join('\n') + '\n';
      if (!handle) handle = await fsp.open(files.journal, 'a', 0o600);
      await handle.write(data);
      await handle.datasync();
      writing = null;
      journalBytes += size;
      error = null;
      if (journalBytes >= config.compactMinBytes && journalBytes >= state.bytes * 3) compactWanted = true;
    }
  }

  function pump() {
    if (busy || phase !== 'ready' || retryTimer) return;
    busy = true;
    drain()
      .catch(fail)
      .finally(() => {
        busy = false;
        if (phase === 'ready' && !retryTimer && (pending.length > 0 || compactWanted)) pump();
      });
  }

  function receive(chunk) {
    if (typeof chunk !== 'string' || chunk === '') return;
    for (const line of chunk.split('\n')) {
      if (line === '') continue;
      applyRecord(state, line, false);
      pending.push(line);
      pendingBytes += line.length + 1;
    }
    if (pendingBytes > config.maxPendingBytes) {
      pending = [];
      pendingBytes = 0;
      compactWanted = true;
    }
  }

  async function restoreFromDisk() {
    const from = newState();
    let skipped = 0;
    let notice = null;
    const hasJournal = await exists(files.journal);
    if (await exists(files.legacy)) {
      if (hasJournal) {
        // An earlier start migrated it and stopped before deleting it.
        removeLegacy = true;
      } else {
        const legacy = await readLegacy(files.legacy);
        if (legacy.error) {
          notice = legacy.error;
          await fsp.rename(files.legacy, files.legacy + '.damaged').catch(() => {});
        } else {
          for (const line of legacy.records) applyRecord(from, line, false);
          removeLegacy = true;
        }
      }
    }
    for (const file of [files.journal, files.tail]) {
      if (await exists(file)) skipped += await replay(file, from);
    }
    if (from.flight && !from.flight.ids.every((id) => from.live.has(id))) from.flight = null;
    return { from, skipped, notice };
  }

  function adopt({ from, skipped, notice }) {
    const flightIds = from.flight ? from.flight.idSet : new Set();
    const events = [];
    for (const [id, json] of from.live) {
      if (!flightIds.has(id)) events.push([id, json]);
    }
    restored = {
      events,
      cursor: 0,
      first: true,
      flight: from.flight ? { ids: from.flight.ids, body: from.flight.body } : null,
      dropped: from.dropped,
      skipped,
      notice,
    };
    // Restored events go ahead of the ones queued while the journal was read.
    for (const [id, json] of state.live) {
      from.live.set(id, json);
      from.bytes += json.length;
    }
    from.dropped += state.dropped;
    state = from;
    error = notice;
  }

  return {
    // Starts reading the journal in the background. Records keep arriving and
    // are written once the journal has been read and rewritten.
    open() {
      if (phase !== 'new') return;
      phase = 'restoring';
      restoreFromDisk().then(
        (result) => {
          if (phase !== 'restoring') return;
          adopt(result);
          phase = 'ready';
          compactWanted = true;
          pump();
        },
        (err) => {
          if (phase !== 'restoring') return;
          // Never overwrite a journal that could not be read: keep it for
          // recovery and run without persistence until the next start.
          phase = 'disabled';
          error = errorText('Pending-log journal could not be read and was left on disk', err);
          restored = { events: [], cursor: 0, first: true, flight: null, dropped: 0, skipped: 0, notice: error };
          pending = [];
          pendingBytes = 0;
        },
      );
    },

    append(chunk) {
      if (phase === 'closed' || phase === 'disabled') return;
      receive(chunk);
      pump();
    },

    // Hands restored events to Lua a bounded slice at a time.
    restored(max) {
      if (phase === 'new' || phase === 'restoring') return { state: 'loading' };
      if (!restored) return { state: 'ready', events: [], done: true };
      const limit = Math.max(1, Math.min(Number(max) || 250, 1000));
      const events = [];
      let size = 0;
      while (restored.cursor < restored.events.length && events.length < limit && size < config.chunkBytes) {
        const entry = restored.events[restored.cursor];
        restored.cursor += 1;
        events.push(entry);
        size += entry[1].length;
      }
      const reply = { state: 'ready', events, done: restored.cursor >= restored.events.length };
      if (restored.first) {
        restored.first = false;
        reply.flight = restored.flight;
        reply.dropped = restored.dropped;
        reply.skipped = restored.skipped;
        reply.notice = restored.notice;
      }
      if (reply.done) restored = { events: [], cursor: 0, first: false };
      return reply;
    },

    // Shutdown cannot wait for the thread pool, so whatever is not yet safely
    // in the journal goes to the tail file synchronously. That is normally a
    // fraction of a second of events.
    close(chunk) {
      if (phase === 'closed' || phase === 'disabled' || phase === 'new') return { ok: true };
      const wasReady = phase === 'ready';
      receive(chunk);
      phase = 'closed';
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }

      let records;
      if (!wasReady) {
        // The journal is still being read and holds the older events, so
        // only the ones queued since this start are added.
        records = snapshotRecords(state);
      } else if (compactWanted || compacting || error) {
        records = ['R', ...snapshotRecords(state)];
      } else {
        records = (writing || []).concat(pending);
      }
      closeHandle();
      if (records.length === 0) return { ok: true };

      let fd;
      try {
        fd = fs.openSync(files.tail, 'a', 0o600);
        fs.writeSync(fd, records.join('\n') + '\n');
        fs.fsyncSync(fd);
        return { ok: true };
      } catch (err) {
        return { error: errorText('Could not save pending logs at shutdown', err) };
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },

    status() {
      return { phase, error, busy, events: state.live.size, journalBytes, pendingBytes };
    },
  };
}

// Keys use plog_<prefix>_<secret>. The prefix names the key; the secret may contain '_'.
const KEY_PATTERN = /^plog_([^_]+)_(.+)$/;

// The signature covers the timestamp, nonce and body hash.
function signedHeaders(version, secret, body, now) {
  const timestamp = String(now);
  const nonce = randomBytes(16).toString('hex');
  const hash = createHash('sha256').update(body).digest('hex');

  return {
    'X-Vanishlogs-Timestamp': timestamp,
    'X-Vanishlogs-Nonce': nonce,
    'X-Vanishlogs-Signature':
      `${version}=` + createHmac('sha256', secret).update(`${timestamp}.${nonce}.${hash}`).digest('hex'),
  };
}

// v1: sent with the bearer key, signed with its secret portion.
function signBatch(key, body, now = Date.now()) {
  const match = KEY_PATTERN.exec(key);
  if (!match) throw Error('Invalid ingest key');
  return signedHeaders('v1', match[2], body, now);
}

// v2: names the key by its prefix and signs with the separate signing secret,
// so the request carries no bearer secret at all.
function signBatchV2(key, signingSecret, body, now = Date.now()) {
  const match = KEY_PATTERN.exec(key);
  if (!match) throw Error('Invalid ingest key');
  if (typeof signingSecret !== 'string' || signingSecret === '') throw Error('Missing signing secret');
  return { 'X-Vanishlogs-Key-Id': match[1], ...signedHeaders('v2', signingSecret, body, now) };
}

// Only inside FXServer. The tests require this file directly.
if (typeof GetCurrentResourceName === 'function') {
  const journal = createJournal(GetResourcePath(GetCurrentResourceName()));
  global.exports('OpenJournal', () => journal.open());
  global.exports('AppendJournal', (chunk) => journal.append(chunk));
  global.exports('TakeRestoredLogs', (max) => journal.restored(max));
  global.exports('CloseJournal', (chunk) => journal.close(chunk));
  global.exports('JournalStatus', () => journal.status());
  global.exports('SignLogBatch', (key, body) => signBatch(key, body));
  global.exports('SignLogBatchV2', (key, signingSecret, body) => signBatchV2(key, signingSecret, body));
}

module.exports = { createJournal, signBatch, signBatchV2, applyRecord, newState, JOURNAL_FILE, TAIL_FILE, LEGACY_FILE };
