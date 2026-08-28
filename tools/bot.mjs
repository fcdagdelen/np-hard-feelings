import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { applyEventsAt, replay, tick } from '../lib/reducer.js';

const BOT_STATE_PATH = new URL('../state.json', import.meta.url);
const BOT_MAX_BEAT = 10_000_000;

function botError(code, details = {}) {
  const error = new Error(code);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function botBucket(rhoHat) {
  return Math.floor(Math.round(rhoHat * 100) / 5);
}

function botByEdgeId(left, right) {
  return left.id - right.id;
}

function botVisibleBeat(beat, fromBeat, toBeat) {
  return beat <= toBeat && (fromBeat === 0 ? beat >= 0 : beat > fromBeat);
}

function botDraft(beat, type, text) {
  return { beat, type, text };
}

function botCollapseDraft(previous, current, beat) {
  if (
    current.collapsedAtBeat === beat
    && (previous === null || previous.collapsedAtBeat === null)
  ) {
    return [botDraft(
      beat,
      'collapse',
      `the polycule has left the schedulable regime. ρ̂ = ${current.rhoHat.toFixed(2)}. this was foreseeable, and we foresaw it, and here we are.`,
    )];
  }
  return [];
}

function botViolationDrafts(beforeTick, current, beat) {
  const prior = new Map(beforeTick.edges.map((edge) => [edge.id, edge]));
  return current.edges.filter((edge) => {
    const before = prior.get(edge.id);
    return (
      !edge.suspended
      && edge.wait >= edge.f
      && before
      && !before.suspended
      && before.wait < before.f
      && before.waitEndedBeat !== beat
    );
  }).sort(botByEdgeId).map((edge) => {
    const since = edge.lastAttendedBeat === null
      ? 'since they were assigned'
      : 'since last attended';
    return botDraft(
      beat,
      'violation-entered',
      `${edge.a} ⇄ ${edge.b} have entered violation: ${edge.wait} beats ${since}, ${edge.f} required. the schedule notes this without judgment.`,
    );
  });
}

function botWaitEndedDrafts(current, beat) {
  return current.persons.filter((person) => (
    person.claimedBeat === beat && person.waitAtClaim !== null
  )).map((person) => botDraft(
    beat,
    'wait-ended',
    `${person.handle} claimed their spot after ${person.waitAtClaim} beats. the wait is over. the wait is always over, eventually, one way or another.`,
  ));
}

function botRecordDrafts(previous, current, beat) {
  const record = current.maxWaitEver;
  const oldWait = previous?.maxWaitEver?.wait ?? -1;
  if (record === null || record.wait <= oldWait) return [];
  const edge = current.edges.find((candidate) => candidate.id === record.edgeId);
  if (!edge) return [];
  return [botDraft(
    beat,
    'record',
    `a new record: ${edge.a} ⇄ ${edge.b} have waited ${record.wait} beats. someone should attend to this. specifically ${edge.a} or ${edge.b}.`,
  )];
}

function botMilestoneDrafts(previous, current, beat) {
  if (previous === null) return [];
  const previousBucket = botBucket(previous.rhoHat);
  const currentBucket = botBucket(current.rhoHat);
  const result = [];
  for (let bucket = previousBucket + 1; bucket <= currentBucket; bucket += 1) {
    result.push(botDraft(
      beat,
      'milestone',
      `ρ̂ has reached ${(bucket * 5 / 100).toFixed(2)}. the threshold at which polycules stop being schedulable is unknown. we are looking for it.`,
    ));
  }
  return result;
}

function botParseInteger(value, flag) {
  if (!/^\d+$/.test(value ?? '')) throw botError('ARGUMENT', { flag });
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw botError('ARGUMENT', { flag });
  return number;
}

function botParseArgs(argv) {
  const [command, ...tokens] = argv;
  const options = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith('--') || index + 1 >= tokens.length) {
      throw botError('ARGUMENT', { flag: token });
    }
    const key = token.slice(2);
    if (Object.hasOwn(options, key)) throw botError('ARGUMENT', { flag: token });
    options[key] = tokens[index + 1];
    index += 1;
  }
  return { command, options };
}

/**
 * Compose bot drafts from complete history. fromBeat filters output only: all
 * detectors and quiet-window accounting always start at genesis.
 */
export function drafts(doc, range, positionalToBeat) {
  const { fromBeat, toBeat } = typeof range === 'number'
    ? { fromBeat: range, toBeat: positionalToBeat }
    : (range ?? {});
  if (
    !Number.isSafeInteger(fromBeat)
    || !Number.isSafeInteger(toBeat)
    || fromBeat < 0
    || toBeat < fromBeat
    || toBeat > BOT_MAX_BEAT
  ) {
    throw botError('BEAT_RANGE');
  }

  const output = [];
  let previous = null;
  let current = replay(doc, 0);
  let draftsInWindow = 0;
  const genesis = botCollapseDraft(previous, current, 0);
  if (botVisibleBeat(0, fromBeat, toBeat)) output.push(...genesis);
  previous = current;

  for (let beat = 1; beat <= toBeat; beat += 1) {
    const beforeTick = applyEventsAt(previous, doc, beat);
    current = tick(beforeTick);
    const atBeat = [
      ...botCollapseDraft(previous, current, beat),
      ...botViolationDrafts(beforeTick, current, beat),
      ...botWaitEndedDrafts(current, beat),
      ...botRecordDrafts(previous, current, beat),
      ...botMilestoneDrafts(previous, current, beat),
    ];
    draftsInWindow += atBeat.length;
    if (beat % 96 === 0) {
      if (draftsInWindow === 0) {
        atBeat.push(botDraft(
          beat,
          'quiet-day',
          `beat ${beat}. all contracts held. nobody did anything wrong today, mathematically.`,
        ));
      }
      draftsInWindow = 0;
    }
    if (botVisibleBeat(beat, fromBeat, toBeat)) output.push(...atBeat);
    previous = current;
  }
  return output;
}

export async function runBotCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stateFile = io.stateFile ?? BOT_STATE_PATH;
  const { command, options } = botParseArgs(argv);
  if (
    command !== 'drafts'
    || options['from-beat'] == null
    || options['to-beat'] == null
    || Object.keys(options).some((key) => key !== 'from-beat' && key !== 'to-beat')
  ) {
    throw botError('ARGUMENT');
  }
  const fromBeat = botParseInteger(options['from-beat'], '--from-beat');
  const toBeat = botParseInteger(options['to-beat'], '--to-beat');
  const doc = JSON.parse(await readFile(stateFile, 'utf8'));
  const result = drafts(doc, { fromBeat, toBeat });
  for (const draft of result) stdout.write(`${JSON.stringify(draft)}\n`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBotCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.code ?? error.message ?? 'ERROR'}\n`);
    process.exitCode = 1;
  });
}
