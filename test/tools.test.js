import assert from 'node:assert/strict';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';

import { replay } from '../lib/reducer.js';
import {
  apply,
  applyFile,
  propose,
  runCeremonyCli,
  strike,
  strikeFile,
} from '../tools/ceremony.mjs';
import { drafts, runBotCli } from '../tools/bot.mjs';

const LOAD_DENOMINATOR = 55440;
const LOAD_CAP = 44352;
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => (
    rm(directory, { recursive: true, force: true })
  )));
});

function documentWith(events, overrides = {}) {
  return {
    version: 1,
    season: 1,
    redactions: 0,
    epoch: '1970-01-01T00:00:00Z',
    beat_seconds: 1,
    events,
    ...overrides,
  };
}

function enrolls(handles, claimed = true, beat = 0) {
  return handles.map((who) => ({ beat, t: 'enroll', who, claimed }));
}

function affectedLoadNums(state, handles) {
  const loads = new Map(handles.map((handle) => [handle, 0]));
  for (const edge of state.edges) {
    if (edge.suspended) continue;
    const term = LOAD_DENOMINATOR / edge.f;
    if (loads.has(edge.a)) loads.set(edge.a, loads.get(edge.a) + term);
    if (loads.has(edge.b)) loads.set(edge.b, loads.get(edge.b) + term);
  }
  return loads;
}

async function genesis() {
  return JSON.parse(await readFile(new URL('../state.json', import.meta.url), 'utf8'));
}

test('propose is deterministic against the committed fixed-seed golden', async () => {
  const [doc, golden] = await Promise.all([
    genesis(),
    readFile(new URL('./fixtures/proposal-seed-1.json', import.meta.url), 'utf8')
      .then(JSON.parse),
  ]);
  assert.deepEqual(
    propose(doc, { who: 'new_person', seed: 1, atBeat: 41 }),
    golden,
  );
  assert.deepEqual(
    propose(doc, { who: 'new_person', seed: 1, atBeat: 41 }),
    propose(doc, { who: 'new_person', seed: 1, atBeat: 41 }),
  );
});

test('proposal envelope has no stamped beats and never breaches affected-person cap', async () => {
  const doc = await genesis();
  const envelope = propose(doc, {
    who: '@Fresh_Entry',
    nominatedBy: '@lemma_local',
    seed: 19,
    atBeat: 41,
  });
  assert.equal(envelope.who, 'fresh_entry');
  assert.equal(envelope.nominatedBy, 'lemma_local');
  assert.equal(envelope.events[0].t, 'enroll');
  assert.equal(envelope.events[0].claimed, true);
  assert.ok(envelope.events.length >= 3 && envelope.events.length <= 4);
  assert.ok(envelope.events.every((event) => !Object.hasOwn(event, 'beat')));
  assert.equal(typeof envelope.reveal, 'string');

  const stamped = apply(doc, envelope, { beat: 42 });
  const state = replay(stamped, 42);
  const partners = envelope.events.slice(1).map((event) => event.b);
  for (const load of affectedLoadNums(state, [envelope.who, ...partners]).values()) {
    assert.ok(load <= LOAD_CAP, `${load} must not exceed ${LOAD_CAP}`);
  }
});

test('repeated proposals terminate as NO_FEASIBLE_PROPOSAL without a cap breach', async () => {
  let doc = await genesis();
  let exhausted = false;
  for (let index = 0; index < 100; index += 1) {
    const who = `entrant_${index}`;
    const beat = 42 + index;
    try {
      const envelope = propose(doc, { who, seed: index + 1, atBeat: beat - 1 });
      doc = apply(doc, envelope, { beat });
      const state = replay(doc, beat);
      const partners = envelope.events.slice(1).map((event) => event.b);
      for (const load of affectedLoadNums(state, [who, ...partners]).values()) {
        assert.ok(load <= LOAD_CAP);
      }
    } catch (error) {
      assert.equal(error.code, 'NO_FEASIBLE_PROPOSAL');
      exhausted = true;
      break;
    }
  }
  assert.equal(exhausted, true);
});

test('apply pins a beat, rejects out-of-order writes, validates envelopes, and replays', () => {
  const base = documentWith([
    ...enrolls(['a', 'b']),
  ]);
  const envelope = {
    who: 'new',
    nominatedBy: null,
    seed: 1,
    atBeat: 0,
    events: [
      { t: 'enroll', who: 'new', claimed: true },
      { t: 'assign', a: 'new', b: 'a', f: 8 },
    ],
    reveal: 'present',
  };
  const next = apply(base, envelope, { beat: 5 });
  assert.deepEqual(next.events.slice(-2).map((event) => event.beat), [5, 5]);
  assert.equal(replay(next, 5).persons.find((person) => person.handle === 'new').claimed, true);

  const future = documentWith([
    ...enrolls(['a', 'b']),
    { beat: 6, t: 'enroll', who: 'later', claimed: true },
  ]);
  assert.throws(() => apply(future, envelope, { beat: 5 }), { code: 'EVENT_ORDER_WRITE' });
  assert.throws(
    () => apply(base, { ...envelope, events: [{ ...envelope.events[0], beat: 2 }, envelope.events[1]] }, { beat: 5 }),
    { code: 'BAD_ENVELOPE' },
  );
  assert.throws(
    () => apply(base, {
      ...envelope,
      events: [
        envelope.events[0],
        envelope.events[1],
        { t: 'assign', a: 'new', b: 'a', f: 5 },
      ],
    }, { beat: 5 }),
    { code: 'DUPLICATE_ASSIGN' },
  );
});

test('apply rejects non-whitelisted envelope fields and preserves allowed metadata', () => {
  const base = documentWith(enrolls(['a']));
  const envelope = {
    who: 'new',
    nominatedBy: null,
    seed: 1,
    atBeat: 0,
    events: [
      { t: 'enroll', who: 'new', claimed: true, via: 'invite', cluster: 'north' },
      { t: 'assign', a: 'new', b: 'a', f: 8, cluster: 'north' },
    ],
    reveal: 'present',
  };

  assert.throws(
    () => apply(base, {
      ...envelope,
      events: [{ ...envelope.events[0], email: 'private@example.com' }, envelope.events[1]],
    }, { beat: 1 }),
    { code: 'BAD_ENVELOPE' },
  );

  const next = apply(base, envelope, { beat: 1 });
  assert.deepEqual(next.events.slice(-2), [
    {
      beat: 1,
      t: 'enroll',
      who: 'new',
      claimed: true,
      via: 'invite',
      cluster: 'north',
    },
    { beat: 1, t: 'assign', a: 'new', b: 'a', f: 8, cluster: 'north' },
  ]);
});

test('applyFile and strikeFile replace state atomically', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'nphf-tools-'));
  temporaryDirectories.push(directory);
  const stateFile = path.join(directory, 'state.json');
  const envelopeFile = path.join(directory, 'envelope.json');
  const base = documentWith(enrolls(['a']));
  const envelope = {
    who: 'new',
    nominatedBy: null,
    seed: 1,
    atBeat: 0,
    events: [
      { t: 'enroll', who: 'new', claimed: true },
      { t: 'assign', a: 'new', b: 'a', f: 8 },
    ],
    reveal: 'present',
  };
  await Promise.all([
    writeFile(stateFile, JSON.stringify(base), 'utf8'),
    writeFile(envelopeFile, JSON.stringify(envelope), 'utf8'),
  ]);
  await applyFile(stateFile, envelopeFile, { beat: 1 });
  const applied = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(applied.events.at(-1).beat, 1);
  assert.equal(applied.rev, 1);
  let warning = '';
  await strikeFile(stateFile, {
    who: 'new',
    beat: 2,
    stderr: { write(chunk) { warning += chunk; } },
  });
  const onDisk = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(onDisk.rev, 2);
  assert.equal(onDisk.redactions, 1);
  assert.match(JSON.stringify(onDisk), /struck-1/);
  assert.match(warning, /WARNING: STRIKE SUCCEEDED.*regenerate dist\/index\.html/);
});

test('strikeFile rebuilds dist without the struck handle', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'nphf-strike-dist-'));
  temporaryDirectories.push(temporaryRoot);
  const sourceDir = path.join(temporaryRoot, 'source');
  await cp(ROOT, sourceDir, { recursive: true });
  const stateFile = path.join(sourceDir, 'state.json');
  const [doc, sourcePage] = await Promise.all([
    readFile(stateFile, 'utf8').then(JSON.parse),
    readFile(path.join(sourceDir, 'index.html'), 'utf8'),
  ]);
  const who = doc.events
    .filter((event) => event.t === 'enroll')
    .map((event) => event.who)
    .find((handle) => !sourcePage.includes(handle));
  assert.ok(who, 'fixture needs a handle absent from static specimen copy');

  let warning = '';
  const next = await strikeFile(stateFile, {
    who,
    beat: 1,
    stderr: { write(chunk) { warning += chunk; } },
  });
  const output = await readFile(path.join(sourceDir, 'dist/index.html'), 'utf8');

  assert.equal(warning, '');
  assert.equal(next.rev, (doc.rev ?? 0) + 1);
  assert.equal(output.includes(who), false);
});

test('applyFile and strikeFile reject writes while the state lock is held', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'nphf-tools-'));
  temporaryDirectories.push(directory);
  const stateFile = path.join(directory, 'state.json');
  const envelopeFile = path.join(directory, 'envelope.json');
  const base = documentWith(enrolls(['a']));
  const envelope = {
    who: 'new',
    nominatedBy: null,
    seed: 1,
    atBeat: 0,
    events: [
      { t: 'enroll', who: 'new', claimed: true },
      { t: 'assign', a: 'new', b: 'a', f: 8 },
    ],
    reveal: 'present',
  };
  await Promise.all([
    writeFile(stateFile, JSON.stringify(base), 'utf8'),
    writeFile(envelopeFile, JSON.stringify(envelope), 'utf8'),
  ]);
  await mkdir(`${stateFile}.lock`);

  await assert.rejects(applyFile(stateFile, envelopeFile, { beat: 1 }), {
    code: 'STATE_LOCKED',
  });
  await assert.rejects(strikeFile(stateFile, { who: 'a', beat: 1 }), {
    code: 'STATE_LOCKED',
  });
  assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')), base);
});

test('strike redacts every identity occurrence and preserves replay modulo the rename', () => {
  const base = documentWith([
    ...enrolls(['alice', 'bob']),
    { beat: 0, t: 'assign', a: 'alice', b: 'bob', f: 3, cluster: 'alice' },
  ]);
  const originalVersion = base.version;
  const redacted = strike(base, { who: 'alice', beat: 5 });
  const unredacted = {
    ...base,
    events: [...base.events, { beat: 5, t: 'struck', who: 'alice' }],
  };
  assert.equal(redacted.version, originalVersion);
  assert.equal(redacted.redactions, 1);
  assert.equal(redacted.events.some((event) => (
    [event.who, event.a, event.b].includes('alice')
  )), false);
  assert.equal(redacted.events[2].cluster, 'alice');
  assert.match(JSON.stringify(redacted), /struck-1/);
  assert.deepEqual(replay(redacted, 5), replay(unredacted, 5));
  assert.doesNotThrow(() => replay(redacted, 5));
});

test('strike redacts only identity fields when a handle matches an event type', () => {
  const base = documentWith([
    { beat: 0, t: 'enroll', who: 'claim', claimed: true },
    { beat: 0, t: 'enroll', who: 'other', claimed: false },
    { beat: 0, t: 'assign', a: 'claim', b: 'other', f: 3, cluster: 'claim' },
    { beat: 1, t: 'claim', who: 'other', note: 'claim' },
  ]);
  const redacted = strike(base, { who: 'claim', beat: 2 });

  assert.deepEqual(redacted.events.map((event) => event.t), [
    'enroll',
    'enroll',
    'assign',
    'claim',
    'struck',
  ]);
  assert.equal(redacted.events[2].cluster, 'claim');
  assert.equal(redacted.events[3].note, 'claim');
  assert.doesNotThrow(() => replay(redacted, 2));
});

test('ceremony CLI proposal writes exactly one JSON document to stdout', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'nphf-cli-'));
  temporaryDirectories.push(directory);
  const stateFile = path.join(directory, 'state.json');
  await writeFile(stateFile, JSON.stringify(await genesis()), 'utf8');
  let output = '';
  const stdout = { write(chunk) { output += chunk; } };
  const result = await runCeremonyCli(
    ['propose', '--who', 'cli_entry', '--seed', '1', '--at-beat', '41'],
    { stateFile, stdout, now: 0 },
  );
  assert.deepEqual(JSON.parse(output), result);
  assert.equal(output.trim().split('\n').length, 1);
});

test('bot detects never-attended violation and record in fixed category order', () => {
  const doc = documentWith([
    ...enrolls(['a', 'b', 'c']),
    { beat: 0, t: 'assign', a: 'a', b: 'b', f: 1 },
    { beat: 0, t: 'assign', a: 'a', b: 'c', f: 2 },
  ]);
  const result = drafts(doc, { fromBeat: 0, toBeat: 2 });
  const atTwo = result.filter((draft) => draft.beat === 2);
  assert.deepEqual(atTwo.map((draft) => draft.type), ['violation-entered', 'record']);
  assert.equal(
    atTwo[0].text,
    'a ⇄ c have entered violation: 2 beats since they were assigned, 2 required. the schedule notes this without judgment.',
  );
  assert.equal(
    atTwo[1].text,
    'a new record: a ⇄ c have waited 2 beats. someone should attend to this. specifically a or c.',
  );
});

test('bot emits wait-ended drafts from claim waitAtClaim', () => {
  const doc = documentWith([
    { beat: 0, t: 'enroll', who: 'a', claimed: true },
    { beat: 0, t: 'enroll', who: 'b', claimed: false },
    { beat: 0, t: 'assign', a: 'a', b: 'b', f: 8 },
    { beat: 3, t: 'claim', who: 'b' },
  ]);
  const ended = drafts(doc, { fromBeat: 0, toBeat: 3 })
    .find((draft) => draft.type === 'wait-ended');
  assert.deepEqual(ended, {
    beat: 3,
    type: 'wait-ended',
    text: 'b claimed their spot after 2 beats. the wait is over. the wait is always over, eventually, one way or another.',
  });
});

test('a claim reset never produces a same-beat violation-entered draft', () => {
  const doc = documentWith([
    { beat: 0, t: 'enroll', who: 'a', claimed: true },
    { beat: 0, t: 'enroll', who: 'b', claimed: true },
    { beat: 0, t: 'enroll', who: 'c', claimed: false },
    { beat: 0, t: 'assign', a: 'a', b: 'b', f: 1 },
    { beat: 0, t: 'assign', a: 'a', b: 'c', f: 1 },
    { beat: 2, t: 'claim', who: 'c' },
  ]);
  const atClaim = drafts(doc, { fromBeat: 1, toBeat: 2 })
    .filter((draft) => draft.beat === 2);
  assert.ok(atClaim.some((draft) => draft.type === 'wait-ended'));
  assert.equal(atClaim.some((draft) => draft.type === 'violation-entered'), false);
});

test('bot detects genesis collapse when the output window begins at zero', () => {
  const doc = documentWith([
    ...enrolls(['a', 'b', 'c', 'd']),
    { beat: 0, t: 'assign', a: 'a', b: 'b', f: 2 },
    { beat: 0, t: 'assign', a: 'a', b: 'c', f: 2 },
    { beat: 0, t: 'assign', a: 'a', b: 'd', f: 12 },
  ]);
  const collapse = drafts(doc, { fromBeat: 0, toBeat: 0 });
  assert.deepEqual(collapse, [{
    beat: 0,
    type: 'collapse',
    text: 'the polycule has left the schedulable regime. ρ̂ = 1.08. this was foreseeable, and we foresaw it, and here we are.',
  }]);
  assert.deepEqual(drafts(doc, { fromBeat: 1, toBeat: 1 }), []);
});

test('bot milestone jump emits the complete 0.05 through 1.00 ladder once', () => {
  const partners = Array.from({ length: 12 }, (_, index) => `p${index}`);
  const doc = documentWith([
    ...enrolls(['hub', ...partners]),
    ...partners.map((partner) => ({ beat: 1, t: 'assign', a: 'hub', b: partner, f: 12 })),
  ]);
  const milestones = drafts(doc, { fromBeat: 0, toBeat: 1 })
    .filter((draft) => draft.type === 'milestone');
  assert.equal(milestones.length, 20);
  assert.deepEqual(
    milestones.map((draft) => draft.text.match(/reached (\d+\.\d+)/)[1]),
    Array.from({ length: 20 }, (_, index) => ((index + 1) * 0.05).toFixed(2)),
  );
});

test('bot emits quiet-day only when a 96-beat window had no other drafts', () => {
  const quiet = drafts(documentWith(enrolls(['a'])), { fromBeat: 0, toBeat: 96 });
  assert.deepEqual(quiet, [{
    beat: 96,
    type: 'quiet-day',
    text: 'beat 96. all contracts held. nobody did anything wrong today, mathematically.',
  }]);
});

test('bot fromBeat filters printing rather than detector history', async () => {
  const doc = await genesis();
  const full = drafts(doc, { fromBeat: 0, toBeat: 500 })
    .filter((draft) => draft.beat > 400);
  const tail = drafts(doc, { fromBeat: 400, toBeat: 500 });
  assert.deepEqual(tail, full);
});

test('bot CLI emits JSON lines in detector order', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'nphf-bot-'));
  temporaryDirectories.push(directory);
  const stateFile = path.join(directory, 'state.json');
  const doc = documentWith([
    ...enrolls(['a', 'b', 'c']),
    { beat: 0, t: 'assign', a: 'a', b: 'b', f: 1 },
    { beat: 0, t: 'assign', a: 'a', b: 'c', f: 2 },
  ]);
  await writeFile(stateFile, JSON.stringify(doc), 'utf8');
  let output = '';
  const result = await runBotCli(
    ['drafts', '--from-beat', '0', '--to-beat', '2'],
    { stateFile, stdout: { write(chunk) { output += chunk; } } },
  );
  assert.deepEqual(
    output.trim().split('\n').map(JSON.parse),
    result,
  );
});
