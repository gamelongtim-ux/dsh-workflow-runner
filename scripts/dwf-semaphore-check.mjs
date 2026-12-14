import assert from 'node:assert/strict';
import { createSemaphore } from '../lib/semaphore.js';

const GLOBAL_TIMEOUT_MS = 5000;

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });

  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

function formatLimit(value) {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
  return String(value);
}

function assertCounters(semaphore, expected, label) {
  assert.equal(semaphore.active, expected.active, `${label}: active`);
  assert.equal(semaphore.peak, expected.peak, `${label}: peak`);
  assert.equal(semaphore.waiting, expected.waiting, `${label}: waiting`);
  if (Object.prototype.hasOwnProperty.call(expected, 'totalAcquired')) {
    assert.equal(
      semaphore.totalAcquired,
      expected.totalAcquired,
      `${label}: totalAcquired`,
    );
  }
}

function createHolderTracker() {
  let active = 0;
  let peak = 0;
  let nextId = 0;
  const holders = new Set();

  return {
    async acquire(semaphore, label = `holder-${++nextId}`) {
      const release = await semaphore.acquire();
      active += 1;
      holders.add(label);
      if (active > peak) peak = active;
      let trackedRelease = false;

      return () => {
        if (!trackedRelease) {
          trackedRelease = true;
          active -= 1;
          holders.delete(label);
        }
        release();
      };
    },
    get active() { return active; },
    get peak() { return peak; },
    get size() { return holders.size; },
  };
}

function assertTrackedState(semaphore, tracker, expected, label) {
  assertCounters(semaphore, expected, label);
  assert.equal(tracker.active, expected.active, `${label}: tracked active holders`);
  assert.equal(tracker.peak, expected.peak, `${label}: tracked peak holders`);
  assert.equal(tracker.size, expected.active, `${label}: tracked holder set size`);
}

function checkLimitNormalization() {
  const invalidLimits = [0, -1, -2.5, NaN, Infinity, -Infinity];

  for (const value of invalidLimits) {
    const label = formatLimit(value);

    const fromFactory = createSemaphore(value);
    assert.equal(
      fromFactory.limit,
      1,
      `createSemaphore(${label}) should normalize the limit to 1`,
    );
    assertCounters(
      fromFactory,
      { active: 0, peak: 0, waiting: 0, totalAcquired: 0 },
      `createSemaphore(${label}) initial`,
    );

    const fromSetter = createSemaphore(4);
    fromSetter.limit = value;
    assert.equal(
      fromSetter.limit,
      1,
      `semaphore.limit = ${label} should normalize the limit to 1`,
    );
    assertCounters(
      fromSetter,
      { active: 0, peak: 0, waiting: 0, totalAcquired: 0 },
      `semaphore.limit = ${label} initial`,
    );
  }
}

async function checkConcurrencyFifoAndIdempotentRelease() {
  const semaphore = createSemaphore(2);
  const tracker = createHolderTracker();
  assert.equal(semaphore.limit, 2, 'initial limit should be 2');
  assertTrackedState(
    semaphore,
    tracker,
    { active: 0, peak: 0, waiting: 0, totalAcquired: 0 },
    'initial state',
  );

  const releaseFirst = await tracker.acquire(semaphore, 'first');
  assertTrackedState(
    semaphore,
    tracker,
    { active: 1, peak: 1, waiting: 0, totalAcquired: 1 },
    'first acquisition',
  );

  const releaseSecond = await tracker.acquire(semaphore, 'second');
  assertTrackedState(
    semaphore,
    tracker,
    { active: 2, peak: 2, waiting: 0, totalAcquired: 2 },
    'saturated state',
  );
  assert.equal(
    tracker.peak,
    semaphore.limit,
    'tracked concurrent holders should reach the configured cap',
  );

  const order = [];
  const waiterReleases = new Map();
  const waiterIds = ['w1', 'w2', 'w3'];
  const waiterPromises = waiterIds.map((id) =>
    tracker.acquire(semaphore, id).then((release) => {
      order.push(id);
      waiterReleases.set(id, release);
      return release;
    }),
  );

  assertTrackedState(
    semaphore,
    tracker,
    { active: 2, peak: 2, waiting: 3, totalAcquired: 2 },
    'queued state',
  );

  await flushMicrotasks();
  assert.deepEqual(
    order,
    [],
    'no waiter should be admitted while the semaphore is saturated',
  );
  assert.equal(
    waiterReleases.size,
    0,
    'queued waiters should not receive release functions before admission',
  );
  assertTrackedState(
    semaphore,
    tracker,
    { active: 2, peak: 2, waiting: 3, totalAcquired: 2 },
    'queued state after microtask flush',
  );

  const orderBeforeRelease = order.slice();
  releaseFirst();
  releaseFirst();
  releaseFirst();
  assert.deepEqual(
    order,
    orderBeforeRelease,
    'idempotent release should not settle queued acquisitions synchronously',
  );
  assertCounters(
    semaphore,
    { active: 2, peak: 2, waiting: 2, totalAcquired: 2 },
    'after repeated calls to one release',
  );
  assert.equal(
    tracker.active,
    1,
    'repeated calls to one release should remove only one tracked holder',
  );
  assert.equal(
    tracker.size,
    1,
    'repeated calls to one release should leave only the other original holder',
  );

  await flushMicrotasks();
  assert.deepEqual(
    order,
    ['w1'],
    'repeated calls to one release should admit exactly one waiter',
  );
  assertTrackedState(
    semaphore,
    tracker,
    { active: 2, peak: 2, waiting: 2, totalAcquired: 3 },
    'first handoff',
  );
  assert.ok(waiterReleases.has('w1'), 'the first waiter should receive a release function');

  releaseSecond();
  await flushMicrotasks();
  assert.deepEqual(order, ['w1', 'w2'], 'handoffs should follow FIFO order');
  assertTrackedState(
    semaphore,
    tracker,
    { active: 2, peak: 2, waiting: 1, totalAcquired: 4 },
    'second handoff',
  );

  waiterReleases.get('w1')();
  await flushMicrotasks();
  assert.deepEqual(
    order,
    ['w1', 'w2', 'w3'],
    'all queued waiters should be admitted in FIFO order',
  );
  assertTrackedState(
    semaphore,
    tracker,
    { active: 2, peak: 2, waiting: 0, totalAcquired: 5 },
    'queue drained through handoffs',
  );

  waiterReleases.get('w2')();
  waiterReleases.get('w3')();
  assertTrackedState(
    semaphore,
    tracker,
    { active: 0, peak: 2, waiting: 0, totalAcquired: 5 },
    'fully drained',
  );
  assert.equal(
    tracker.peak,
    semaphore.limit,
    'tracked peak should equal the configured cap after draining',
  );
  assert.ok(semaphore.totalWaitMs >= 0, 'totalWaitMs should be non-negative');

  await Promise.all(waiterPromises);
}

async function checkLimitIncreaseWakeups() {
  const semaphore = createSemaphore(1);
  const tracker = createHolderTracker();
  const existingRelease = await tracker.acquire(semaphore, 'existing');
  assertTrackedState(
    semaphore,
    tracker,
    { active: 1, peak: 1, waiting: 0, totalAcquired: 1 },
    'limit-increase scenario initial',
  );

  const order = [];
  const waiterReleases = new Map();
  const waiterIds = ['u1', 'u2', 'u3', 'u4'];
  const waiterPromises = waiterIds.map((id) =>
    tracker.acquire(semaphore, id).then((release) => {
      order.push(id);
      waiterReleases.set(id, release);
      return release;
    }),
  );

  assertTrackedState(
    semaphore,
    tracker,
    { active: 1, peak: 1, waiting: 4, totalAcquired: 1 },
    'limit-increase scenario saturated',
  );

  await flushMicrotasks();
  assert.deepEqual(
    order,
    [],
    'no waiter should be admitted before the limit increases',
  );
  assert.equal(
    waiterReleases.size,
    0,
    'waiters should remain queued before the limit increases',
  );
  assertTrackedState(
    semaphore,
    tracker,
    { active: 1, peak: 1, waiting: 4, totalAcquired: 1 },
    'limit-increase scenario saturated after microtask flush',
  );

  semaphore.limit = 3;
  assert.equal(semaphore.limit, 3, 'setting a higher limit should update the limit');
  assert.equal(semaphore.active, 3, 'raising the limit should admit only the added capacity');
  assert.equal(semaphore.waiting, 2, 'waiters beyond the added capacity should remain queued');

  await flushMicrotasks();
  assert.deepEqual(
    order,
    ['u1', 'u2'],
    'raising the limit should admit waiters in FIFO order before any holder releases',
  );
  assertTrackedState(
    semaphore,
    tracker,
    { active: 3, peak: 3, waiting: 2, totalAcquired: 3 },
    'after limit increase',
  );
  assert.equal(
    tracker.peak,
    semaphore.limit,
    'tracked concurrent holders should reach the increased cap',
  );

  existingRelease();
  await flushMicrotasks();
  assert.deepEqual(
    order,
    ['u1', 'u2', 'u3'],
    'releasing the original holder should hand its permit to the next waiter',
  );
  assertTrackedState(
    semaphore,
    tracker,
    { active: 3, peak: 3, waiting: 1, totalAcquired: 4 },
    'after original holder release',
  );

  waiterReleases.get('u1')();
  await flushMicrotasks();
  assert.deepEqual(
    order,
    ['u1', 'u2', 'u3', 'u4'],
    'the final waiter should be admitted in FIFO order',
  );
  assertTrackedState(
    semaphore,
    tracker,
    { active: 3, peak: 3, waiting: 0, totalAcquired: 5 },
    'limit-increase scenario queue drained',
  );

  waiterReleases.get('u2')();
  waiterReleases.get('u3')();
  waiterReleases.get('u4')();
  assertTrackedState(
    semaphore,
    tracker,
    { active: 0, peak: 3, waiting: 0, totalAcquired: 5 },
    'limit-increase scenario fully drained',
  );
  assert.equal(
    tracker.peak,
    semaphore.limit,
    'tracked peak should equal the configured cap after draining',
  );
  assert.ok(semaphore.totalWaitMs >= 0, 'totalWaitMs should be non-negative');

  await Promise.all(waiterPromises);
}

async function main() {
  checkLimitNormalization();
  await checkConcurrencyFifoAndIdempotentRelease();
  await checkLimitIncreaseWakeups();
}

try {
  await withTimeout(
    main(),
    GLOBAL_TIMEOUT_MS,
    `dwf-semaphore-check timed out after ${GLOBAL_TIMEOUT_MS}ms`,
  );
  console.log('dwf-semaphore-check: ok');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
