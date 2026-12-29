import assert from 'node:assert/strict';
import test from 'node:test';
import { EVENT_NAMES, YouGeAssistant } from '../src/index.js';

function manualSignal() {
  const listeners = new Set();
  const removed = [];
  return {
    aborted: false,
    removed,
    get listenerCount() { return listeners.size; },
    addEventListener(type, listener) { listeners.add(listener); },
    removeEventListener(type, listener) { removed.push(type); listeners.delete(listener); },
    abort() {
      this.aborted = true;
      Array.from(listeners).forEach((listener) => listener({ type: 'abort' }));
    },
  };
}

function makeEventTarget() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (map.has(type)) map.get(type).delete(fn);
    },
    dispatchEvent(event) {
      const type = event && event.type;
      if (map.has(type)) {
        map.get(type).forEach((fn) => fn(event));
      }
    },
    count(type) {
      return map.has(type) ? map.get(type).size : 0;
    },
  };
}

function makeHostEnv(overrides = {}) {
  const doc = Object.assign({ visibilityState: 'visible' }, makeEventTarget());
  const root = Object.assign({
    document: doc,
    location: {
      href: 'https://app.example.com/',
      hostname: 'app.example.com',
      origin: 'https://app.example.com',
      protocol: 'https:',
      pathname: '/',
    },
    navigator: { onLine: true },
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
  }, makeEventTarget(), overrides);
  return { root, doc };
}

/* ------------------------------------------------------------------ *
 * Diagnostics Recovery & clearDiagnostics() Public API Tests
 * ------------------------------------------------------------------ */

test('1. A diagnostics run that fails after clearDiagnostics() is called does not update state or emit notices', async () => {
  let rejectRunner;
  const runnerPromise = new Promise((resolve, reject) => {
    rejectRunner = reject;
  });

  const { root, doc } = makeHostEnv();
  const stateEmissions = [];
  doc.addEventListener(EVENT_NAMES.state, (e) => stateEmissions.push(e.detail));

  const assistant = YouGeAssistant.create({
    projectId: 'test-fail-after-clear',
    exposeGlobal: true,
    services: {
      diagnostics: () => runnerPromise,
    },
  }, { root });

  const runPromise = assistant.runDiagnostics();
  await Promise.resolve();
  assert.equal(assistant.getState().network.dns.status, 'running');

  // Cancel/clear diagnostics while the run is in flight
  const clearedState = assistant.clearDiagnostics();
  assert.equal(clearedState.network.dns.status, 'idle');
  assert.equal(clearedState.network.dns.classification, 'unknown');
  assert.equal(Boolean(clearedState.network.dns.failed), false);

  const emissionsAfterClear = stateEmissions.length;

  // Now the stale runner fails
  rejectRunner(new Error('DNS query NXDOMAIN'));
  const runResult = await runPromise;

  // The promise resolves to a cancelled result, never a failure
  assert.equal(runResult.status, 'cancelled');
  assert.equal(runResult.cancelled, true);
  assert.equal(runResult.failed, false);

  // Assistant state remains clean and idle
  const current = assistant.getState();
  assert.equal(current.network.dns.status, 'idle');
  assert.equal(current.network.dns.classification, 'unknown');
  assert.equal(Boolean(current.network.dns.failed), false);
  assert.equal(
    current.notifications.some((n) => n.id === 'dns:failure' || n.id === 'network:unreachable'),
    false,
    'no DNS failure notice is raised by a stale failing run'
  );

  // Proves no stale state events were emitted after clearDiagnostics()
  assert.equal(stateEmissions.length, emissionsAfterClear, 'no state events emitted after clearDiagnostics');

  assistant.destroy();
});

test('2. A diagnostics run that succeeds after clearDiagnostics() is called does not overwrite cleared state', async () => {
  let resolveRunner;
  const runnerPromise = new Promise((resolve) => {
    resolveRunner = resolve;
  });

  const { root, doc } = makeHostEnv();
  const stateEmissions = [];
  doc.addEventListener(EVENT_NAMES.state, (e) => stateEmissions.push(e.detail));

  const assistant = YouGeAssistant.create({
    projectId: 'test-succeed-after-clear',
    exposeGlobal: true,
    services: {
      diagnostics: () => runnerPromise,
    },
  }, { root });

  const runPromise = assistant.runDiagnostics();
  await Promise.resolve();
  assert.equal(assistant.getState().network.dns.status, 'running');

  assistant.clearDiagnostics();
  assert.equal(assistant.getState().network.dns.status, 'idle');

  const emissionsAfterClear = stateEmissions.length;

  // The runner succeeds late
  resolveRunner({
    status: 'complete',
    classification: 'normal_connectivity',
    message: 'Late success.',
  });
  const runResult = await runPromise;

  assert.equal(runResult.status, 'cancelled');
  assert.equal(runResult.cancelled, true);
  assert.equal(runResult.failed, false);

  // Stale success did NOT overwrite the idle status
  const current = assistant.getState();
  assert.equal(current.network.dns.status, 'idle');
  assert.equal(current.network.dns.classification, 'unknown');
  assert.equal(Boolean(current.network.dns.failed), false);
  assert.equal(stateEmissions.length, emissionsAfterClear, 'no stale events emitted for late success');

  assistant.destroy();
});

test('3. A diagnostics implementation that ignores the abort signal is invalidated by generation', async () => {
  let resolveSlowRunner;
  const slowPromise = new Promise((resolve) => {
    resolveSlowRunner = resolve;
  });

  let receivedSignal = null;
  const assistant = YouGeAssistant.create({
    projectId: 'test-ignore-abort',
    bindEvents: false,
    services: {
      diagnostics: (options) => {
        // Deliberately ignores signal.addEventListener('abort')
        receivedSignal = options && options.signal;
        return slowPromise;
      },
    },
  });

  const runPromise = assistant.runDiagnostics();
  await Promise.resolve();
  assert.ok(receivedSignal);
  assert.equal(receivedSignal.aborted, false);

  assistant.clearDiagnostics();
  assert.equal(receivedSignal.aborted, true, 'clearDiagnostics signals abort to the runner');
  assert.equal(assistant.getState().network.dns.status, 'idle');

  // The uncooperative runner finishes anyway with a failure verdict
  resolveSlowRunner({
    status: 'complete',
    classification: 'nxdomain',
    message: 'Ignored abort and returned failure',
    failed: true,
  });

  const result = await runPromise;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.cancelled, true);
  assert.equal(result.failed, false);

  const state = assistant.getState();
  assert.equal(state.network.dns.status, 'idle');
  assert.equal(state.network.dns.classification, 'unknown');
  assert.equal(Boolean(state.network.dns.failed), false);
  assert.equal(
    state.notifications.some((n) => n.id === 'dns:failure'),
    false,
    'stale failure from uncooperative runner is rejected'
  );

  assistant.destroy();
});

test('4. Starting a new diagnostics run after cancellation completes cleanly without interference', async () => {
  let resolveRun1;
  const run1Promise = new Promise((resolve) => { resolveRun1 = resolve; });
  let runnerInvocations = 0;

  const assistant = YouGeAssistant.create({
    projectId: 'test-new-run-after-clear',
    bindEvents: false,
    services: {
      diagnostics: () => {
        runnerInvocations += 1;
        if (runnerInvocations === 1) return run1Promise;
        return Promise.resolve({
          status: 'complete',
          classification: 'normal_connectivity',
          message: 'Run 2 success',
        });
      },
    },
  });

  // Start run 1
  const p1 = assistant.runDiagnostics();
  await Promise.resolve();
  assert.equal(runnerInvocations, 1);
  assert.equal(assistant.getState().network.dns.status, 'running');

  // Cancel run 1
  assistant.clearDiagnostics();
  assert.equal(assistant.getState().network.dns.status, 'idle');

  // Immediately start run 2 and allow runner microtask to run
  const p2 = assistant.runDiagnostics();
  await Promise.resolve();
  assert.equal(runnerInvocations, 2, 'run 2 starts a fresh runner');
  assert.equal(assistant.getState().network.dns.status, 'running');

  // Run 1 settles late
  resolveRun1({ status: 'complete', classification: 'nxdomain', failed: true });
  const result1 = await p1;
  assert.equal(result1.status, 'cancelled');

  // Run 2 finishes
  const result2 = await p2;
  assert.equal(result2.status, 'complete');
  assert.equal(result2.classification, 'normal_connectivity');

  // Assistant publishes run 2's result, not run 1's late failure
  const state = assistant.getState();
  assert.equal(state.network.dns.status, 'complete');
  assert.equal(state.network.dns.classification, 'normal_connectivity');
  assert.equal(state.network.dns.failed, false);

  assistant.destroy();
});

test('5. Preserves notification and action state while clearing only DNS failure state', () => {
  const assistant = YouGeAssistant.create({
    projectId: 'test-preserve-notifications',
    bindEvents: false,
    features: [{ id: 'feat-1', label: 'Feature 1', message: 'Feature message' }],
    actions: [{ id: 'custom-act', label: 'Custom Action', priority: 2, kind: 'custom' }],
  });

  // Set up unrelated notification conditions
  assistant.setSessionStatus({ state: 'issue', message: 'Auth token expired' });

  // Introduce a DNS failure
  assistant.setDnsResult({
    status: 'error',
    classification: 'nxdomain',
    message: 'Cannot resolve host',
    failed: true,
  });

  let state = assistant.getState();
  assert.ok(state.notifications.some((n) => n.id === 'session:issue'), 'session:issue is active');
  assert.ok(state.notifications.some((n) => n.id === 'dns:failure'), 'dns:failure is active');
  assert.ok(state.notifications.some((n) => n.id === 'feature:feat-1'), 'feature notification is active');
  assert.ok(state.availableActions.some((a) => a.id === 'custom-act'), 'custom action is present');

  // Dismiss feature notification and acknowledge session notification
  assistant.dismiss('feature:feat-1');
  assistant.acknowledge('session:issue');
  state = assistant.getState();
  assert.ok(state.dismissed.some((k) => k.includes('feature:feat-1')));
  assert.ok(state.acknowledged.some((k) => k.includes('session:issue')));

  // Clear diagnostics
  const nextState = assistant.clearDiagnostics();

  // DNS failure notice is gone
  assert.equal(nextState.notifications.some((n) => n.id === 'dns:failure'), false);
  assert.equal(nextState.network.dns.status, 'idle');
  assert.equal(nextState.network.dns.classification, 'unknown');

  // Session notification and dismissal/acknowledgement states are preserved
  assert.ok(nextState.acknowledged.some((k) => k.includes('session:issue')), 'session acknowledgment is preserved');
  assert.ok(nextState.dismissed.some((k) => k.includes('feature:feat-1')), 'feature dismissal is preserved');
  assert.ok(nextState.availableActions.some((a) => a.id === 'custom-act'), 'custom action preserved');

  assistant.destroy();
});

test('6. Preserves unrelated network state (online, endpoints, session, updateAvailable)', () => {
  const assistant = YouGeAssistant.create({
    projectId: 'test-preserve-network',
    bindEvents: false,
  });

  assistant.setConnectivity(false);
  assistant.setEndpointStatus({
    primary: 'failed',
    backup: 'active',
    active: 'backup',
    reason: 'Failover in effect',
  });
  assistant.setSessionStatus({ state: 'issue', message: 'Relogin required' });
  assistant.setUpdateAvailable(true);

  // Set a DNS failure
  assistant.setDnsResult({
    status: 'error',
    classification: 'dns_resolution_failure',
    message: 'DNS lookup failed',
    failed: true,
  });

  const stateBefore = assistant.getState();
  assert.equal(stateBefore.network.online, false);
  assert.equal(stateBefore.network.endpoints.primary, 'failed');
  assert.equal(stateBefore.network.endpoints.backup, 'active');
  assert.equal(stateBefore.network.endpoints.active, 'backup');
  assert.equal(stateBefore.network.endpoints.reason, 'Failover in effect');
  assert.equal(stateBefore.network.session.state, 'issue');
  assert.equal(stateBefore.network.session.message, 'Relogin required');
  assert.equal(stateBefore.network.updateAvailable, true);
  assert.equal(stateBefore.network.dns.failed, true);

  // Clear diagnostics
  const stateAfter = assistant.clearDiagnostics();

  // Unrelated network state is strictly preserved
  assert.equal(stateAfter.network.online, false, 'network.online preserved');
  assert.equal(stateAfter.network.endpoints.primary, 'failed', 'primary endpoint preserved');
  assert.equal(stateAfter.network.endpoints.backup, 'active', 'backup endpoint preserved');
  assert.equal(stateAfter.network.endpoints.active, 'backup', 'active endpoint preserved');
  assert.equal(stateAfter.network.endpoints.reason, 'Failover in effect', 'reason preserved');
  assert.equal(stateAfter.network.session.state, 'issue', 'session state preserved');
  assert.equal(stateAfter.network.session.message, 'Relogin required', 'session message preserved');
  assert.equal(stateAfter.network.updateAvailable, true, 'updateAvailable preserved');

  // Only DNS diagnostics verdict was cleared
  assert.equal(stateAfter.network.dns.status, 'idle');
  assert.equal(stateAfter.network.dns.classification, 'unknown');
  assert.equal(stateAfter.network.dns.message, '');
  assert.equal(stateAfter.network.dns.checkedAt, null);
  assert.equal(Boolean(stateAfter.network.dns.failed), false);

  assistant.destroy();
});

test('7. Calling clearDiagnostics() repeatedly is safe and idempotent', async () => {
  let calls = 0;
  const assistant = YouGeAssistant.create({
    projectId: 'test-repeated-clear',
    bindEvents: false,
    services: {
      diagnostics: () => new Promise((resolve) => setTimeout(() => resolve({ status: 'complete' }), 50)),
    },
  });

  assistant.subscribe(() => { calls += 1; }, { immediate: false });

  // Call repeatedly when idle
  const s1 = assistant.clearDiagnostics();
  const s2 = assistant.clearDiagnostics();
  const s3 = assistant.clearDiagnostics();

  assert.equal(s1.network.dns.status, 'idle');
  assert.equal(s2, s1, 'unchanged state preserves snapshot identity');
  assert.equal(s3, s1, 'unchanged state preserves snapshot identity');
  assert.equal(calls, 0, 'no emissions when already idle');

  // Call repeatedly while running
  const runningPromise = assistant.runDiagnostics();
  assert.equal(assistant.getState().network.dns.status, 'running');

  const r1 = assistant.clearDiagnostics();
  const r2 = assistant.clearDiagnostics();
  const r3 = assistant.clearDiagnostics();

  assert.equal(r1.network.dns.status, 'idle');
  assert.equal(r2, r1);
  assert.equal(r3, r1);

  const finalResult = await runningPromise;
  assert.equal(finalResult.status, 'cancelled');

  assistant.destroy();
});

test('8. Genuine diagnostics failure without cancellation is published and raises notices', async () => {
  const assistant = YouGeAssistant.create({
    projectId: 'test-genuine-failure',
    bindEvents: false,
    services: {
      diagnostics: () => Promise.resolve({
        status: 'error',
        classification: 'nxdomain',
        message: 'Name does not exist.',
        failed: true,
      }),
    },
  });

  const result = await assistant.runDiagnostics();

  assert.equal(result.status, 'error');
  assert.equal(result.classification, 'nxdomain');
  assert.equal(result.failed, true);

  const state = assistant.getState();
  assert.equal(state.network.dns.status, 'error');
  assert.equal(state.network.dns.classification, 'nxdomain');
  assert.equal(state.network.dns.failed, true);
  assert.ok(
    state.notifications.some((n) => n.id === 'dns:failure'),
    'dns:failure notification is raised for genuine failure'
  );

  assistant.destroy();
});

test('9. Correct cleanup of caller abort listeners and resources on completion and cancellation', async () => {
  const signal1 = manualSignal();
  const signal2 = manualSignal();

  let runCount = 0;
  let resolveRun2;
  const run2Promise = new Promise((resolve) => { resolveRun2 = resolve; });

  const assistant = YouGeAssistant.create({
    projectId: 'test-cleanup-resources',
    bindEvents: false,
    services: {
      diagnostics: (options) => {
        runCount += 1;
        if (runCount === 1) {
          return new Promise((resolve, reject) => {
            if (options && options.signal && typeof options.signal.addEventListener === 'function') {
              options.signal.addEventListener('abort', () => {
                reject(Object.assign(new Error('aborted'), { kind: 'cancelled' }));
              }, { once: true });
            }
          });
        }
        return run2Promise;
      },
    },
  });

  // Run 1: Cancelled via clearDiagnostics()
  const p1 = assistant.runDiagnostics({ signal: signal1 });
  await Promise.resolve();
  assert.equal(signal1.listenerCount, 1, 'abort listener attached to signal1');

  assistant.clearDiagnostics();
  assert.equal(signal1.listenerCount, 0, 'clearDiagnostics releases caller listener on signal1');
  const r1 = await p1;
  assert.equal(r1.status, 'cancelled');

  // Run 2: Completes naturally
  const p2 = assistant.runDiagnostics({ signal: signal2 });
  await Promise.resolve();
  assert.equal(signal2.listenerCount, 1, 'abort listener attached to signal2');

  resolveRun2({ status: 'complete', classification: 'normal_connectivity' });
  const r2 = await p2;
  assert.equal(r2.status, 'complete');
  assert.equal(signal2.listenerCount, 0, 'natural completion releases caller listener on signal2');

  assistant.destroy();
});
