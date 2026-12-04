const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve, dirname, basename } = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { createHmac, createHash } = require('node:crypto');
const { createJournal, signBatch, signBatchV2, JOURNAL_FILE, TAIL_FILE, LEGACY_FILE } = require('../server/store.js');

function tempDir() {
  return fs.mkdtempSync(join(tmpdir(), 'vanishlogs-spool-'));
}
const opened = [];
function track(journal) {
  opened.push(journal);
  return journal;
}
function cleanup(dir) {
  // Closing releases retry timers and file handles before the folder goes.
  while (opened.length > 0) opened.pop().close('');
  if (dirname(resolve(dir)) !== resolve(tmpdir()) || !basename(dir).startsWith('vanishlogs-spool-')) {
    throw Error('Unexpected test cleanup path');
  }
  fs.rmSync(dir, { recursive: true });
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function settle(journal) {
  for (let i = 0; i < 2000; i += 1) {
    const status = journal.status();
    if (status.phase !== 'restoring' && !status.busy && status.pendingBytes === 0) return status;
    await sleep(2);
  }
  throw Error('journal never settled');
}

async function restoreAll(journal) {
  const events = [];
  let first = null;
  for (;;) {
    const reply = journal.restored(250);
    if (reply.state === 'loading') {
      await sleep(2);
      continue;
    }
    if (!first) first = reply;
    events.push(...reply.events);
    if (reply.done) return { events, first };
  }
}

async function reopen(dir, options) {
  const journal = track(createJournal(dir, options));
  journal.open();
  const restored = await restoreAll(journal);
  await settle(journal);
  return { journal, ...restored };
}

const event = (id, extra = '') => `{"id":"${id}"${extra}}`;
const body = (...ids) => `{"v":1,"seq":1,"events":[${ids.map((id) => event(id)).join(',')}]}`;

test('a restart restores queued events, the exact in-flight body and the drop count', async () => {
  const dir = tempDir();
  try {
    const { journal } = await reopen(dir);
    journal.append(['E a-1 ' + event('one'), 'E a-2 ' + event('two'), 'E a-3 ' + event('three')].join('\n'));
    journal.append(`B a-1,a-2 ${body('one', 'two')}\nU 4`);
    await settle(journal);

    const { events, first } = await reopen(dir);
    assert.deepEqual(events, [['a-3', event('three')]]);
    assert.deepEqual(first.flight, { ids: ['a-1', 'a-2'], body: body('one', 'two') });
    assert.equal(first.dropped, 4);
  } finally { cleanup(dir); }
});

test('sent and dropped events do not come back, and a finished batch is not replayed', async () => {
  const dir = tempDir();
  try {
    const { journal } = await reopen(dir);
    journal.append(['E a-1 ' + event('one'), 'E a-2 ' + event('two'), 'E a-3 ' + event('three')].join('\n'));
    journal.append(`B a-1 ${body('one')}`);
    journal.append('D a-1\nD a-2');
    await settle(journal);
    const { events, first } = await reopen(dir);
    assert.deepEqual(events, [['a-3', event('three')]]);
    assert.equal(first.flight, null);
  } finally { cleanup(dir); }
});

test('the torn last line of a crash is skipped and counted', async () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(join(dir, JOURNAL_FILE), `E a-1 ${event('one')}\nE a-2 {"id":"tw`);
    const { events, first } = await reopen(dir);
    assert.deepEqual(events, [['a-1', event('one')]]);
    assert.equal(first.skipped, 1);
    assert.equal(fs.readFileSync(join(dir, JOURNAL_FILE), 'utf8'), `R\nE a-1 ${event('one')}\n`);
  } finally { cleanup(dir); }
});

test('events queued while the journal is read go after the restored ones', async () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(join(dir, JOURNAL_FILE), `E a-1 ${event('old')}\n`);
    const journal = track(createJournal(dir));
    journal.open();
    journal.append(`E b-1 ${event('new')}`);
    const { events } = await restoreAll(journal);
    assert.deepEqual(events, [['a-1', event('old')]]);
    await settle(journal);
    const lines = fs.readFileSync(join(dir, JOURNAL_FILE), 'utf8').trim().split('\n');
    assert.deepEqual(lines, ['R', `E a-1 ${event('old')}`, `E b-1 ${event('new')}`]);
  } finally { cleanup(dir); }
});

test('shutdown saves what is not yet written to the tail, and the next start merges it', async () => {
  const dir = tempDir();
  try {
    const { journal } = await reopen(dir);
    journal.append(`E a-1 ${event('written')}`);
    await settle(journal);
    assert.deepEqual(journal.close(`E a-2 ${event('at-stop')}\nD a-1`), { ok: true });
    assert.ok(fs.existsSync(join(dir, TAIL_FILE)));

    const { events } = await reopen(dir);
    assert.deepEqual(events, [['a-2', event('at-stop')]]);
    assert.equal(fs.existsSync(join(dir, TAIL_FILE)), false);
  } finally { cleanup(dir); }
});

test('shutdown during the restore keeps the unread journal and adds only new events', async () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(join(dir, JOURNAL_FILE), `E a-1 ${event('old')}\n`);
    const journal = track(createJournal(dir));
    journal.open();
    journal.append(`E b-1 ${event('new')}`);
    journal.close('');
    const { events } = await reopen(dir);
    assert.deepEqual(events.map(([id]) => id), ['a-1', 'b-1']);
  } finally { cleanup(dir); }
});

test('the spool from before 1.6 is migrated once, keeping the in-flight body, then removed', async () => {
  const dir = tempDir();
  try {
    const flightBody = body('sending');
    const data = JSON.stringify({
      v: 1,
      queued: [{ payload: { id: 'queued' }, bytes: 16 }],
      flight: { body: flightBody, count: 1 },
      dropped: 2,
    });
    const sha256 = createHash('sha256').update(data).digest('hex');
    fs.writeFileSync(join(dir, LEGACY_FILE), JSON.stringify({ data, sha256 }));

    const { events, first } = await reopen(dir);
    assert.deepEqual(events, [['m-2', '{"id":"queued"}']]);
    assert.deepEqual(first.flight, { ids: ['m-1'], body: flightBody });
    assert.equal(first.dropped, 2);
    assert.equal(fs.existsSync(join(dir, LEGACY_FILE)), false);

    const again = await reopen(dir);
    assert.deepEqual(again.events, [['m-2', '{"id":"queued"}']]);
  } finally { cleanup(dir); }
});

test('a damaged old spool is kept for recovery and does not stop logging', async () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(join(dir, LEGACY_FILE), '{broken');
    const { journal, events, first } = await reopen(dir);
    assert.deepEqual(events, []);
    assert.match(first.notice, /unreadable/);
    assert.equal(fs.readFileSync(join(dir, LEGACY_FILE + '.damaged'), 'utf8'), '{broken');
    journal.append(`E a-1 ${event('new')}`);
    await settle(journal);
    assert.equal((await reopen(dir)).events.length, 1);
  } finally { cleanup(dir); }
});

test('compaction keeps the journal bounded through a long outage at the queue limit', async () => {
  const dir = tempDir();
  try {
    const options = { compactMinBytes: 64 * 1024, chunkBytes: 8 * 1024 };
    const { journal } = await reopen(dir, options);
    const pad = ',"pad":"' + 'x'.repeat(200) + '"';
    let oldest = 1;
    for (let n = 1; n <= 3000; n += 1) {
      const records = [`E a-${n} ${event('e' + n, pad)}`];
      if (n > 100) records.push(`D a-${oldest++}`);
      journal.append(records.join('\n'));
      if (n % 100 === 0) await settle(journal);
    }
    const status = await settle(journal);
    assert.equal(status.events, 100);
    assert.ok(fs.statSync(join(dir, JOURNAL_FILE)).size < 4 * 64 * 1024);

    const { events } = await reopen(dir, options);
    assert.deepEqual(events.map(([id]) => id), Array.from({ length: 100 }, (_, i) => `a-${2901 + i}`));
  } finally { cleanup(dir); }
});

test('a failed write is reported, then healed by rewriting the journal', async () => {
  const dir = tempDir();
  try {
    const { journal } = await reopen(dir, { retryDelay: 20 });
    fs.rmSync(join(dir, JOURNAL_FILE));
    fs.mkdirSync(join(dir, JOURNAL_FILE));
    journal.append(`E a-1 ${event('one')}`);
    for (let i = 0; i < 200 && !journal.status().error; i += 1) await sleep(2);
    assert.match(journal.status().error, /Could not write pending logs/);

    fs.rmdirSync(join(dir, JOURNAL_FILE));
    journal.append(`E a-2 ${event('two')}`);
    for (let i = 0; i < 500 && journal.status().error; i += 1) await sleep(2);
    assert.equal(journal.status().error, null);
    await settle(journal);
    const { events } = await reopen(dir);
    assert.deepEqual(events.map(([id]) => id), ['a-1', 'a-2']);
  } finally { cleanup(dir); }
});

test('shutdown after a failed write saves the whole state to the tail', async () => {
  const dir = tempDir();
  try {
    const { journal } = await reopen(dir, { retryDelay: 60000 });
    // Before the first append, so no open handle can still reach the old file.
    fs.rmSync(join(dir, JOURNAL_FILE));
    fs.mkdirSync(join(dir, JOURNAL_FILE));
    journal.append(`E a-1 ${event('one')}`);
    for (let i = 0; i < 200 && !journal.status().error; i += 1) await sleep(2);
    journal.append(`E a-2 ${event('two')}`);
    for (let i = 0; i < 200 && !journal.status().error; i += 1) await sleep(2);
    journal.close('');
    fs.rmdirSync(join(dir, JOURNAL_FILE));
    const { events } = await reopen(dir);
    assert.deepEqual(events.map(([id]) => id), ['a-1', 'a-2']);
  } finally { cleanup(dir); }
});

test('a full 8 MiB queue never blocks the event loop for long', async () => {
  // The old spool rewrote the whole queue synchronously: about 270 ms per
  // checkpoint with 5000 events queued.
  const dir = tempDir();
  try {
    const pad = ',"pad":"' + 'x'.repeat(1600) + '"';
    const { journal } = await reopen(dir, { compactMinBytes: 1 });
    const delay = monitorEventLoopDelay({ resolution: 1 });
    delay.enable();
    let slowestCall = 0;
    for (let n = 1; n <= 5000; n += 1) {
      const started = process.hrtime.bigint();
      journal.append(`E a-${n} ${event('e' + n, pad)}`);
      slowestCall = Math.max(slowestCall, Number(process.hrtime.bigint() - started) / 1e6);
      if (n % 250 === 0) await sleep(1);
    }
    await settle(journal);
    const restarted = track(createJournal(dir));
    restarted.open();
    const { events } = await restoreAll(restarted);
    await settle(restarted);
    delay.disable();
    assert.equal(events.length, 5000);
    assert.ok(slowestCall < 20, `an append took ${slowestCall.toFixed(1)} ms`);
    const worst = delay.max / 1e6;
    assert.ok(worst < 100, `the event loop stalled for ${worst.toFixed(1)} ms`);
  } finally { cleanup(dir); }
});

test('signature uses exact API HMAC contract and fresh nonces on replay', () => {
  const payload = '{"events":[]}', key = 'plog_prefix_secret_with_underscores';
  const first = signBatch(key, payload, 123456789), second = signBatch(key, payload, 123456789);
  assert.notEqual(first['X-Vanishlogs-Nonce'], second['X-Vanishlogs-Nonce']);
  const expected = createHmac('sha256', 'secret_with_underscores')
    .update(`123456789.${first['X-Vanishlogs-Nonce']}.${createHash('sha256').update(payload).digest('hex')}`)
    .digest('hex');
  assert.equal(first['X-Vanishlogs-Signature'], 'v1=' + expected);
});
test('v2 names the key by its prefix and signs with the signing secret only', () => {
  const body='{"events":[]}', key='plog_prefix_secret_with_underscores', signingSecret='vlsig_abc-DEF_123';
  const headers=signBatchV2(key,signingSecret,body,123456789);
  assert.deepEqual(Object.keys(headers).sort(),
    ['X-Vanishlogs-Key-Id','X-Vanishlogs-Nonce','X-Vanishlogs-Signature','X-Vanishlogs-Timestamp']);
  assert.equal(headers['X-Vanishlogs-Key-Id'],'prefix');
  assert.equal(headers['X-Vanishlogs-Timestamp'],'123456789');
  assert.match(headers['X-Vanishlogs-Nonce'],/^[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify(headers).includes('secret_with_underscores'));
  const message=`123456789.${headers['X-Vanishlogs-Nonce']}.${createHash('sha256').update(body).digest('hex')}`;
  assert.equal(headers['X-Vanishlogs-Signature'],'v2='+createHmac('sha256',signingSecret).update(message).digest('hex'));
  assert.notEqual(signBatchV2(key,signingSecret,body,123456789)['X-Vanishlogs-Nonce'],headers['X-Vanishlogs-Nonce']);
});
test('v2 refuses a malformed key or a missing signing secret', () => {
  for (const key of ['', 'plog_', 'plog_prefix', 'plog__secret', 'pk_prefix_secret'])
    assert.throws(() => signBatchV2(key,'vlsig_abc','{}'),/Invalid ingest key/);
  for (const secret of ['', undefined, null])
    assert.throws(() => signBatchV2('plog_prefix_secret',secret,'{}'),/Missing signing secret/);
});
