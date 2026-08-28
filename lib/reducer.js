const REDUCER_VERSION = 1;
const REDUCER_LOAD_DENOMINATOR = 55440;
const REDUCER_MAX_BEAT = 10_000_000;
const REDUCER_HANDLE_RE = /^(?:[a-z0-9_]{1,15}|struck-[1-9][0-9]*)$/;
const REDUCER_EPOCH_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

function reducerFail(code, details = null) {
  throw details === null ? { code } : { code, ...details };
}

function reducerEpochMs(epoch) {
  const match = typeof epoch === 'string' ? REDUCER_EPOCH_RE.exec(epoch) : null;
  if (match === null) reducerFail('EPOCH_FORMAT');

  const [, year, month, day, hour, minute, second, fraction = ''] = match;
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    fraction === '' ? 0 : Number(fraction.padEnd(3, '0')),
  );
}

function reducerValidateHeader(doc) {
  if (doc === null || typeof doc !== 'object' || doc.version !== REDUCER_VERSION) {
    reducerFail('VERSION');
  }
  if (Object.hasOwn(doc, 'rev') && (!Number.isInteger(doc.rev) || doc.rev < 0)) {
    reducerFail('REV');
  }
  reducerEpochMs(doc.epoch);
  if (!Number.isInteger(doc.beat_seconds) || doc.beat_seconds < 1) {
    reducerFail('BEAT_SECONDS');
  }
}

function reducerValidateHandle(handle) {
  if (typeof handle !== 'string' || !REDUCER_HANDLE_RE.test(handle)) {
    reducerFail('HANDLE');
  }
}

function reducerValidateDocument(doc) {
  reducerValidateHeader(doc);
  if (!Array.isArray(doc.events)) reducerFail('EVENT_ORDER', { eventIndex: 0 });

  let previousBeat = 0;
  for (let eventIndex = 0; eventIndex < doc.events.length; eventIndex += 1) {
    const event = doc.events[eventIndex];
    if (
      event === null
      || typeof event !== 'object'
      || !Number.isSafeInteger(event.beat)
      || event.beat < 0
      || (eventIndex > 0 && event.beat < previousBeat)
    ) {
      reducerFail('EVENT_ORDER', { eventIndex });
    }
    previousBeat = event.beat;

    switch (event.t) {
      case 'enroll':
        reducerValidateHandle(event.who);
        break;
      case 'assign':
        reducerValidateHandle(event.a);
        reducerValidateHandle(event.b);
        if (!Number.isInteger(event.f) || event.f < 1 || event.f > 12) {
          reducerFail('F_RANGE');
        }
        break;
      case 'claim':
      case 'struck':
        reducerValidateHandle(event.who);
        break;
      default:
        reducerFail('EVENT_TYPE');
    }
  }
}

function reducerEmptyState() {
  return {
    beat: 0,
    n: 0,
    m: 0,
    rhoHat: 0,
    collapsedAtBeat: null,
    maxWaitEver: null,
    persons: [],
    edges: [],
    violations: [],
    suspended: [],
  };
}

function reducerCloneState(derived) {
  return {
    beat: derived.beat,
    n: derived.n,
    m: derived.m,
    rhoHat: derived.rhoHat,
    collapsedAtBeat: derived.collapsedAtBeat,
    maxWaitEver: derived.maxWaitEver === null
      ? null
      : {
          edgeId: derived.maxWaitEver.edgeId,
          wait: derived.maxWaitEver.wait,
          beat: derived.maxWaitEver.beat,
        },
    persons: derived.persons.map((person) => ({
      handle: person.handle,
      claimed: person.claimed,
      struck: false,
      enrolledBeat: person.enrolledBeat,
      claimedBeat: person.claimedBeat,
      waitAtClaim: person.waitAtClaim,
      edgeIds: [...person.edgeIds],
    })),
    edges: derived.edges.map((edge) => ({
      id: edge.id,
      a: edge.a,
      b: edge.b,
      f: edge.f,
      wait: edge.wait,
      suspended: edge.suspended,
      createdBeat: edge.createdBeat,
      lastAttendedBeat: edge.lastAttendedBeat,
      waitEndedBeat: edge.waitEndedBeat,
    })),
    violations: [...derived.violations],
    suspended: [...derived.suspended],
  };
}

function reducerPersonMap(state) {
  return new Map(state.persons.map((person) => [person.handle, person]));
}

function reducerRecompute(state, collapseBeat) {
  state.persons.sort((left, right) => left.enrolledBeat - right.enrolledBeat);
  state.edges.sort((left, right) => left.id - right.id);
  for (const person of state.persons) person.edgeIds.sort((left, right) => left - right);

  const persons = reducerPersonMap(state);
  const loadNums = new Map();
  for (const person of state.persons) {
    if (person.claimed) loadNums.set(person.handle, 0);
  }

  const violations = [];
  const suspended = [];
  for (const edge of state.edges) {
    const a = persons.get(edge.a);
    const b = persons.get(edge.b);
    const scheduled = a !== undefined && b !== undefined && a.claimed && b.claimed;
    edge.suspended = !scheduled;
    if (scheduled) {
      const contribution = REDUCER_LOAD_DENOMINATOR / edge.f;
      loadNums.set(edge.a, loadNums.get(edge.a) + contribution);
      loadNums.set(edge.b, loadNums.get(edge.b) + contribution);
      if (edge.wait >= edge.f) violations.push(edge.id);
    } else {
      suspended.push(edge.id);
    }
  }

  let maxLoadNum = 0;
  for (const loadNum of loadNums.values()) {
    if (loadNum > maxLoadNum) maxLoadNum = loadNum;
  }

  state.n = state.persons.length;
  state.m = state.edges.length;
  state.rhoHat = maxLoadNum / REDUCER_LOAD_DENOMINATOR;
  state.violations = violations;
  state.suspended = suspended;
  if (
    collapseBeat !== null
    && state.collapsedAtBeat === null
    && maxLoadNum > REDUCER_LOAD_DENOMINATOR
  ) {
    state.collapsedAtBeat = collapseBeat;
  }
  return state;
}

function reducerHistoryBefore(doc, beat) {
  const enrolled = new Set();
  const struck = new Set();
  let assignOrdinal = 0;
  let eventIndex = 0;

  while (eventIndex < doc.events.length && doc.events[eventIndex].beat < beat) {
    const event = doc.events[eventIndex];
    if (event.t === 'enroll') enrolled.add(event.who);
    if (event.t === 'struck') struck.add(event.who);
    if (event.t === 'assign') assignOrdinal += 1;
    eventIndex += 1;
  }

  return { enrolled, struck, assignOrdinal, eventIndex };
}

function reducerApplyEvent(state, event, assignId, history) {
  const persons = reducerPersonMap(state);

  if (event.t === 'enroll') {
    if (history.enrolled.has(event.who)) reducerFail('DUPLICATE_ENROLL');
    const claimed = event.claimed === true;
    state.persons.push({
      handle: event.who,
      claimed,
      struck: false,
      enrolledBeat: event.beat,
      claimedBeat: claimed ? event.beat : null,
      waitAtClaim: null,
      edgeIds: [],
    });
    history.enrolled.add(event.who);
    return;
  }

  if (event.t === 'assign') {
    if (event.a === event.b) reducerFail('SELF_ASSIGN');
    const a = persons.get(event.a);
    const b = persons.get(event.b);
    if (a === undefined) {
      reducerFail(history.struck.has(event.a) ? 'STRUCK_PERSON' : 'UNKNOWN_PERSON');
    }
    if (b === undefined) {
      reducerFail(history.struck.has(event.b) ? 'STRUCK_PERSON' : 'UNKNOWN_PERSON');
    }
    if (
      state.edges.some((edge) => (
        (edge.a === event.a && edge.b === event.b)
        || (edge.a === event.b && edge.b === event.a)
      ))
    ) {
      reducerFail('DUPLICATE_ASSIGN');
    }

    state.edges.push({
      id: assignId,
      a: event.a,
      b: event.b,
      f: event.f,
      wait: 0,
      suspended: !(a.claimed && b.claimed),
      createdBeat: event.beat,
      lastAttendedBeat: null,
      waitEndedBeat: null,
    });
    a.edgeIds.push(assignId);
    b.edgeIds.push(assignId);
    return;
  }

  if (event.t === 'claim') {
    const person = persons.get(event.who);
    if (person === undefined || person.claimed) reducerFail('BAD_CLAIM');
    const incident = state.edges.filter(
      (edge) => edge.a === event.who || edge.b === event.who,
    );
    person.waitAtClaim = incident.length === 0
      ? null
      : Math.max(...incident.map((edge) => edge.wait));
    person.claimed = true;
    person.claimedBeat = event.beat;
    for (const edge of incident) {
      edge.wait = 0;
      edge.waitEndedBeat = event.beat;
    }
    return;
  }

  const person = persons.get(event.who);
  if (person === undefined) reducerFail('BAD_STRIKE');
  const retiredIds = new Set(person.edgeIds);
  state.persons = state.persons.filter((candidate) => candidate.handle !== event.who);
  state.edges = state.edges.filter((edge) => !retiredIds.has(edge.id));
  for (const survivor of state.persons) {
    survivor.edgeIds = survivor.edgeIds.filter((edgeId) => !retiredIds.has(edgeId));
  }
  history.struck.add(event.who);
}

function reducerApplyBatch(state, doc, beat, history) {
  const next = reducerCloneState(state);
  let { eventIndex, assignOrdinal } = history;

  while (eventIndex < doc.events.length && doc.events[eventIndex].beat === beat) {
    const event = doc.events[eventIndex];
    reducerApplyEvent(next, event, assignOrdinal, history);
    if (event.t === 'assign') assignOrdinal += 1;
    eventIndex += 1;
  }

  history.eventIndex = eventIndex;
  history.assignOrdinal = assignOrdinal;
  return reducerRecompute(next, beat);
}

function reducerUrgencyOrder(left, right) {
  const leftProduct = (left.wait + 1) * right.f;
  const rightProduct = (right.wait + 1) * left.f;
  if (leftProduct !== rightProduct) return rightProduct - leftProduct;
  return left.id - right.id;
}

export function applyEventsAt(derived, doc, beat) {
  reducerValidateDocument(doc);
  if (!Number.isSafeInteger(beat) || beat !== derived.beat + 1) {
    reducerFail('APPLY_BEAT');
  }
  const history = reducerHistoryBefore(doc, beat);
  return reducerApplyBatch(derived, doc, beat, history);
}

export function tick(derived) {
  const next = reducerCloneState(derived);
  next.edges.sort((left, right) => left.id - right.id);

  const persons = reducerPersonMap(next);
  const candidates = [];
  for (const edge of next.edges) {
    const a = persons.get(edge.a);
    const b = persons.get(edge.b);
    if (a !== undefined && b !== undefined && a.claimed && b.claimed) {
      candidates.push(edge);
    }
  }
  candidates.sort(reducerUrgencyOrder);

  const taken = new Set();
  const attendedIds = new Set();
  for (const edge of candidates) {
    if (!taken.has(edge.a) && !taken.has(edge.b)) {
      taken.add(edge.a);
      taken.add(edge.b);
      attendedIds.add(edge.id);
    }
  }

  const nextBeat = next.beat + 1;
  for (const edge of next.edges) {
    if (attendedIds.has(edge.id)) {
      edge.wait = 0;
      edge.lastAttendedBeat = nextBeat;
    } else {
      edge.wait += 1;
    }
  }
  next.beat = nextBeat;

  const currentRecord = next.maxWaitEver === null ? 0 : next.maxWaitEver.wait;
  let recordWait = currentRecord;
  for (const edge of next.edges) {
    const a = persons.get(edge.a);
    const b = persons.get(edge.b);
    if (a.claimed && b.claimed && edge.wait > recordWait) {
      recordWait = edge.wait;
      next.maxWaitEver = { edgeId: edge.id, wait: edge.wait, beat: nextBeat };
    }
  }

  return reducerRecompute(next, null);
}

export function replay(doc, targetBeat) {
  if (
    !Number.isSafeInteger(targetBeat)
    || targetBeat < 0
    || targetBeat > REDUCER_MAX_BEAT
  ) {
    reducerFail('BEAT_RANGE');
  }
  reducerValidateDocument(doc);

  const history = {
    enrolled: new Set(),
    struck: new Set(),
    assignOrdinal: 0,
    eventIndex: 0,
  };
  let state = reducerApplyBatch(reducerEmptyState(), doc, 0, history);
  for (let beat = 1; beat <= targetBeat; beat += 1) {
    state = reducerApplyBatch(state, doc, beat, history);
    state = tick(state);
  }
  return state;
}

export function beatAt(doc, unixMs) {
  reducerValidateHeader(doc);
  if (!Number.isFinite(unixMs)) reducerFail('UNIX_MS');
  const elapsed = unixMs - reducerEpochMs(doc.epoch);
  return Math.max(0, Math.floor(elapsed / (doc.beat_seconds * 1000)));
}
