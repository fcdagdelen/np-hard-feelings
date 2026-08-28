import { applyEventsAt, beatAt, replay, tick } from './reducer.js';

export const MALFORMED_INSTANCE_MESSAGE =
  'the instance is malformed. the egregore has been notified.';
export const LOADING_FAILURE_MESSAGE =
  'the instance could not be loaded. retrying.';

/*
 * The controller deliberately knows nothing about the DOM. Its render phase is
 * a small data object so the browser adapter can choose copy without duplicating
 * lifecycle logic:
 *
 *   loading    { kind, message?, failures?, unreachable?, errorCode? }
 *   replaying  { kind, beat, doc }
 *   live       { kind, doc, failures, unreachable, frozen }
 *   error      { kind, message, recoverable, doc, failures, errorCode }
 *
 * Supplying `inlineDoc` selects the frozen-snapshot path. Presence, rather than
 * truthiness, is intentional: a malformed inline value must render an error and
 * must never fall through to the network.
 */
export function createController(ports, options = {}) {
  const frozen = Object.prototype.hasOwnProperty.call(options, 'inlineDoc');
  const requiredPorts = ['now', 'render', 'schedule', 'onVisibility'];
  if (!frozen) requiredPorts.push('fetchDoc');
  for (const name of requiredPorts) {
    if (typeof ports?.[name] !== 'function') {
      throw new TypeError(`controller port ${name} must be a function`);
    }
  }

  const inlineDoc = options.inlineDoc;
  const warmupBeats = options.warmupBeats ?? 96;
  const warmupDelayMs = options.warmupDelayMs ?? 40;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? 5000;
  const debug = options.debug === true;

  if (!Number.isSafeInteger(warmupBeats) || warmupBeats < 0) {
    throw new TypeError('warmupBeats must be a non-negative safe integer');
  }
  if (!Number.isFinite(warmupDelayMs) || warmupDelayMs < 0) {
    throw new TypeError('warmupDelayMs must be a non-negative finite number');
  }
  if (!Number.isFinite(fetchTimeoutMs) || fetchTimeoutMs < 1) {
    throw new TypeError('fetchTimeoutMs must be a positive finite number');
  }

  let generation = 0;
  let stopped = false;
  let started = false;
  let startPromise = null;
  let unsubscribeVisibility = null;
  let currentDoc = null;
  let currentDocText = null;
  let currentState = null;
  let currentPhase = { kind: 'loading' };
  let consecutiveFailures = 0;
  let malformedActive = false;
  let cancelLiveTimer = null;
  let reconciliationGeneration = null;

  const isCurrent = (candidate) => !stopped && candidate === generation;

  function emit(phase) {
    currentPhase = phase;
    ports.render(currentState, phase);
  }

  function livePhase() {
    return {
      kind: 'live',
      doc: currentDoc,
      failures: consecutiveFailures,
      unreachable: consecutiveFailures >= 3,
      frozen
    };
  }

  function errorPhase(error, recoverable) {
    return {
      kind: 'error',
      message: MALFORMED_INSTANCE_MESSAGE,
      recoverable,
      doc: currentDoc,
      failures: consecutiveFailures,
      errorCode: typeof error?.code === 'string' ? error.code : null
    };
  }

  function loadingFailurePhase(error) {
    return {
      kind: 'loading',
      message: LOADING_FAILURE_MESSAGE,
      failures: consecutiveFailures,
      unreachable: consecutiveFailures >= 3,
      errorCode: typeof error?.code === 'string' ? error.code : null
    };
  }

  function waitForTurn(ms, candidate) {
    return new Promise((resolve) => {
      ports.schedule(() => resolve(isCurrent(candidate)), ms);
    });
  }

  async function fetchWithTimeout(candidate) {
    const aborter = new AbortController();
    let settled = false;
    let cancelTimeout = null;
    const timeout = new Promise((resolve, reject) => {
      const maybeCancel = ports.schedule(() => {
        if (settled) return;
        aborter.abort();
        const error = new Error('state fetch timed out');
        error.code = 'FETCH_TIMEOUT';
        reject(error);
      }, fetchTimeoutMs);
      if (typeof maybeCancel === 'function') cancelTimeout = maybeCancel;
    });

    try {
      return await Promise.race([
        Promise.resolve().then(() => ports.fetchDoc({ signal: aborter.signal })),
        timeout
      ]);
    } finally {
      settled = true;
      if (cancelTimeout) cancelTimeout();
      if (!isCurrent(candidate)) aborter.abort();
    }
  }

  function docText(doc) {
    return JSON.stringify(doc, (_key, value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return value;
      }
      return Object.fromEntries(
        Object.keys(value).sort().map((key) => [key, value[key]])
      );
    });
  }

  function docRevision(doc) {
    return Object.hasOwn(doc, 'rev') ? doc.rev : 0;
  }

  function revisionFailure(code) {
    const error = new Error('fetched document revision was rejected');
    error.code = code;
    return error;
  }

  function advanceTo(doc, state, targetBeat) {
    if (targetBeat < state.beat) return replay(doc, targetBeat);
    if (targetBeat > 10_000_000) return replay(doc, targetBeat);
    let next = state;
    for (let beat = next.beat + 1; beat <= targetBeat; beat += 1) {
      next = tick(applyEventsAt(next, doc, beat));
    }
    return next;
  }

  function msToNextBeat(doc, unixMs) {
    const here = beatAt(doc, unixMs);
    const beatMs = doc.beat_seconds * 1000;
    if (beatAt(doc, unixMs + beatMs) === here) return beatMs;

    let low = 1;
    let high = beatMs;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (beatAt(doc, unixMs + middle) > here) high = middle;
      else low = middle + 1;
    }
    return low;
  }

  function armLive(candidate) {
    if (!isCurrent(candidate) || !currentDoc || !currentState) return;
    if (cancelLiveTimer) cancelLiveTimer();
    const delay = msToNextBeat(currentDoc, ports.now());

    let cancelThisTimer = null;
    const maybeCancel = ports.schedule(() => {
      if (cancelLiveTimer === cancelThisTimer) cancelLiveTimer = null;
      if (!isCurrent(candidate)) return;
      if (advanceHeldState(candidate)) armLive(candidate);
      if (!frozen && reconciliationGeneration !== candidate) {
        void fetchReconciliation(candidate);
      }
    }, delay);
    if (typeof maybeCancel === 'function') cancelThisTimer = maybeCancel;
    cancelLiveTimer = cancelThisTimer;
  }

  function scheduleInitialRetry(candidate) {
    ports.schedule(() => {
      if (!isCurrent(candidate)) return;
      void sync('retry');
    }, fetchTimeoutMs);
  }

  function acceptLiveDoc(doc, text, state) {
    currentDoc = doc;
    currentDocText = text;
    currentState = state;
    consecutiveFailures = 0;
    malformedActive = false;
  }

  function renderHeldStateAfterFailure(candidate, error, malformed) {
    if (!isCurrent(candidate)) return;
    consecutiveFailures += 1;
    malformedActive = malformedActive || malformed;

    if (!currentDoc || !currentState) {
      // Transport failure is not evidence that the log is malformed. Reserve
      // the static malformed-instance message for reducer validation errors.
      emit(malformed ? errorPhase(error, false) : loadingFailurePhase(error));
      if (!frozen) scheduleInitialRetry(candidate);
      return;
    }

    // A failed fetch must not freeze the scheduler. Even if the failure crosses
    // a boundary, the last good log remains sufficient to advance locally.
    try {
      const target = beatAt(currentDoc, ports.now());
      currentState = advanceTo(currentDoc, currentState, target);
    } catch (heldError) {
      malformedActive = true;
      error = heldError;
    }

    emit(malformedActive ? errorPhase(error, true) : livePhase());
    armLive(candidate);
  }

  function advanceHeldState(candidate) {
    if (!isCurrent(candidate) || !currentDoc || !currentState) return false;
    try {
      const target = beatAt(currentDoc, ports.now());
      currentState = advanceTo(currentDoc, currentState, target);
      emit(malformedActive ? errorPhase(null, true) : livePhase());
      return true;
    } catch (error) {
      renderHeldStateAfterFailure(candidate, error, true);
      return false;
    }
  }

  async function warmup(doc, text, candidate) {
    const targetAtStart = beatAt(doc, ports.now());
    const firstBeat = Math.max(0, targetAtStart - warmupBeats);
    let animated = replay(doc, firstBeat);
    if (!isCurrent(candidate)) return;

    currentDoc = doc;
    currentDocText = text;
    currentState = animated;
    if (firstBeat < targetAtStart) {
      emit({ kind: 'replaying', beat: firstBeat, doc });
    }

    for (let beat = firstBeat + 1; beat <= targetAtStart; beat += 1) {
      if (!(await waitForTurn(warmupDelayMs, candidate))) return;
      animated = tick(applyEventsAt(animated, doc, beat));
      currentState = animated;
      emit({ kind: 'replaying', beat, doc });
    }

    if (!isCurrent(candidate)) return;
    if (debug) {
      const direct = replay(doc, targetAtStart);
      if (JSON.stringify(direct) !== JSON.stringify(animated)) {
        throw new Error('animated replay diverged from direct replay');
      }
    }

    // The animation itself takes wall-clock time. Re-read the clock before the
    // first live frame so no historical frame is mislabeled as current.
    const targetNow = beatAt(doc, ports.now());
    animated = advanceTo(doc, animated, targetNow);
    acceptLiveDoc(doc, text, animated);
    emit(livePhase());
    armLive(candidate);
  }

  async function loadFirstDoc(candidate) {
    emit({ kind: 'loading' });
    let doc;
    try {
      doc = frozen ? inlineDoc : await fetchWithTimeout(candidate);
    } catch (error) {
      renderHeldStateAfterFailure(candidate, error, false);
      return;
    }
    if (!isCurrent(candidate)) return;

    try {
      const text = docText(doc);
      await warmup(doc, text, candidate);
    } catch (error) {
      renderHeldStateAfterFailure(candidate, error, true);
    }
  }

  async function fetchReconciliation(candidate) {
    reconciliationGeneration = candidate;
    try {
      let fetched;
      try {
        fetched = await fetchWithTimeout(candidate);
      } catch (error) {
        renderHeldStateAfterFailure(candidate, error, false);
        return;
      }
      if (!isCurrent(candidate)) return;

      try {
        const fetchedText = docText(fetched);
        if (fetchedText !== currentDocText) {
          const fetchedBeat = beatAt(fetched, ports.now());
          const heldRev = docRevision(currentDoc);
          const fetchedRev = docRevision(fetched);
          if (fetchedRev < heldRev) {
            renderHeldStateAfterFailure(
              candidate,
              revisionFailure('REVISION_STALE'),
              false
            );
            return;
          }
          if (fetchedRev === heldRev) {
            renderHeldStateAfterFailure(
              candidate,
              revisionFailure('REVISION_CONFLICT'),
              false
            );
            return;
          }

          let rebuilt = replay(fetched, fetchedBeat);
          const resampledBeat = beatAt(fetched, ports.now());
          rebuilt = advanceTo(fetched, rebuilt, resampledBeat);
          acceptLiveDoc(fetched, fetchedText, rebuilt);
        } else {
          const currentBeat = beatAt(currentDoc, ports.now());
          currentState = advanceTo(currentDoc, currentState, currentBeat);
          consecutiveFailures = 0;
          malformedActive = false;
        }
        emit(livePhase());
        armLive(candidate);
      } catch (error) {
        renderHeldStateAfterFailure(candidate, error, true);
      }
    } finally {
      if (reconciliationGeneration === candidate) {
        reconciliationGeneration = null;
      }
    }
  }

  async function reconcile(candidate) {
    // Boundary and visibility work is intentionally synchronous up to this
    // render. Events already in the held log therefore land before any fetch
    // can resolve (or fail). The boundary timer is armed before reconciliation
    // so a slow fetch cannot pause held-log progression.
    if (advanceHeldState(candidate)) armLive(candidate);
    if (!frozen) await fetchReconciliation(candidate);
  }

  async function sync(reason = 'manual') {
    if (stopped) return getSnapshot();
    const candidate = ++generation;
    if (currentDoc === null || currentState === null) {
      await loadFirstDoc(candidate);
    } else {
      await reconcile(candidate, reason);
    }
    return getSnapshot();
  }

  function start() {
    if (startPromise) return startPromise;
    started = true;
    const maybeUnsubscribe = ports.onVisibility((visible = true) => {
      if (visible === false || stopped) return;
      void sync('visibility');
    });
    if (typeof maybeUnsubscribe === 'function') {
      unsubscribeVisibility = maybeUnsubscribe;
    }
    startPromise = sync('start');
    return startPromise;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    generation += 1;
    if (cancelLiveTimer) cancelLiveTimer();
    cancelLiveTimer = null;
    if (unsubscribeVisibility) unsubscribeVisibility();
  }

  function getSnapshot() {
    return {
      started,
      stopped,
      generation,
      frozen,
      doc: currentDoc,
      derived: currentState,
      phase: currentPhase,
      failures: consecutiveFailures
    };
  }

  return { start, sync, stop, getSnapshot };
}
