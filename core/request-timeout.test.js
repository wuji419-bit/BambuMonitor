import test from 'node:test';
import assert from 'node:assert/strict';
import { withRequestTimeout } from './request-timeout.js';

test('pre-aborted requests never invoke their transport', async () => {
  const controller = new AbortController();
  controller.abort();
  let invoked = false;
  await assert.rejects(withRequestTimeout(() => { invoked = true; }, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(invoked, false);
});

test('cancellation propagates to the transport even when it ignores rejection', async () => {
  const controller = new AbortController();
  let transportSignal;
  const pending = withRequestTimeout((signal) => { transportSignal = signal; return new Promise(() => {}); }, { signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(transportSignal.aborted, true);
});

test('successful requests clear their deadline timer', async () => {
  const timers = new Set();
  const value = await withRequestTimeout(async () => 42, {
    setTimeoutImpl(callback) { timers.add(callback); return callback; },
    clearTimeoutImpl(callback) { timers.delete(callback); },
  });
  assert.equal(value, 42);
  assert.equal(timers.size, 0);
});
