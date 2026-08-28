const VIEW_EPOCH_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

function viewEpochMs(epoch) {
  const match = VIEW_EPOCH_RE.exec(epoch);
  if (!match) {
    const error = new Error('EPOCH_FORMAT');
    error.code = 'EPOCH_FORMAT';
    throw error;
  }
  const [, year, month, day, hour, minute, second, fraction = ''] = match;
  const milliseconds = Number((fraction + '00').slice(0, 3));
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    milliseconds,
  );
}

function viewRatioCompare(left, right, offset = 0) {
  const lhs = (left.wait + offset) * right.f;
  const rhs = (right.wait + offset) * left.f;
  return lhs === rhs ? left.id - right.id : rhs - lhs;
}

function viewSeededRandom(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let mixed = value;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function viewPick(items, random) {
  return items[Math.floor(random() * items.length)];
}

function viewNumberWord(number) {
  const words = [
    'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight',
    'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen',
    'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
  ];
  return words[number] ?? String(number);
}

function viewRevealArguments(whoOrOptions, edges, derived) {
  if (
    whoOrOptions
    && typeof whoOrOptions === 'object'
    && !Array.isArray(whoOrOptions)
  ) {
    return {
      who: whoOrOptions.who,
      edges: whoOrOptions.edges
        ?? whoOrOptions.assignments
        ?? whoOrOptions.events?.filter((event) => event.t === 'assign')
        ?? [],
      derived: whoOrOptions.derived ?? whoOrOptions.state ?? null,
      unclaimed: whoOrOptions.unclaimed ?? null,
    };
  }
  return { who: whoOrOptions, edges: edges ?? [], derived: derived ?? null, unclaimed: null };
}

function viewPartnerFor(edge, who) {
  if (edge.a === who) return edge.b;
  if (edge.b === who) return edge.a;
  if (typeof edge.partner === 'string') return edge.partner;
  throw new TypeError('reveal edge does not name the entrant');
}

function viewPartnerClaimed(partner, edge, derived, explicitUnclaimed) {
  if (explicitUnclaimed) {
    const values = explicitUnclaimed instanceof Set
      ? explicitUnclaimed
      : new Set(explicitUnclaimed);
    return !values.has(partner);
  }
  if (typeof edge.partnerClaimed === 'boolean') return edge.partnerClaimed;
  if (typeof edge.claimed === 'boolean') return edge.claimed;
  if (!derived || !Array.isArray(derived.persons)) return true;
  const person = derived.persons.find((candidate) => candidate.handle === partner);
  return person ? person.claimed : false;
}

/** Escape the one interpolation boundary used by dynamic table markup. */
export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Return the display rows for Table 1. Raw handles are retained for canvas and
 * tests; pairHtml is the only HTML representation and escapes both handles.
 */
export function tableRows(derived, limit = 6) {
  const count = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 6;
  const ranked = derived.edges.slice().sort((left, right) => viewRatioCompare(left, right));
  const suspended = ranked.filter((edge) => edge.suspended).slice(0, Math.min(2, count));
  const scheduled = ranked
    .filter((edge) => !edge.suspended)
    .slice(0, Math.max(0, count - suspended.length));
  const selected = suspended.concat(scheduled).sort((left, right) => viewRatioCompare(left, right));

  return selected.map((edge, index) => {
    const violation = !edge.suspended && edge.wait >= edge.f;
    const standing = edge.suspended
      ? 'SUSPENDED'
      : violation
        ? 'IN VIOLATION'
        : 'WITHIN CONTRACT';
    const standingClass = edge.suspended ? 'susp' : violation ? 'viol' : 'ok';
    const a = edge.a;
    const b = edge.b;
    return {
      id: edge.id,
      position: String(index + 1),
      a,
      b,
      pairHtml: `<span class="h">@${escapeHtml(a)}</span> ⇄ <span class="h">@${escapeHtml(b)}</span>`,
      required: `every ${edge.f}`,
      wait: edge.wait > 99 ? '99+' : String(edge.wait),
      standing,
      standingClass,
      suspended: edge.suspended,
      violation,
    };
  });
}

export function tableRowsHtml(derived, limit = 6) {
  return tableRows(derived, limit).map((row) => (
    `<tr><td class="pos">${row.position}</td>`
    + `<td>${row.pairHtml}</td>`
    + `<td>${row.required}</td><td>${row.wait}</td>`
    + `<td class="${row.standingClass}">${row.standing}</td></tr>`
  )).join('');
}

export function statline(derived) {
  return `ρ̂ = ${derived.rhoHat.toFixed(2)} · n = ${derived.n} · m = ${derived.m} · contracts in violation: ${derived.violations.length}`;
}

export function violationSentence(derived) {
  const count = derived.violations.length;
  if (count === 0) return 'no contract stands in violation';
  if (count === 1) return '1 contract stands in violation';
  return `${count} contracts stand in violation`;
}

export function abstractValues(derived) {
  return {
    n: String(derived.n),
    m: String(derived.m),
    rhoHat: derived.rhoHat.toFixed(2),
    beat: String(derived.beat),
    violation: violationSentence(derived),
  };
}

/** Deterministic mock-style status copy for a just-completed beat. */
export function evlineChoice(derived, choiceOptions = {}) {
  const lastEventKind = typeof choiceOptions === 'string'
    ? choiceOptions
    : choiceOptions.lastEventKind ?? '';
  const random = viewSeededRandom(derived.beat);
  const starving = derived.edges.filter((edge) => edge.suspended && edge.wait > 2 * edge.f);
  const violations = derived.edges
    .filter((edge) => !edge.suspended && edge.wait >= edge.f)
    .sort((left, right) => viewRatioCompare(left, right));
  const attended = derived.edges.filter((edge) => (
    !edge.suspended
    && edge.wait === 0
    && edge.lastAttendedBeat === derived.beat
  ));
  const choices = [];

  if (starving.length > 0 && lastEventKind !== 'u') {
    const edge = viewPick(starving, random);
    const a = derived.persons.find((person) => person.handle === edge.a);
    const unclaimed = a && !a.claimed ? edge.a : edge.b;
    const partner = unclaimed === edge.a ? edge.b : edge.a;
    choices.push({
      kind: 'u',
      text: `@${unclaimed} has not claimed their spot. @${partner} waits.`,
    });
  }
  if (violations.length > 0 && lastEventKind !== 'o') {
    const edge = violations[0];
    choices.push({
      kind: 'o',
      text: `@${edge.a} ⇄ @${edge.b} in violation: waited ${edge.wait} against every ${edge.f}`,
    });
  }
  if (attended.length > 0 && lastEventKind !== 'a') {
    const edge = viewPick(attended, random);
    choices.push({
      kind: 'a',
      text: `attended: @${edge.a} ⇄ @${edge.b} · ${attended.length} of ${derived.m} edges this beat`,
    });
  }
  if (derived.beat % 9 === 0) {
    choices.push({ kind: 'f', text: 'nothing is wrong. the waiting is structural.' });
  }
  return choices[0] ?? { kind: 'a', text: 'the polycule holds.' };
}

/** Format the complete ticker line for loading, replaying, error, or live UI. */
export function evline(derived, options = {}) {
  if (typeof options === 'string') options = { phase: options };
  const phase = options.phase ?? 'live';
  if (phase === 'error') {
    return 'the instance is malformed. the egregore has been notified.';
  }
  if (phase === 'loading') return 'loading the instance';
  if (phase === 'replaying' || phase === 'warmup') {
    return `replaying · beat ${derived.beat}`;
  }
  const detail = options.message
    ?? options.countdown
    ?? evlineChoice(derived, options).text;
  const suffix = options.unreachable
    ? ' · the log is unreachable; running from memory'
    : '';
  return `beat ${derived.beat} · ${detail}${suffix}`;
}

export function nextBeatCountdown(doc, unixMs) {
  if (!Number.isFinite(unixMs)) throw new TypeError('unixMs must be finite');
  if (!Number.isInteger(doc.beat_seconds) || doc.beat_seconds < 1) {
    const error = new Error('BEAT_SECONDS');
    error.code = 'BEAT_SECONDS';
    throw error;
  }
  const epochMs = viewEpochMs(doc.epoch);
  const durationMs = doc.beat_seconds * 1000;
  const beat = Math.max(0, Math.floor((unixMs - epochMs) / durationMs));
  const remainingMs = Math.max(0, epochMs + (beat + 1) * durationMs - unixMs);
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `next attendance in ${minutes}m ${seconds}s`;
}

/** Compose the voluntary reveal copy used by the ceremony and Figure 2. */
export function revealTweet(whoOrOptions, edgesArg, derivedArg) {
  const { who, edges, derived, unclaimed } = viewRevealArguments(
    whoOrOptions,
    edgesArg,
    derivedArg,
  );
  const partners = edges.map((edge, index) => ({
    edge,
    index,
    partner: viewPartnerFor(edge, who),
  })).sort((left, right) => (
    left.edge.f - right.edge.f
    || (left.edge.id ?? left.index) - (right.edge.id ?? right.index)
  ));
  if (partners.length === 0) throw new TypeError('reveal requires at least one partner');

  const items = partners.map(({ edge, partner }, index) => (
    `@${partner} (every ${edge.f}${index === 0 ? ' beats' : ''})`
  ));
  const list = items.length === 1
    ? items[0]
    : items.length === 2
      ? `${items[0]} and ${items[1]}`
      : `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
  const unclaimedCount = partners.filter(({ edge, partner }) => (
    !viewPartnerClaimed(partner, edge, derived, unclaimed)
  )).length;
  const conscript = unclaimedCount === 0
    ? ''
    : unclaimedCount === 1
      ? ' one of them has not even joined.'
      : ` ${viewNumberWord(unclaimedCount)} of them have not even joined.`;
  return `i have been entered into a polyamorous scheduling instance. the egregore has assigned me ${list}. i did not choose them.${conscript} the schedule is periodic. we are all going to be fine. nphardfeelings.xyz`;
}
