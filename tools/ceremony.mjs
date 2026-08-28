import { mkdirSync, rmdirSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { beatAt, replay } from '../lib/reducer.js';
import { revealTweet } from '../lib/view.js';
import { build } from './build.mjs';

const CEREMONY_LOAD_DENOMINATOR = 55440;
const CEREMONY_LOAD_CAP = 44352;
const CEREMONY_FREQUENCIES = [8, 5, 3, 2];
const CEREMONY_DRAW_BUDGET = 64;
const CEREMONY_HANDLE_RE = /^[a-z0-9_]{1,15}$/;
const CEREMONY_STRUCK_RE = /^struck-[1-9][0-9]*$/;
const CEREMONY_STATE_PATH = fileURLToPath(new URL('../state.json', import.meta.url));
const CEREMONY_ENROLL_KEYS = new Set(['t', 'who', 'claimed', 'via', 'cluster']);
const CEREMONY_ASSIGN_KEYS = new Set(['t', 'a', 'b', 'f', 'cluster']);
let ceremonyTempOrdinal = 0;

function ceremonyError(code, details = {}) {
  const error = new Error(code);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function ceremonyClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function ceremonyMulberry32(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let mixed = value;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function ceremonyLoadMap(derived) {
  const loads = new Map(derived.persons.map((person) => [person.handle, 0]));
  for (const edge of derived.edges) {
    if (edge.suspended) continue;
    const term = CEREMONY_LOAD_DENOMINATOR / edge.f;
    loads.set(edge.a, (loads.get(edge.a) ?? 0) + term);
    loads.set(edge.b, (loads.get(edge.b) ?? 0) + term);
  }
  return loads;
}

function ceremonyKnownHandle(doc, handle) {
  return doc.events.some((event) => event.t === 'enroll' && event.who === handle);
}

function ceremonyNormalizeExistingHandle(doc, value) {
  if (typeof value !== 'string') throw ceremonyError('HANDLE');
  const normalized = value.trim().replace(/^@/, '').toLowerCase();
  if (ceremonyKnownHandle(doc, normalized)) return normalized;
  return normalizeHandle(value, { allowStruck: true });
}

function ceremonyIsCanonicalStoredHandle(doc, value) {
  if (typeof value !== 'string') return false;
  try {
    if (normalizeHandle(value, { allowStruck: true }) === value) return true;
  } catch {
    // Fall through to the one already-published legacy spelling.
  }
  return ceremonyKnownHandle(doc, value)
    && ceremonyNormalizeExistingHandle(doc, value) === value;
}

function ceremonyAppearsAsHandle(doc, handle) {
  return doc.events.some((event) => (
    event.who === handle || event.a === handle || event.b === handle
  ));
}

function ceremonyRedactIdentityFields(events, from, to) {
  const identityFields = new Set(['who', 'a', 'b']);
  return events.map((event) => Object.fromEntries(
    Object.entries(event).map(([key, value]) => [
      key,
      identityFields.has(key) && value === from ? to : value,
    ]),
  ));
}

function ceremonyLastEventBeat(doc) {
  return doc.events.length === 0 ? 0 : doc.events.at(-1).beat;
}

function ceremonyWriteBeat(doc, requestedBeat, now) {
  const beat = requestedBeat ?? beatAt(doc, now) + 1;
  if (!Number.isSafeInteger(beat) || beat <= 0 || beat < ceremonyLastEventBeat(doc)) {
    throw ceremonyError('EVENT_ORDER_WRITE');
  }
  return beat;
}

function ceremonyAffectedLoads(derived, handles) {
  const loads = ceremonyLoadMap(derived);
  for (const handle of handles) {
    if ((loads.get(handle) ?? 0) > CEREMONY_LOAD_CAP) {
      throw ceremonyError('CAP', { who: handle });
    }
  }
}

function ceremonyValidateEnvelopeEventFields(event, allowedKeys, optionalStringFields) {
  if (
    Reflect.ownKeys(event).some((key) => (
      typeof key !== 'string' || !allowedKeys.has(key)
    ))
  ) {
    throw ceremonyError('BAD_ENVELOPE');
  }
  for (const field of optionalStringFields) {
    if (
      Object.hasOwn(event, field)
      && (typeof event[field] !== 'string' || event[field].length > 32)
    ) {
      throw ceremonyError('BAD_ENVELOPE');
    }
  }
}

function ceremonyPersistEnvelopeEvents(enroll, assignments, beat) {
  const persistedEnroll = {
    beat,
    t: 'enroll',
    who: enroll.who,
    claimed: true,
  };
  if (Object.hasOwn(enroll, 'via')) persistedEnroll.via = enroll.via;
  if (Object.hasOwn(enroll, 'cluster')) persistedEnroll.cluster = enroll.cluster;

  const persistedAssignments = assignments.map((event) => {
    const persisted = {
      beat,
      t: 'assign',
      a: event.a,
      b: event.b,
      f: event.f,
    };
    if (Object.hasOwn(event, 'cluster')) persisted.cluster = event.cluster;
    return persisted;
  });
  return [persistedEnroll, ...persistedAssignments];
}

function ceremonyValidateEnvelope(doc, envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw ceremonyError('BAD_ENVELOPE');
  }
  const { who, events } = envelope;
  if (
    typeof who !== 'string'
    || normalizeHandle(who, { allowStruck: false }) !== who
    || ceremonyKnownHandle(doc, who)
    || !Number.isSafeInteger(envelope.seed)
    || !Number.isSafeInteger(envelope.atBeat)
    || envelope.atBeat < 0
    || typeof envelope.reveal !== 'string'
    || !(
      envelope.nominatedBy === null
      || ceremonyIsCanonicalStoredHandle(doc, envelope.nominatedBy)
    )
    || !Array.isArray(events)
    || events.length < 2
    || events.length > 4
  ) {
    throw ceremonyError('BAD_ENVELOPE');
  }
  const [enroll, ...assignments] = events;
  if (
    !enroll
    || typeof enroll !== 'object'
    || Array.isArray(enroll)
    || enroll.t !== 'enroll'
    || enroll.who !== who
    || enroll.claimed !== true
    || assignments.length < 1
    || assignments.length > 3
  ) {
    throw ceremonyError('BAD_ENVELOPE');
  }
  ceremonyValidateEnvelopeEventFields(
    enroll,
    CEREMONY_ENROLL_KEYS,
    ['via', 'cluster'],
  );
  for (const event of assignments) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw ceremonyError('BAD_ENVELOPE');
    }
    ceremonyValidateEnvelopeEventFields(event, CEREMONY_ASSIGN_KEYS, ['cluster']);
    const canonicalA = ceremonyIsCanonicalStoredHandle(doc, event.a);
    const canonicalB = ceremonyIsCanonicalStoredHandle(doc, event.b);
    if (
      event.t !== 'assign'
      || !canonicalA
      || !canonicalB
      || (event.a !== who && event.b !== who)
      || event.a === event.b
      || !Number.isInteger(event.f)
      || event.f < 1
      || event.f > 12
    ) {
      throw ceremonyError('BAD_ENVELOPE');
    }
  }
  return {
    who,
    enroll,
    assignments,
    affected: new Set([who, ...assignments.map((event) => (
      event.a === who ? event.b : event.a
    ))]),
  };
}

async function ceremonyReadJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function ceremonyAtomicWrite(file, value) {
  ceremonyTempOrdinal += 1;
  const temp = resolve(
    dirname(file),
    `.${fileURLToPath(pathToFileURL(file)).split('/').at(-1)}.${process.pid}.${ceremonyTempOrdinal}.tmp`,
  );
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rename(temp, file);
  } catch (error) {
    try {
      const { unlink } = await import('node:fs/promises');
      await unlink(temp);
    } catch {
      // The rename may already have consumed the temporary file.
    }
    throw error;
  }
}

function ceremonyAcquireStateLock(stateFile) {
  const lockFile = `${stateFile}.lock`;
  try {
    mkdirSync(lockFile);
  } catch (error) {
    if (error?.code === 'EEXIST') throw ceremonyError('STATE_LOCKED');
    throw error;
  }
  return () => rmdirSync(lockFile);
}

function ceremonyParseInteger(value, flag) {
  if (!/^-?\d+$/.test(value ?? '')) throw ceremonyError('ARGUMENT', { flag });
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw ceremonyError('ARGUMENT', { flag });
  return number;
}

function ceremonyParseArgs(argv) {
  const [command, ...tokens] = argv;
  const options = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith('--') || index + 1 >= tokens.length) {
      throw ceremonyError('ARGUMENT', { flag: token });
    }
    const name = token.slice(2);
    if (Object.hasOwn(options, name)) throw ceremonyError('ARGUMENT', { flag: token });
    options[name] = tokens[index + 1];
    index += 1;
  }
  return { command, options };
}

export function normalizeHandle(value, { allowStruck = true } = {}) {
  if (typeof value !== 'string') throw ceremonyError('HANDLE');
  const normalized = value.trim().replace(/^@/, '').toLowerCase();
  if (
    !CEREMONY_HANDLE_RE.test(normalized)
    && !(allowStruck && CEREMONY_STRUCK_RE.test(normalized))
  ) {
    throw ceremonyError('HANDLE');
  }
  if (!allowStruck && normalized.startsWith('struck-')) throw ceremonyError('HANDLE');
  return normalized;
}

/** Create a deterministic, cap-safe ceremony proposal without mutating doc. */
export function propose(doc, options = {}) {
  const who = normalizeHandle(options.who, { allowStruck: false });
  const nominatedBy = options.nominatedBy == null
    ? null
    : ceremonyNormalizeExistingHandle(doc, options.nominatedBy);
  const seed = options.seed ?? 1;
  if (!Number.isSafeInteger(seed)) throw ceremonyError('SEED');
  const atBeat = options.atBeat ?? beatAt(doc, options.now ?? Date.now());
  if (!Number.isSafeInteger(atBeat) || atBeat < 0) throw ceremonyError('BEAT');
  if (ceremonyKnownHandle(doc, who)) throw ceremonyError('DUPLICATE_ENROLL');

  const derived = replay(doc, atBeat);
  const baseLoads = ceremonyLoadMap(derived);
  const minimumTerm = CEREMONY_LOAD_DENOMINATOR / CEREMONY_FREQUENCIES[0];
  const pool = derived.persons.filter((person) => (
    person.claimed
    && person.handle !== who
    && (baseLoads.get(person.handle) ?? 0) <= CEREMONY_LOAD_CAP - minimumTerm
  )).map((person) => person.handle);
  if (nominatedBy !== null && !pool.includes(nominatedBy)) {
    throw ceremonyError('NOMINATOR_INELIGIBLE');
  }

  const random = ceremonyMulberry32(seed);
  const partners = nominatedBy === null ? [] : [nominatedBy];
  const dropped = new Set();
  const assignments = [];
  const addedLoads = new Map([[who, 0]]);
  let draws = 0;

  const canStop = () => assignments.length >= 2;
  const beforeDraw = () => {
    if (draws >= CEREMONY_DRAW_BUDGET) {
      if (canStop()) return false;
      throw ceremonyError('NO_FEASIBLE_PROPOSAL');
    }
    return true;
  };
  const draw = () => {
    if (!beforeDraw()) return null;
    draws += 1;
    return random();
  };

  while (assignments.length < 3) {
    if (partners.length <= assignments.length) {
      const remaining = pool.filter((partner) => (
        !partners.includes(partner) && !dropped.has(partner)
      ));
      if (remaining.length === 0) {
        if (canStop()) break;
        throw ceremonyError('NO_FEASIBLE_PROPOSAL');
      }
      const partnerDraw = draw();
      if (partnerDraw === null) break;
      const partner = pool[Math.floor(partnerDraw * pool.length)];
      if (partners.includes(partner) || dropped.has(partner)) continue;
      partners.push(partner);
    }

    const partner = partners[assignments.length];
    const frequencyDraw = draw();
    if (frequencyDraw === null) break;
    let frequencyIndex = Math.floor(frequencyDraw * CEREMONY_FREQUENCIES.length);
    let frequency = null;
    while (frequencyIndex >= 0) {
      const candidate = CEREMONY_FREQUENCIES[frequencyIndex];
      const term = CEREMONY_LOAD_DENOMINATOR / candidate;
      const newcomerLoad = (addedLoads.get(who) ?? 0) + term;
      const partnerLoad = (baseLoads.get(partner) ?? 0)
        + (addedLoads.get(partner) ?? 0)
        + term;
      if (newcomerLoad <= CEREMONY_LOAD_CAP && partnerLoad <= CEREMONY_LOAD_CAP) {
        frequency = candidate;
        break;
      }
      frequencyIndex -= 1;
    }
    if (frequency === null) {
      partners.splice(assignments.length, 1);
      dropped.add(partner);
      continue;
    }

    const term = CEREMONY_LOAD_DENOMINATOR / frequency;
    addedLoads.set(who, (addedLoads.get(who) ?? 0) + term);
    addedLoads.set(partner, (addedLoads.get(partner) ?? 0) + term);
    assignments.push({ t: 'assign', a: who, b: partner, f: frequency });
  }

  if (assignments.length < 2) throw ceremonyError('NO_FEASIBLE_PROPOSAL');
  const events = [{ t: 'enroll', who, claimed: true }, ...assignments];
  return {
    who,
    nominatedBy,
    seed,
    atBeat,
    events,
    reveal: revealTweet(who, assignments, derived),
  };
}

/** Validate and stamp an envelope, returning a new append-only document. */
export function apply(doc, envelope, options = {}) {
  if (typeof options === 'number') options = { beat: options };
  let validated;
  try {
    validated = ceremonyValidateEnvelope(doc, envelope);
  } catch (error) {
    if (error && (error.code === 'HANDLE' || error.code === 'BAD_ENVELOPE')) {
      throw ceremonyError('BAD_ENVELOPE');
    }
    throw error;
  }
  const beat = ceremonyWriteBeat(doc, options.beat, options.now ?? Date.now());
  const stamped = ceremonyPersistEnvelopeEvents(
    validated.enroll,
    validated.assignments,
    beat,
  );
  const next = { ...ceremonyClone(doc), events: [...ceremonyClone(doc.events), ...stamped] };
  const derived = replay(next, beat);
  ceremonyAffectedLoads(derived, validated.affected);
  return next;
}

/** Append and privacy-redact a strike, returning a new document. */
export function strike(doc, options = {}) {
  if (typeof options === 'string') options = { who: options };
  const who = ceremonyNormalizeExistingHandle(doc, options.who);
  const beat = ceremonyWriteBeat(doc, options.beat, options.now ?? Date.now());
  const redactions = (doc.redactions ?? 0) + 1;
  const replacement = `struck-${redactions}`;
  if (ceremonyAppearsAsHandle(doc, replacement)) {
    throw ceremonyError('REDACTION_COLLISION');
  }
  const withStrike = {
    ...ceremonyClone(doc),
    redactions,
    events: [...ceremonyClone(doc.events), { beat, t: 'struck', who }],
  };
  const redacted = {
    ...withStrike,
    events: ceremonyRedactIdentityFields(withStrike.events, who, replacement),
  };
  replay(redacted, beat);
  return redacted;
}

export async function applyFile(stateFile, envelopeFile, options = {}) {
  const releaseLock = ceremonyAcquireStateLock(stateFile);
  try {
    const [doc, envelope] = await Promise.all([
      ceremonyReadJson(stateFile),
      ceremonyReadJson(envelopeFile),
    ]);
    const next = {
      ...apply(doc, envelope, options),
      rev: (doc.rev ?? 0) + 1,
    };
    await ceremonyAtomicWrite(stateFile, next);
    return next;
  } finally {
    releaseLock();
  }
}

export async function strikeFile(stateFile, options = {}) {
  const releaseLock = ceremonyAcquireStateLock(stateFile);
  try {
    const doc = await ceremonyReadJson(stateFile);
    const next = {
      ...strike(doc, options),
      rev: (doc.rev ?? 0) + 1,
    };
    await ceremonyAtomicWrite(stateFile, next);
    try {
      await build({ sourceDir: dirname(stateFile) });
    } catch (error) {
      const stderr = options.stderr ?? process.stderr;
      stderr.write(
        'WARNING: STRIKE SUCCEEDED BUT DIST REBUILD FAILED; '
        + 'run node tools/build.mjs to regenerate dist/index.html.\n',
      );
    }
    return next;
  } finally {
    releaseLock();
  }
}

export async function runCeremonyCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stateFile = io.stateFile ?? CEREMONY_STATE_PATH;
  const now = io.now ?? Date.now();
  const { command, options } = ceremonyParseArgs(argv);

  if (command === 'propose') {
    const allowed = new Set(['who', 'nominated-by', 'seed', 'at-beat']);
    if (!options.who || Object.keys(options).some((key) => !allowed.has(key))) {
      throw ceremonyError('ARGUMENT');
    }
    const doc = await ceremonyReadJson(stateFile);
    const envelope = propose(doc, {
      who: options.who,
      nominatedBy: options['nominated-by'] ?? null,
      seed: options.seed == null ? 1 : ceremonyParseInteger(options.seed, '--seed'),
      atBeat: options['at-beat'] == null
        ? beatAt(doc, now)
        : ceremonyParseInteger(options['at-beat'], '--at-beat'),
      now,
    });
    stdout.write(`${JSON.stringify(envelope)}\n`);
    return envelope;
  }

  if (command === 'apply') {
    const allowed = new Set(['file', 'beat']);
    if (!options.file || Object.keys(options).some((key) => !allowed.has(key))) {
      throw ceremonyError('ARGUMENT');
    }
    return applyFile(stateFile, resolve(options.file), {
      beat: options.beat == null ? undefined : ceremonyParseInteger(options.beat, '--beat'),
      now,
    });
  }

  if (command === 'strike') {
    const allowed = new Set(['who', 'beat']);
    if (!options.who || Object.keys(options).some((key) => !allowed.has(key))) {
      throw ceremonyError('ARGUMENT');
    }
    return strikeFile(stateFile, {
      who: options.who,
      beat: options.beat == null ? undefined : ceremonyParseInteger(options.beat, '--beat'),
      now,
      stderr: io.stderr ?? process.stderr,
    });
  }

  throw ceremonyError('ARGUMENT');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCeremonyCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.code ?? error.message ?? 'ERROR'}\n`);
    process.exitCode = 1;
  });
}
