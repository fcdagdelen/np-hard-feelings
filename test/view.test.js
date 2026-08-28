import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { replay } from '../lib/reducer.js';
import {
  abstractValues,
  escapeHtml,
  evline,
  evlineChoice,
  nextBeatCountdown,
  revealTweet,
  statline,
  tableRows,
  tableRowsHtml,
  violationSentence,
} from '../lib/view.js';

function derivedWith(edges, overrides = {}) {
  const handles = [...new Set(edges.flatMap((edge) => [edge.a, edge.b]))];
  return {
    beat: 12,
    n: handles.length,
    m: edges.length,
    rhoHat: 0.5,
    collapsedAtBeat: null,
    maxWaitEver: null,
    persons: handles.map((handle, index) => ({
      handle,
      claimed: !edges.some((edge) => edge.suspended && edge.b === handle),
      struck: false,
      enrolledBeat: 0,
      claimedBeat: index,
      waitAtClaim: null,
      edgeIds: edges.filter((edge) => edge.a === handle || edge.b === handle).map((edge) => edge.id),
    })),
    edges: edges.map((edge) => ({
      createdBeat: 0,
      lastAttendedBeat: null,
      waitEndedBeat: null,
      ...edge,
    })),
    violations: edges.filter((edge) => !edge.suspended && edge.wait >= edge.f).map((edge) => edge.id),
    suspended: edges.filter((edge) => edge.suspended).map((edge) => edge.id),
    ...overrides,
  };
}

test('tableRows caps suspended rows at two and fills the rest from scheduled edges', () => {
  const state = derivedWith([
    { id: 0, a: 'a', b: 'u0', f: 1, wait: 100, suspended: true },
    { id: 1, a: 'a', b: 'u1', f: 1, wait: 90, suspended: true },
    { id: 2, a: 'a', b: 'u2', f: 1, wait: 80, suspended: true },
    { id: 3, a: 'a', b: 'b', f: 2, wait: 7, suspended: false },
    { id: 4, a: 'b', b: 'c', f: 3, wait: 6, suspended: false },
    { id: 5, a: 'c', b: 'd', f: 5, wait: 5, suspended: false },
    { id: 6, a: 'd', b: 'e', f: 8, wait: 4, suspended: false },
    { id: 7, a: 'e', b: 'f', f: 8, wait: 1, suspended: false },
  ]);
  const rows = tableRows(state);
  assert.equal(rows.length, 6);
  assert.equal(rows.filter((row) => row.suspended).length, 2);
  assert.deepEqual(rows.filter((row) => row.suspended).map((row) => row.id), [0, 1]);
  assert.deepEqual(rows.filter((row) => !row.suspended).map((row) => row.id), [3, 4, 5, 6]);
});

test('genesis table at beat 500 retains at least four scheduled rows', async () => {
  const doc = JSON.parse(await readFile(new URL('../state.json', import.meta.url), 'utf8'));
  const rows = tableRows(replay(doc, 500));
  assert.equal(rows.length, 6);
  assert.ok(rows.filter((row) => !row.suspended).length >= 4);
});

test('tableRows clamps waits and renders all three standings', () => {
  const state = derivedWith([
    { id: 0, a: 'safe', b: 'friend', f: 8, wait: 2, suspended: false },
    { id: 1, a: 'late', b: 'friend', f: 3, wait: 3, suspended: false },
    { id: 2, a: 'waiting', b: 'ghost', f: 5, wait: 105, suspended: true },
  ]);
  const rows = tableRows(state);
  assert.deepEqual(new Set(rows.map((row) => row.standing)), new Set([
    'SUSPENDED', 'IN VIOLATION', 'WITHIN CONTRACT',
  ]));
  assert.equal(rows.find((row) => row.id === 2).wait, '99+');
  assert.equal(rows.find((row) => row.id === 0).wait, '2');
});

test('table markup escapes every handle interpolation through escapeHtml', () => {
  const state = derivedWith([
    { id: 0, a: '<img>', b: 'a&b', f: 8, wait: 0, suspended: false },
  ]);
  const markup = tableRowsHtml(state);
  assert.doesNotMatch(markup, /<img>/);
  assert.match(markup, /@&lt;img&gt;/);
  assert.match(markup, /@a&amp;b/);
  assert.equal(escapeHtml('"<&\''), '&quot;&lt;&amp;&#39;');
});

test('statline and abstract values derive every displayed number', () => {
  const state = derivedWith([], {
    beat: 41,
    n: 16,
    m: 20,
    rhoHat: 13 / 15,
    violations: [2, 5],
  });
  assert.equal(
    statline(state),
    'ρ̂ = 0.87 · n = 16 · m = 20 · contracts in violation: 2',
  );
  assert.deepEqual(abstractValues(state), {
    n: '16', m: '20', rhoHat: '0.87', beat: '41',
    violation: '2 contracts stand in violation',
  });
});

test('violationSentence preserves exact zero, singular, and plural copy', () => {
  assert.equal(violationSentence({ violations: [] }), 'no contract stands in violation');
  assert.equal(violationSentence({ violations: [1] }), '1 contract stands in violation');
  assert.equal(violationSentence({ violations: [1, 2] }), '2 contracts stand in violation');
});

test('revealTweet joins two partners without a comma', () => {
  const state = { persons: [
    { handle: 'alpha', claimed: true },
    { handle: 'beta', claimed: true },
  ] };
  assert.equal(
    revealTweet('newcomer', [
      { id: 8, a: 'newcomer', b: 'beta', f: 5 },
      { id: 7, a: 'newcomer', b: 'alpha', f: 3 },
    ], state),
    'i have been entered into a polyamorous scheduling instance. the egregore has assigned me @alpha (every 3 beats) and @beta (every 5). i did not choose them. the schedule is periodic. we are all going to be fine. nphardfeelings.xyz',
  );
});

test('three-partner reveal reproduces Figure 2 sentence structure', () => {
  const state = { persons: [
    { handle: 'overcommitted', claimed: true },
    { handle: 'yoneda_emma', claimed: false },
    { handle: 'soft_bulletin', claimed: true },
  ] };
  assert.equal(
    revealTweet('pinwheel_stan', [
      { id: 0, a: 'pinwheel_stan', b: 'overcommitted', f: 3 },
      { id: 1, a: 'pinwheel_stan', b: 'yoneda_emma', f: 5 },
      { id: 2, a: 'pinwheel_stan', b: 'soft_bulletin', f: 5 },
    ], state),
    'i have been entered into a polyamorous scheduling instance. the egregore has assigned me @overcommitted (every 3 beats), @yoneda_emma (every 5), and @soft_bulletin (every 5). i did not choose them. one of them has not even joined. the schedule is periodic. we are all going to be fine. nphardfeelings.xyz',
  );
});

test('revealTweet spells one and two unclaimed conscription clauses exactly', () => {
  const edges = [
    { id: 0, a: 'new', b: 'a', f: 3 },
    { id: 1, a: 'new', b: 'b', f: 5 },
    { id: 2, a: 'new', b: 'c', f: 5 },
  ];
  assert.match(revealTweet({ who: 'new', edges, unclaimed: ['a'] }), / one of them has not even joined\./);
  assert.match(revealTweet({ who: 'new', edges, unclaimed: ['a', 'b'] }), / two of them have not even joined\./);
});

test('nextBeatCountdown rounds up seconds without timezone parsing', () => {
  const doc = { epoch: '1970-01-01T00:00:00Z', beat_seconds: 900 };
  assert.equal(nextBeatCountdown(doc, 0), 'next attendance in 15m 0s');
  assert.equal(nextBeatCountdown(doc, 7 * 60_000 + 48_000), 'next attendance in 7m 12s');
  assert.equal(nextBeatCountdown(doc, 899_001), 'next attendance in 0m 1s');
  assert.throws(
    () => nextBeatCountdown({ ...doc, epoch: '1970-01-01 00:00:00Z' }, 0),
    { code: 'EPOCH_FORMAT' },
  );
});

test('evline covers replay, malformed, deterministic status, and memory suffix', () => {
  const state = derivedWith([
    {
      id: 2,
      a: 'a',
      b: 'b',
      f: 3,
      wait: 0,
      suspended: false,
      lastAttendedBeat: 12,
    },
  ]);
  assert.equal(evline(state, { phase: 'replaying' }), 'replaying · beat 12');
  assert.equal(
    evline(state, { phase: 'error' }),
    'the instance is malformed. the egregore has been notified.',
  );
  assert.deepEqual(evlineChoice(state), evlineChoice(state));
  assert.equal(
    evline(state, { countdown: 'next attendance in 7m 12s', unreachable: true }),
    'beat 12 · next attendance in 7m 12s · the log is unreachable; running from memory',
  );
});
