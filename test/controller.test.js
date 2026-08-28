import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createController,
  LOADING_FAILURE_MESSAGE,
  MALFORMED_INSTANCE_MESSAGE
} from '../lib/controller.js';

const EPOCH = '1970-01-01T00:00:00Z';

function documentWith(events, overrides = {}) {
  return {
    version: 1,
    season: 1,
    redactions: 0,
    epoch: EPOCH,
    beat_seconds: 1,
    events,
    ...overrides
  };
}

function peopleDocument(count, overrides = {}) {
  const handles = ['a', 'b', 'c', 'd'];
  return documentWith(
    handles.slice(0, count).map((who) => ({ beat: 0, t: 'enroll', who, claimed: true })),
    overrides
  );
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fakePorts(fetchImpl, initialNow = 0) {
  let unixMs = initialNow;
  let visibility = null;
  let sequence = 0;
  const renders = [];
  const tasks = [];
  const scheduled = [];

  const ports = {
    now: () => unixMs,
    fetchDoc: fetchImpl,
    render(derived, phase) {
      renders.push({ derived, phase });
    },
    schedule(fn, ms) {
      const task = { fn, ms, sequence: sequence += 1, cancelled: false };
      tasks.push(task);
      scheduled.push(task);
      return () => {
        task.cancelled = true;
      };
    },
    onVisibility(callback) {
      visibility = callback;
      return () => {
        visibility = null;
      };
    }
  };

  return {
    ports,
    renders,
    scheduled,
    setNow(value) {
      unixMs = value;
    },
    getNow() {
      return unixMs;
    },
    show() {
      visibility?.(true);
    },
    hide() {
      visibility?.(false);
    },
    runNext() {
      const available = tasks
        .filter((task) => !task.cancelled)
        .sort((left, right) => left.ms - right.ms || left.sequence - right.sequence);
      const task = available[0];
      if (!task) return null;
      task.cancelled = true;
      task.fn();
      return task;
    }
  };
}

async function flushMicrotasks(turns = 12) {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

async function settleWithTasks(promise, fake, onTask = () => {}) {
  let settled = false;
  let value;
  let failure;
  promise.then(
    (result) => {
      settled = true;
      value = result;
    },
    (error) => {
      settled = true;
      failure = error;
    }
  );

  for (let guard = 0; guard < 2000 && !settled; guard += 1) {
    await flushMicrotasks();
    if (settled) break;
    const task = fake.runNext();
    assert.ok(task, 'controller promise stalled without a scheduled continuation');
    onTask(task);
  }
  assert.equal(settled, true, 'controller promise did not settle');
  if (failure) throw failure;
  return value;
}

test('warmup applies an event inside its animation window before ticking', async () => {
  const doc = documentWith([
    { beat: 0, t: 'enroll', who: 'a', claimed: true },
    { beat: 0, t: 'enroll', who: 'b', claimed: false },
    { beat: 0, t: 'assign', a: 'a', b: 'b', f: 1 },
    { beat: 10, t: 'claim', who: 'b' }
  ]);
  const fake = fakePorts(async () => doc, 50_000);
  const controller = createController(fake.ports, {
    warmupBeats: 50,
    warmupDelayMs: 1
  });

  await settleWithTasks(controller.start(), fake);

  const before = fake.renders.find((entry) => entry.phase.kind === 'replaying' && entry.phase.beat === 9);
  const claimed = fake.renders.find((entry) => entry.phase.kind === 'replaying' && entry.phase.beat === 10);
  assert.ok(before);
  assert.ok(claimed);
  assert.equal(before.derived.persons.find((person) => person.handle === 'b').claimed, false);
  assert.deepEqual(
    claimed.derived.persons.find((person) => person.handle === 'b'),
    {
      handle: 'b',
      claimed: true,
      struck: false,
      enrolledBeat: 0,
      claimedBeat: 10,
      waitAtClaim: 9,
      edgeIds: [0]
    }
  );
  assert.equal(claimed.derived.edges[0].waitEndedBeat, 10);
  assert.equal(claimed.derived.edges[0].lastAttendedBeat, 10);
  assert.equal(claimed.derived.edges[0].wait, 0);
  assert.equal(controller.getSnapshot().derived.beat, 50);
  controller.stop();
});

test('warmup silently catches up when the clock advances during animation', async () => {
  const doc = peopleDocument(1);
  const fake = fakePorts(async () => doc, 100_000);
  const controller = createController(fake.ports, {
    warmupBeats: 3,
    warmupDelayMs: 1,
    debug: true
  });

  await settleWithTasks(controller.start(), fake, (task) => {
    if (task.ms === 1) fake.setNow(fake.getNow() + 1000);
  });

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.phase.kind, 'live');
  assert.equal(snapshot.derived.beat, 103);
  assert.equal(
    Math.max(...fake.renders.filter((entry) => entry.phase.kind === 'replaying').map((entry) => entry.phase.beat)),
    100
  );
  controller.stop();
});

test('a fetch completion from a superseded generation is discarded', async () => {
  const base = peopleDocument(1);
  const stale = peopleDocument(2, { rev: 1 });
  const newest = peopleDocument(3, { rev: 1 });
  const oldFetch = deferred();
  const newFetch = deferred();
  let calls = 0;
  const fake = fakePorts(() => {
    calls += 1;
    if (calls === 1) return Promise.resolve(base);
    if (calls === 2) return oldFetch.promise;
    if (calls === 3) return newFetch.promise;
    throw new Error('unexpected fetch');
  });
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  const obsoleteSync = controller.sync('first');
  await flushMicrotasks();
  const winningSync = controller.sync('second');
  await flushMicrotasks();
  newFetch.resolve(newest);
  await winningSync;
  assert.equal(controller.getSnapshot().derived.n, 3);

  oldFetch.resolve(stale);
  await obsoleteSync;
  assert.equal(controller.getSnapshot().derived.n, 3);
  assert.equal(controller.getSnapshot().doc, newest);
  controller.stop();
});

test('a changed document is fully replayed at reconciliation', async () => {
  const base = peopleDocument(2);
  const changed = peopleDocument(3, { rev: 1 });
  let calls = 0;
  const fake = fakePorts(() => Promise.resolve(calls++ === 0 ? base : changed));
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  fake.setNow(1000);
  await controller.sync('boundary');

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.derived.beat, 1);
  assert.equal(snapshot.derived.n, 3);
  assert.deepEqual(snapshot.derived.persons.map((person) => person.handle), ['a', 'b', 'c']);
  controller.stop();
});

test('a lower-revision reconciliation is rejected and counted as failed', async () => {
  const held = peopleDocument(1, { rev: 2 });
  const stale = peopleDocument(2, { rev: 1 });
  let calls = 0;
  const fake = fakePorts(() => Promise.resolve(calls++ === 0 ? held : stale));
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  await controller.sync('boundary');

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.doc, held);
  assert.equal(snapshot.derived.n, 1);
  assert.equal(snapshot.failures, 1);
  assert.equal(snapshot.phase.kind, 'live');
  controller.stop();
});

test('an equal-revision content conflict is rejected and counted as failed', async () => {
  const held = peopleDocument(1, { rev: 2 });
  const conflict = peopleDocument(2, { rev: 2 });
  let calls = 0;
  const fake = fakePorts(() => Promise.resolve(calls++ === 0 ? held : conflict));
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  await controller.sync('boundary');

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.doc, held);
  assert.equal(snapshot.derived.n, 1);
  assert.equal(snapshot.failures, 1);
  assert.equal(snapshot.phase.kind, 'live');
  controller.stop();
});

test('equal-revision content with reordered object keys is unchanged', async () => {
  const held = peopleDocument(1, { rev: 2 });
  const reordered = Object.fromEntries(Object.entries(held).reverse());
  reordered.events = held.events.map((event) => (
    Object.fromEntries(Object.entries(event).reverse())
  ));
  let calls = 0;
  const fake = fakePorts(() => Promise.resolve(calls++ === 0 ? held : reordered));
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  await controller.sync('boundary');

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.doc, held);
  assert.equal(snapshot.derived.n, 1);
  assert.equal(snapshot.failures, 0);
  assert.equal(snapshot.phase.kind, 'live');
  controller.stop();
});

test('a higher-revision reconciliation replaces the held document', async () => {
  const held = peopleDocument(1, { rev: 2 });
  const changed = peopleDocument(2, { rev: 3 });
  let calls = 0;
  const fake = fakePorts(() => Promise.resolve(calls++ === 0 ? held : changed));
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  await controller.sync('boundary');

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.doc, changed);
  assert.equal(snapshot.derived.n, 2);
  assert.equal(snapshot.failures, 0);
  assert.equal(snapshot.phase.kind, 'live');
  controller.stop();
});

test('changed-document replay catches up to a clock resampled after replay', async () => {
  const held = peopleDocument(1);
  const changed = peopleDocument(2, { rev: 1 });
  let fetchCalls = 0;
  const fake = fakePorts(() => Promise.resolve(fetchCalls++ === 0 ? held : changed));
  let reconciling = false;
  let reconciliationClockReads = 0;
  fake.ports.now = () => {
    if (!reconciling) return 0;
    reconciliationClockReads += 1;
    return reconciliationClockReads >= 4 ? 2000 : 1000;
  };
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  reconciling = true;
  await controller.sync('boundary');

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.doc, changed);
  assert.equal(snapshot.derived.beat, 2);
  assert.equal(snapshot.derived.n, 2);
  assert.ok(reconciliationClockReads >= 4);
  controller.stop();
});

test('held-log events land at a boundary before its re-fetch resolves', async () => {
  const doc = documentWith([
    { beat: 0, t: 'enroll', who: 'a', claimed: true },
    { beat: 0, t: 'enroll', who: 'b', claimed: false },
    { beat: 0, t: 'assign', a: 'a', b: 'b', f: 2 },
    { beat: 1, t: 'claim', who: 'b' }
  ]);
  const pending = deferred();
  let calls = 0;
  const fake = fakePorts(() => calls++ === 0 ? Promise.resolve(doc) : pending.promise);
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  fake.setNow(1000);
  const boundary = controller.sync('boundary');
  const immediate = fake.renders.at(-1);
  assert.equal(immediate.derived.beat, 1);
  assert.equal(immediate.derived.persons.find((person) => person.handle === 'b').claimed, true);
  assert.equal(immediate.derived.edges[0].lastAttendedBeat, 1);

  pending.resolve(doc);
  await boundary;
  controller.stop();
});

test('a future semantic failure keeps reconciling until a corrected revision recovers live ticking', async () => {
  const held = documentWith([
    { beat: 0, t: 'enroll', who: 'a', claimed: true },
    { beat: 2, t: 'enroll', who: 'a', claimed: true }
  ]);
  const corrected = documentWith([
    { beat: 0, t: 'enroll', who: 'a', claimed: true }
  ], { rev: 1 });
  const failedBoundaryFetch = deferred();
  let calls = 0;
  const fake = fakePorts(() => {
    calls += 1;
    if (calls <= 2) return Promise.resolve(held);
    if (calls === 3) return failedBoundaryFetch.promise;
    return Promise.resolve(corrected);
  });
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  fake.setNow(1000);
  assert.equal(fake.runNext().ms, 1000);
  await flushMicrotasks();
  const lastGood = controller.getSnapshot().derived;
  assert.equal(lastGood.beat, 1);
  assert.equal(calls, 2);

  fake.setNow(2000);
  assert.equal(fake.runNext().ms, 1000);
  await flushMicrotasks();
  const failed = controller.getSnapshot();
  assert.equal(failed.derived, lastGood);
  assert.equal(failed.phase.kind, 'error');
  assert.equal(failed.phase.errorCode, 'DUPLICATE_ENROLL');
  assert.equal(calls, 3);

  failedBoundaryFetch.resolve(held);
  await flushMicrotasks();
  assert.equal(controller.getSnapshot().derived, lastGood);

  fake.setNow(3000);
  assert.equal(fake.runNext().ms, 1000);
  await flushMicrotasks();
  const recovered = controller.getSnapshot();
  assert.equal(calls, 4);
  assert.equal(recovered.doc, corrected);
  assert.equal(recovered.derived.beat, 3);
  assert.equal(recovered.derived.n, 1);
  assert.equal(recovered.phase.kind, 'live');
  assert.equal(recovered.failures, 0);

  fake.setNow(4000);
  assert.equal(fake.runNext().ms, 1000);
  await flushMicrotasks();
  assert.equal(controller.getSnapshot().derived.beat, 4);
  assert.equal(controller.getSnapshot().phase.kind, 'live');
  controller.stop();
});

test('a slow reconciliation does not pause held-log boundary advances', async () => {
  const held = peopleDocument(1);
  const changed = peopleDocument(2, { rev: 1 });
  const pending = deferred();
  let calls = 0;
  const fake = fakePorts(() => {
    calls += 1;
    if (calls === 1) return Promise.resolve(held);
    if (calls === 2) return pending.promise;
    throw new Error('a pending reconciliation must be shared across boundaries');
  });
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  const displayedBeats = [];
  for (let beat = 1; beat <= 3; beat += 1) {
    fake.setNow(beat * 1000);
    const boundary = fake.runNext();
    assert.equal(boundary.ms, 1000);
    await flushMicrotasks();
    const displayed = fake.renders.at(-1);
    displayedBeats.push(displayed.derived.beat);
    assert.equal(displayed.derived.n, 1);
  }

  assert.deepEqual(displayedBeats, [1, 2, 3]);
  assert.equal(calls, 2);

  pending.resolve(changed);
  await flushMicrotasks();
  const reconciled = fake.renders.at(-1);
  assert.equal(reconciled.derived.beat, 3);
  assert.equal(reconciled.derived.n, 2);
  assert.equal(controller.getSnapshot().doc, changed);
  assert.equal(calls, 2);
  controller.stop();
});

test('epoch and beat-duration changes rebuild state and reschedule boundaries', async () => {
  const original = peopleDocument(1, { beat_seconds: 10 });
  const changed = peopleDocument(1, {
    rev: 1,
    epoch: '1970-01-01T00:00:05Z',
    beat_seconds: 20
  });
  let calls = 0;
  const fake = fakePorts(() => Promise.resolve(calls++ === 0 ? original : changed), 25_000);
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);
  assert.equal(controller.getSnapshot().derived.beat, 2);

  await controller.sync('visibility');

  assert.equal(controller.getSnapshot().derived.beat, 1);
  assert.equal(controller.getSnapshot().phase.doc, changed);
  assert.ok(
    fake.scheduled.some((task) => !task.cancelled && task.ms === 20_000),
    'new epoch and duration should produce a 20-second next boundary'
  );
  controller.stop();
});

test('a malformed reconciliation renders the static error phase and keeps good state', async () => {
  const good = peopleDocument(1);
  const malformed = { ...good, version: 2 };
  let calls = 0;
  const fake = fakePorts(() => Promise.resolve(calls++ === 0 ? good : malformed));
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  await assert.doesNotReject(controller.sync('boundary'));

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.derived.n, 1);
  assert.equal(snapshot.doc, good);
  assert.equal(snapshot.phase.kind, 'error');
  assert.equal(snapshot.phase.message, MALFORMED_INSTANCE_MESSAGE);
  assert.equal(snapshot.phase.errorCode, 'VERSION');
  const rendered = fake.renders.at(-1);
  assert.equal(rendered.derived.n, 1);
  assert.equal(rendered.phase.kind, 'error');
  assert.equal(rendered.phase.recoverable, true);
  controller.stop();
});

test('a reducer-invalid first document uses the malformed-instance message', async () => {
  const malformed = { ...peopleDocument(1), version: 2 };
  const fake = fakePorts(() => Promise.resolve(malformed));
  const controller = createController(fake.ports, { warmupBeats: 0 });

  await settleWithTasks(controller.start(), fake);

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.phase.kind, 'error');
  assert.equal(snapshot.phase.message, MALFORMED_INSTANCE_MESSAGE);
  assert.equal(snapshot.phase.errorCode, 'VERSION');
  controller.stop();
});

test('an initial transport failure uses loading-failure copy', async () => {
  const error = new Error('offline');
  error.code = 'NETWORK_DOWN';
  const fake = fakePorts(() => Promise.reject(error));
  const controller = createController(fake.ports, { warmupBeats: 0 });

  await settleWithTasks(controller.start(), fake);

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.phase.kind, 'loading');
  assert.equal(snapshot.phase.message, LOADING_FAILURE_MESSAGE);
  assert.equal(snapshot.phase.errorCode, 'NETWORK_DOWN');
  assert.notEqual(snapshot.phase.message, MALFORMED_INSTANCE_MESSAGE);
  controller.stop();
});

test('a state fetch times out after five seconds and aborts its request', async () => {
  let signal;
  const fake = fakePorts(({ signal: requestSignal }) => {
    signal = requestSignal;
    return new Promise(() => {});
  });
  const controller = createController(fake.ports, { warmupBeats: 0 });

  await settleWithTasks(controller.start(), fake);

  assert.equal(signal.aborted, true);
  assert.equal(controller.getSnapshot().phase.kind, 'loading');
  assert.equal(controller.getSnapshot().phase.message, LOADING_FAILURE_MESSAGE);
  assert.equal(controller.getSnapshot().phase.errorCode, 'FETCH_TIMEOUT');
  assert.notEqual(controller.getSnapshot().phase.message, MALFORMED_INSTANCE_MESSAGE);
  assert.ok(fake.scheduled.some((task) => task.ms === 5000));
  controller.stop();
});

test('three consecutive fetch failures keep ticking and expose the memory warning', async () => {
  const good = peopleDocument(1);
  let calls = 0;
  const fake = fakePorts(() => {
    calls += 1;
    if (calls === 1) return Promise.resolve(good);
    return Promise.reject(new Error('offline'));
  });
  const controller = createController(fake.ports, { warmupBeats: 0 });
  await settleWithTasks(controller.start(), fake);

  fake.setNow(1000);
  await controller.sync('boundary');
  fake.setNow(2000);
  await controller.sync('boundary');
  fake.setNow(3000);
  await controller.sync('boundary');

  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.derived.beat, 3);
  assert.equal(snapshot.phase.kind, 'live');
  assert.equal(snapshot.phase.failures, 3);
  assert.equal(snapshot.phase.unreachable, true);
  controller.stop();
});

test('an inline document is frozen and never invokes fetchDoc', async () => {
  const doc = peopleDocument(1);
  const fake = fakePorts(() => {
    throw new Error('frozen mode fetched');
  });
  delete fake.ports.fetchDoc;
  const controller = createController(fake.ports, {
    inlineDoc: doc,
    warmupBeats: 0
  });

  await settleWithTasks(controller.start(), fake);
  fake.setNow(2000);
  await controller.sync('boundary');
  fake.setNow(3000);
  fake.show();
  await flushMicrotasks();

  assert.equal(controller.getSnapshot().frozen, true);
  assert.equal(controller.getSnapshot().derived.beat, 3);
  controller.stop();
});
