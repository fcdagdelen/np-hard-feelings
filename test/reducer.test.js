import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { applyEventsAt, beatAt, replay, tick } from '../lib/reducer.js';

const GENESIS = JSON.parse(
  readFileSync(fileURLToPath(new URL('../state.json', import.meta.url)), 'utf8'),
);

function fixture(events = [], overrides = {}) {
  return {
    version: 1,
    rev: 0,
    season: 1,
    redactions: 0,
    epoch: '2026-08-27T00:00:00Z',
    beat_seconds: 900,
    events,
    ...overrides,
  };
}

function enroll(who, claimed = true, beat = 0) {
  return { beat, t: 'enroll', who, claimed };
}

function assign(a, b, f, beat = 0) {
  return { beat, t: 'assign', a, b, f };
}

function jsonClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertJsonState(state) {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(state)), state);
  return state;
}

function assertCode(code, operation) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, code);
    return true;
  });
}

function freezeRecursively(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeRecursively(child);
    Object.freeze(value);
  }
  return value;
}

function attendedAt(state, beat) {
  return state.edges
    .filter((edge) => edge.lastAttendedBeat === beat)
    .map((edge) => edge.id);
}

test('replay is deterministic and every produced state is a JSON value', () => {
  const first = assertJsonState(replay(GENESIS, 500));
  const second = assertJsonState(replay(GENESIS, 500));
  assert.deepStrictEqual(first, second);
  assert.deepStrictEqual(Object.keys(first), [
    'beat',
    'n',
    'm',
    'rhoHat',
    'collapsedAtBeat',
    'maxWaitEver',
    'persons',
    'edges',
    'violations',
    'suspended',
  ]);
});

test('replay equals the defining applyEventsAt then tick fold', () => {
  const doc = fixture([
    enroll('a', true),
    enroll('b', false),
    assign('a', 'b', 3),
    { beat: 4, t: 'claim', who: 'b' },
    enroll('c', true, 7),
    assign('a', 'c', 5, 7),
    { beat: 10, t: 'struck', who: 'b' },
  ]);
  const targetBeat = 14;
  let folded = assertJsonState(replay(doc, 0));
  for (let current = 1; current <= targetBeat; current += 1) {
    const applied = assertJsonState(applyEventsAt(folded, doc, current));
    assert.equal(applied.beat, current - 1);
    folded = assertJsonState(tick(applied));
  }
  assert.deepStrictEqual(folded, assertJsonState(replay(doc, targetBeat)));
});

test('rev is optional nonnegative integer metadata with default-zero semantics', () => {
  const events = [enroll('a')];
  const withZero = fixture(events);
  const withoutRev = { ...withZero };
  delete withoutRev.rev;

  assert.deepStrictEqual(replay(withoutRev, 3), replay(withZero, 3));
  assert.deepStrictEqual(replay(fixture(events, { rev: 7 }), 3), replay(withZero, 3));

  for (const rev of [-1, 1.5, '0', null, undefined]) {
    assertCode('REV', () => replay(fixture(events, { rev }), 0));
  }
});

test('applyEventsAt and tick accept recursively frozen inputs without mutation', () => {
  const doc = freezeRecursively(fixture([
    enroll('a'),
    enroll('b', false),
    assign('a', 'b', 2),
    { beat: 1, t: 'claim', who: 'b' },
  ]));
  const genesis = freezeRecursively(replay(doc, 0));
  const beforeDoc = JSON.stringify(doc);
  const beforeState = JSON.stringify(genesis);

  const applied = assertJsonState(applyEventsAt(genesis, doc, 1));
  const advanced = assertJsonState(tick(freezeRecursively(applied)));

  assert.equal(JSON.stringify(doc), beforeDoc);
  assert.equal(JSON.stringify(genesis), beforeState);
  assert.equal(advanced.beat, 1);
});

test('violation begins exactly when a scheduled edge reaches wait == f', () => {
  const doc = fixture([
    enroll('hub'),
    enroll('urgent'),
    enroll('slow'),
    assign('hub', 'urgent', 1),
    assign('hub', 'slow', 12),
  ]);

  for (let beat = 0; beat <= 11; beat += 1) {
    const state = assertJsonState(replay(doc, beat));
    assert.equal(state.violations.includes(1), false, `unexpected at beat ${beat}`);
  }
  const boundary = assertJsonState(replay(doc, 12));
  assert.equal(boundary.edges.find((edge) => edge.id === 1).wait, 12);
  assert.equal(boundary.violations.includes(1), true);

  assert.equal(
    Array.from({ length: 64 }, (_, offset) => replay(GENESIS, offset + 1))
      .some((state) => state.violations.length >= 1),
    true,
  );
  assert.equal(replay(GENESIS, 8).violations.length >= 1, true);
});

test('suspended edges starve but never enter matching, rhoHat, violations, or records', () => {
  const doc = fixture([
    enroll('claimed'),
    enroll('waiting', false),
    assign('claimed', 'waiting', 2),
  ]);
  const state = assertJsonState(replay(doc, 20));
  assert.equal(state.edges[0].wait, 20);
  assert.equal(state.edges[0].lastAttendedBeat, null);
  assert.equal(state.edges[0].suspended, true);
  assert.deepStrictEqual(state.suspended, [0]);
  assert.deepStrictEqual(state.violations, []);
  assert.equal(state.rhoHat, 0);
  assert.equal(state.maxWaitEver, null);
});

test('claim records and resets the ended wait, then becomes matchable in that beat', () => {
  const doc = fixture([
    enroll('a'),
    enroll('b', false),
    assign('a', 'b', 2),
    { beat: 2, t: 'claim', who: 'b' },
  ]);
  const before = assertJsonState(replay(doc, 1));
  assert.equal(before.edges[0].lastAttendedBeat, null);
  assert.equal(before.edges[0].wait, 1);

  const applied = assertJsonState(applyEventsAt(before, doc, 2));
  assert.equal(applied.beat, 1);
  assert.equal(applied.edges[0].wait, 0);
  assert.equal(applied.edges[0].waitEndedBeat, 2);
  assert.equal(applied.suspended.length, 0);

  const claimed = assertJsonState(tick(applied));
  const person = claimed.persons.find((candidate) => candidate.handle === 'b');
  assert.equal(person.claimed, true);
  assert.equal(person.claimedBeat, 2);
  assert.equal(person.waitAtClaim, 1);
  assert.equal(claimed.edges[0].wait, 0);
  assert.equal(claimed.edges[0].lastAttendedBeat, 2);
  assert.equal(claimed.edges[0].waitEndedBeat, 2);
});

test('claim with no incident edges records an explicit null waitAtClaim', () => {
  const doc = fixture([
    enroll('solo', false),
    { beat: 1, t: 'claim', who: 'solo' },
  ]);
  const state = assertJsonState(replay(doc, 1));
  assert.equal(state.persons[0].waitAtClaim, null);
  assert.equal(state.persons[0].claimedBeat, 1);
});

test('strike removes the person and every incident edge while retiring edge ids', () => {
  const doc = fixture([
    enroll('a'),
    enroll('b'),
    enroll('c', false),
    assign('a', 'b', 3),
    assign('a', 'c', 5),
    { beat: 2, t: 'struck', who: 'a' },
    enroll('d', true, 3),
    assign('b', 'd', 8, 3),
  ]);
  const before = replay(doc, 1);
  assert.equal(before.m, 2);
  assert.deepStrictEqual(before.suspended, [1]);

  const after = assertJsonState(replay(doc, 3));
  assert.equal(after.persons.some((person) => person.handle === 'a'), false);
  assert.equal(after.n, 3);
  assert.equal(after.m, 1);
  assert.deepStrictEqual(after.edges.map((edge) => edge.id), [2]);
  assert.deepStrictEqual(after.suspended, []);
  assert.deepStrictEqual(after.violations, []);
  assert.equal(after.persons.every((person) => !person.edgeIds.includes(0)), true);
  assert.equal(after.persons.every((person) => !person.edgeIds.includes(1)), true);
});

test('assigning a struck person is distinct from assigning an unknown person', () => {
  const struckDoc = fixture([
    enroll('a'),
    enroll('b'),
    { beat: 1, t: 'struck', who: 'a' },
    assign('a', 'b', 3, 2),
  ]);
  assertCode('STRUCK_PERSON', () => replay(struckDoc, 2));

  const unknownDoc = fixture([enroll('b'), assign('missing', 'b', 3, 1)]);
  assertCode('UNKNOWN_PERSON', () => replay(unknownDoc, 1));
});

test('collapse is strict, stamped after an event batch, permanent, and does not stop ticks', () => {
  const exactOne = fixture([
    enroll('a'),
    enroll('b'),
    enroll('c'),
    assign('a', 'b', 2),
    assign('a', 'c', 2),
  ]);
  const boundary = assertJsonState(replay(exactOne, 4));
  assert.equal(boundary.rhoHat, 1);
  assert.equal(boundary.collapsedAtBeat, null);

  const genesisCollapse = fixture([
    ...exactOne.events,
    enroll('d'),
    assign('a', 'd', 12),
  ]);
  const collapsedAtZero = assertJsonState(replay(genesisCollapse, 3));
  assert.equal(collapsedAtZero.collapsedAtBeat, 0);
  assert.equal(collapsedAtZero.beat, 3);
  assert.equal(collapsedAtZero.rhoHat > 1, true);

  const laterCollapse = fixture([
    enroll('a'),
    enroll('b'),
    enroll('c'),
    enroll('d'),
    assign('a', 'b', 2),
    assign('a', 'c', 2, 3),
    assign('a', 'd', 12, 3),
  ]);
  const justBefore = replay(laterCollapse, 2);
  assert.equal(justBefore.collapsedAtBeat, null);
  const applied = applyEventsAt(justBefore, laterCollapse, 3);
  assert.equal(applied.collapsedAtBeat, 3);
  assert.equal(applied.beat, 2);
  const continuing = assertJsonState(replay(laterCollapse, 7));
  assert.equal(continuing.collapsedAtBeat, 3);
  assert.equal(continuing.beat, 7);
});

test('maxWaitEver is scheduled-only, strict-increase, earliest-on-tie history', () => {
  const doc = fixture([
    enroll('hub'),
    enroll('fast'),
    enroll('left'),
    enroll('right'),
    assign('hub', 'fast', 1),
    assign('hub', 'left', 12),
    assign('hub', 'right', 12),
  ]);
  const one = replay(doc, 1);
  assert.deepStrictEqual(one.maxWaitEver, { edgeId: 1, wait: 1, beat: 1 });
  const two = replay(doc, 2);
  assert.deepStrictEqual(two.maxWaitEver, { edgeId: 1, wait: 2, beat: 2 });
});

test('known validation failures use their pinned codes', async (t) => {
  const cases = [
    ['DUPLICATE_ENROLL', fixture([enroll('a'), enroll('a')]), 0],
    ['BAD_CLAIM', fixture([{ beat: 0, t: 'claim', who: 'a' }]), 0],
    ['BAD_CLAIM', fixture([enroll('a'), { beat: 1, t: 'claim', who: 'a' }]), 1],
    ['BAD_STRIKE', fixture([{ beat: 0, t: 'struck', who: 'a' }]), 0],
    ['BAD_STRIKE', fixture([
      enroll('a'),
      { beat: 1, t: 'struck', who: 'a' },
      { beat: 2, t: 'struck', who: 'a' },
    ]), 2],
    ['SELF_ASSIGN', fixture([enroll('a'), assign('a', 'a', 2)]), 0],
    ['DUPLICATE_ASSIGN', fixture([
      enroll('a'),
      enroll('b'),
      assign('a', 'b', 2),
      assign('b', 'a', 3),
    ]), 0],
    ['UNKNOWN_PERSON', fixture([enroll('a'), assign('a', 'b', 2)]), 0],
    ['STRUCK_PERSON', fixture([
      enroll('a'),
      enroll('b'),
      { beat: 1, t: 'struck', who: 'a' },
      assign('a', 'b', 2, 2),
    ]), 2],
    ['F_RANGE', fixture([assign('a', 'b', 0)]), 0],
    ['EPOCH_FORMAT', fixture([], { epoch: '2026-08-27 00:00:00Z' }), 0],
    ['BEAT_SECONDS', fixture([], { beat_seconds: 0 }), 0],
    ['EVENT_ORDER', fixture([enroll('a', true, 2), enroll('b', true, 1)]), 2],
    ['EVENT_TYPE', fixture([{ beat: 0, t: 'future-event' }]), 0],
    ['HANDLE', fixture([enroll('@a')]), 0],
    ['VERSION', fixture([], { version: 2 }), 0],
  ];

  for (const [code, doc, target] of cases) {
    await t.test(code, () => assertCode(code, () => replay(doc, target)));
  }

  assertCode('BEAT_RANGE', () => replay(fixture(), -1));
  assertCode('BEAT_RANGE', () => replay(fixture(), 10_000_001));
  assertCode('APPLY_BEAT', () => applyEventsAt(replay(fixture(), 0), fixture(), 2));
});

test('EVENT_ORDER identifies the offending event index', () => {
  assert.throws(
    () => replay(fixture([enroll('a'), { beat: -1, t: 'claim', who: 'a' }]), 0),
    (error) => {
      assert.deepStrictEqual(error, { code: 'EVENT_ORDER', eventIndex: 1 });
      return true;
    },
  );
});

test('the plain handle grammar applies uniformly to genesis handles', () => {
  assert.doesNotThrow(() => replay(fixture([enroll('roaming_vertex')]), 0));
  assertCode('HANDLE', () => replay(fixture([enroll('abcdefghijklmnop')]), 0));
  assertCode('HANDLE', () => replay(fixture([enroll('Wandering')]), 0));
  assertCode('HANDLE', () => replay(fixture([enroll('struck-01')]), 0));
});

test('a redacted struck-K handle is ordinary reducer data', () => {
  const living = assertJsonState(replay(fixture([enroll('struck-1', false)]), 5));
  assert.equal(living.persons[0].handle, 'struck-1');
  assert.equal(living.persons[0].claimed, false);

  const removed = assertJsonState(replay(fixture([
    enroll('struck-2'),
    { beat: 1, t: 'struck', who: 'struck-2' },
  ]), 1));
  assert.equal(removed.n, 0);
});

test('redaction erases the old identity reservation, allowing a fresh enrollment', () => {
  const doc = fixture([
    enroll('struck-1'),
    { beat: 1, t: 'struck', who: 'struck-1' },
    enroll('fresh', true, 2),
  ], { redactions: 1 });
  const state = assertJsonState(replay(doc, 2));
  assert.deepStrictEqual(state.persons.map((person) => person.handle), ['fresh']);
});

test('unknown event fields, including reserved cluster, have no semantics', () => {
  const events = [
    enroll('a'),
    enroll('b', false),
    assign('a', 'b', 3),
    { beat: 2, t: 'claim', who: 'b' },
  ];
  const plain = fixture(events);
  const enriched = fixture(events.map((event) => ({
    ...event,
    cluster: 'x',
    ignored: { nested: true },
  })));
  assert.deepStrictEqual(replay(enriched, 10), replay(plain, 10));
});

test('genesis reproduces the mock and its exact claimed-only integer load', () => {
  const state = assertJsonState(replay(GENESIS, 41));
  assert.equal(state.n, 16);
  assert.equal(state.m, 20);
  assert.deepStrictEqual(state.edges.map((edge) => edge.id), [...Array(20).keys()]);

  const claimed = new Set(
    GENESIS.events
      .filter((event) => event.t === 'enroll' && event.claimed === true)
      .map((event) => event.who),
  );
  const integerLoads = new Map([...claimed].map((handle) => [handle, 0]));
  for (const event of GENESIS.events) {
    if (event.t !== 'assign' || !claimed.has(event.a) || !claimed.has(event.b)) continue;
    const contribution = 55440 / event.f;
    integerLoads.set(event.a, integerLoads.get(event.a) + contribution);
    integerLoads.set(event.b, integerLoads.get(event.b) + contribution);
  }
  const maxLoad = Math.max(...integerLoads.values());
  assert.equal(state.rhoHat, maxLoad / 55440);
  assert.equal(integerLoads.get('proofbyvibes') / 55440, 13 / 15);
  assert.equal(integerLoads.get('fig_theorem') / 55440, 5 / 6);
  assert.equal(state.rhoHat, 13 / 15);
});

test('beatAt uses the strict UTC grammar and exact Date.UTC-compatible milliseconds', () => {
  const knownEpochMs = 1_787_788_800_000;
  assert.equal(beatAt(GENESIS, knownEpochMs), 0);
  assert.equal(beatAt(GENESIS, knownEpochMs - 1), 0);
  assert.equal(beatAt(GENESIS, knownEpochMs + 900_000), 1);
  assert.equal(beatAt(GENESIS, knownEpochMs + 1_800_123), 2);
  assertCode('UNIX_MS', () => beatAt(GENESIS, Number.NaN));
  assertCode('UNIX_MS', () => beatAt(GENESIS, Number.POSITIVE_INFINITY));
  assertCode('EPOCH_FORMAT', () => beatAt(fixture([], {
    epoch: '2026-08-27T00:00:00',
  }), knownEpochMs));
  assertCode('EPOCH_FORMAT', () => beatAt(fixture([], {
    epoch: '2026-08-27 00:00:00Z',
  }), knownEpochMs));

  const fractional = fixture([], { epoch: '2026-08-27T00:00:00.12Z' });
  assert.equal(beatAt(fractional, knownEpochMs + 120), 0);
});

test('matching total order is independent of candidate input order', () => {
  const doc = fixture([
    enroll('a'),
    enroll('b'),
    enroll('c'),
    enroll('d'),
    assign('a', 'b', 3),
    assign('a', 'c', 3),
    assign('b', 'd', 3),
    assign('c', 'd', 3),
  ]);
  const canonical = replay(doc, 0);
  const shuffled = jsonClone(canonical);
  shuffled.edges.reverse();

  const canonicalTick = assertJsonState(tick(canonical));
  const shuffledTick = assertJsonState(tick(shuffled));
  assert.deepStrictEqual(attendedAt(shuffledTick, 1), attendedAt(canonicalTick, 1));
  assert.deepStrictEqual(shuffledTick, canonicalTick);
});

test('equal urgency is broken directly by ascending edge id', async () => {
  const doc = fixture([
    enroll('a'),
    enroll('b'),
    enroll('c'),
    enroll('d'),
    assign('a', 'b', 3),
    assign('a', 'c', 3),
    assign('b', 'd', 3),
  ]);
  const state = replay(doc, 0);
  for (const edge of state.edges.slice(1)) {
    assert.equal(
      (state.edges[0].wait + 1) * edge.f,
      (edge.wait + 1) * state.edges[0].f,
    );
  }

  const source = readFileSync(
    fileURLToPath(new URL('../lib/reducer.js', import.meta.url)),
    'utf8',
  );
  const instrumented = `${source}\nexport { reducerUrgencyOrder };`;
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(instrumented).toString('base64')}`;
  const { reducerUrgencyOrder } = await import(moduleUrl);
  assert.equal(reducerUrgencyOrder(state.edges[0], state.edges[1]), -1);
  assert.equal(reducerUrgencyOrder(state.edges[1], state.edges[0]), 1);

  const reversed = jsonClone(state);
  reversed.edges.reverse();
  assert.deepStrictEqual(reversed.edges.map((edge) => edge.id), [2, 1, 0]);

  const next = assertJsonState(tick(reversed));
  assert.deepStrictEqual(attendedAt(next, 1), [0]);
  assert.deepStrictEqual(
    next.edges.map((edge) => [edge.id, edge.wait, edge.lastAttendedBeat]),
    [[0, 0, 1], [1, 1, null], [2, 1, null]],
  );
});

test('persons retain enrollment/log order and edge references stay sorted', () => {
  const doc = fixture([
    enroll('first'),
    enroll('second'),
    assign('first', 'second', 5),
    enroll('third', true, 2),
    assign('first', 'third', 3, 2),
  ]);
  const state = assertJsonState(replay(doc, 2));
  assert.deepStrictEqual(
    state.persons.map((person) => person.handle),
    ['first', 'second', 'third'],
  );
  assert.deepStrictEqual(
    state.persons.find((person) => person.handle === 'first').edgeIds,
    [0, 1],
  );
});
