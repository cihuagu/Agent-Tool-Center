import test from 'node:test';
import assert from 'node:assert/strict';
import { createBridgeState, validateBridgeReport } from '../src/bridge-state.mjs';

const threadId = '00000000-0000-4000-8000-000000000001';
const instanceId = '00000000-0000-4000-8000-000000000002';
const at = n => new Date(1800000000000 + n).toISOString();
const report = (extra = {}) => ({ threadId, instanceId, sequence: 1,
  startedAt: at(0), sentAt: at(0), state: 'responsive', lastConfirmedAt: at(0),
  referenceState: 'verified', lastReferenceAt: at(0), ...extra });

test('bridge rejects invalid, extra, oversized and inconsistent metadata without retention', () => {
  const state = createBridgeState({ clock: () => new Date(at(0)) });
  for (const value of [null, [], {}, report({ raw: 'secret' }),
    report({ threadId: threadId + '\n' }), report({ instanceId: 'x'.repeat(20000) }),
    report({ sequence: 0 }), report({ lastConfirmedAt: '2026-01-01' }),
    report({ lastConfirmedAt: at(1) }), report({ lastReferenceAt: null })]) {
    assert.equal(validateBridgeReport(value), false);
    assert.equal(state.accept(value), false);
  }
  assert.deepEqual(state.snapshot(), []);
});

test('continued reports cannot renew communication or reference evidence; delayed success is stale', () => {
  let now = 0;
  const state = createBridgeState({ clock: () => new Date(at(now)) });
  assert.equal(state.accept(report()), true);
  now = 16000;
  assert.equal(state.accept(report({ sequence: 2, sentAt: at(now) })), true);
  assert.equal(state.snapshot()[0].state, 'unverified');
  assert.equal(state.snapshot()[0].referenceState, 'unverified');
  state.accept(report({ sequence: 3, sentAt: at(now), lastConfirmedAt: at(now) }));
  assert.equal(state.snapshot()[0].state, 'responsive');
  assert.equal(state.snapshot()[0].referenceState, 'unverified');
  now = 32000;
  state.accept(report({ sequence: 4, sentAt: at(16000), lastConfirmedAt: at(16000) }));
  assert.equal(state.snapshot()[0].state, 'unverified');
});

test('sequence, ended fencing, multiple instances, capacity and cleanup are conservative', () => {
  let now = 0;
  const state = createBridgeState({ clock: () => new Date(at(now)) });
  state.accept(report());
  assert.equal(state.accept(report()), false);
  state.accept(report({ sequence: 2, state: 'ended', referenceState: 'unverified' }));
  assert.equal(state.accept(report({ sequence: 3 })), false);
  assert.equal(state.snapshot()[0].state, 'ended');
  state.accept(report({ instanceId: '11111111-1111-1111-1111-111111111111' }));
  state.accept(report({ instanceId: '22222222-2222-2222-2222-222222222222' }));
  assert.equal(state.snapshot()[0].state, 'multiple');
  assert.equal(state.snapshot()[0].instanceCount, 2);
  for (let n = 3; n < 80; n++) state.accept(report({ instanceId:
    `00000000-0000-0000-0000-${String(n).padStart(12, '0')}` }));
  assert.equal(state.snapshot()[0].state, 'multiple');
  assert.ok(state.snapshot()[0].instanceCount <= 16);
  now = 301000;
  assert.deepEqual(state.snapshot(), []);
  assert.equal(state.accept(report({ sequence: 99, sentAt: at(now), lastConfirmedAt: at(now) })), false);
});

test('capacity pressure must not leave a sole retained instance healthy', () => {
  const state = createBridgeState({ clock: () => new Date(at(0)) });
  for (let n = 0; n < 17; n++) state.accept(report({ threadId:
    `00000000-0000-0000-0000-${String(n).padStart(12, '0')}` }));
  assert.equal(state.snapshot().length, 16);
  assert.ok(state.snapshot().every(item => item.state === 'unverified'));
});

test('per-chat capacity is sixteen; rejected competitors fence a sole survivor until expiry', () => {
  let now = 0;
  const state = createBridgeState({ clock: () => new Date(at(now)) });
  const instance = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
  for (let n = 0; n < 16; n++) assert.equal(state.accept(report({ instanceId: instance(n) })), true);
  assert.equal(state.snapshot()[0].instanceCount, 16);
  now = 10000;
  assert.equal(state.accept(report({ instanceId: instance(16), sentAt: at(now) })), false);
  assert.equal(state.snapshot()[0].instanceCount, 16);
  now = 15000;
  state.accept(report({ instanceId: instance(0), sequence: 2, sentAt: at(now), lastConfirmedAt: at(now) }));
  assert.equal(state.snapshot()[0].instanceCount, 1);
  assert.equal(state.snapshot()[0].state, 'unverified');
  assert.equal(state.snapshot()[0].referenceState, 'unverified');
  now = 25000;
  assert.equal(state.snapshot()[0].state, 'responsive');
  now = 316000;
  assert.deepEqual(state.snapshot(), []);
  assert.equal(state.accept(report({ instanceId: instance(0), sequence: 99, sentAt: at(now),
    lastConfirmedAt: at(now), lastReferenceAt: at(now) })), true);
  assert.equal(state.snapshot()[0].state, 'responsive');
});

test('global capacity pressure cannot overflow any per-chat count or retain fresh-looking winners', () => {
  const state = createBridgeState({ clock: () => new Date(at(0)) });
  for (let chat = 0; chat < 4; chat++) {
    for (let n = 0; n < 16; n++) assert.equal(state.accept(report({
      threadId: `00000000-0000-0000-0000-${String(chat).padStart(12, '0')}`,
      instanceId: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
    })), true);
  }
  assert.equal(state.accept(report()), false);
  assert.equal(state.snapshot().length, 4);
  assert.ok(state.snapshot().every(item => item.instanceCount === 16 &&
    item.state === 'multiple' && item.referenceState === 'unverified'));
});

test('expired nonterminal recovers without a global start floor and keeps per-instance checks', () => {
  let now = 1000;
  const state = createBridgeState({ clock: () => new Date(at(now)) });
  const initial = report({ sequence: 5, startedAt: at(500), sentAt: at(now),
    lastConfirmedAt: at(now), lastReferenceAt: at(now) });
  assert.equal(state.accept(initial), true);
  now = 302000;
  assert.deepEqual(state.snapshot(), []);
  const fresh = { ...initial, sequence: 6, sentAt: at(now),
    lastConfirmedAt: at(now), lastReferenceAt: at(now) };
  for (const invalid of [{ ...fresh, sequence: 5 }, { ...fresh, sequence: 4 },
    { ...fresh, startedAt: at(501) }, { ...fresh, sentAt: at(now - 15000),
      lastConfirmedAt: at(1000), lastReferenceAt: at(1000) },
    { ...fresh, sentAt: at(now + 1) },
    { ...fresh, lastConfirmedAt: at(999) }, { ...fresh, lastReferenceAt: at(999) }]) {
    assert.equal(state.accept(invalid), false);
  }
  assert.equal(state.accept(fresh), true, 'fresh higher sequence recovers paused instance');
  assert.equal(state.snapshot()[0].state, 'responsive');
  assert.equal(state.snapshot()[0].referenceState, 'verified');
  assert.equal(state.accept(report({ threadId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    sentAt: at(now), lastConfirmedAt: at(now), lastReferenceAt: at(now) })), true,
    'earlier-started unrelated chat is admitted');
});

test('explicit ended fencing survives cleanup, but expires after thirty minutes', () => {
  let now = 0;
  const state = createBridgeState({ clock: () => new Date(at(now)) });
  assert.equal(state.accept(report({ state: 'ended', referenceState: 'unverified' })), true);
  now = 301000;
  assert.deepEqual(state.snapshot(), []);
  const late = () => report({ sequence: 99, sentAt: at(now), lastConfirmedAt: at(now) });
  assert.equal(state.accept(late()), false);
  now = 1799999;
  assert.equal(state.accept(late()), false, 'rejections do not renew terminal retention');
  now = 1800000;
  assert.equal(state.accept(late()), true, 'bounded terminal memory expires');
});

test('replay memory is bounded at 256 identities with oldest eviction', () => {
  let now = 0;
  const state = createBridgeState({ clock: () => new Date(at(now)) });
  const ended = () => report({ state: 'ended', referenceState: 'unverified', sentAt: at(now) });
  assert.equal(state.accept(ended()), true);
  // Expire display records between batches, while all replay records remain under 30 minutes.
  for (let batch = 0; batch < 4; batch++) {
    now += 301000;
    for (let n = 0; n < 64; n++) {
      assert.equal(state.accept({ ...ended(),
        threadId: `00000000-0000-0000-0000-${String(batch * 4 + Math.floor(n / 16)).padStart(12, '0')}`,
        instanceId: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}` }), true);
    }
  }
  now += 301000;
  assert.deepEqual(state.snapshot(), []);
  assert.equal(state.accept(report({ sequence: 2, sentAt: at(now), lastConfirmedAt: at(now) })), true,
    'oldest tombstone was evicted before time expiry');
});
