import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';

function withEnv(env, fn) {
  const saved = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] == null) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
const CLEAR = { POLL_SECONDS: null, SLOW_POLL_SECONDS: null, META_POLL_SECONDS: null, INDEX_RATE_WINDOW_SECONDS: null, HISTORY_MINUTES: null };

test('poll intervals default to 20 / 60 / 300 s', () => {
  const c = withEnv(CLEAR, loadConfig);
  assert.deepEqual([c.pollSeconds, c.slowPollSeconds, c.metaPollSeconds], [20, 60, 300]);
});

test('poll intervals can be changed', () => {
  const c = withEnv({ ...CLEAR, POLL_SECONDS: '30', SLOW_POLL_SECONDS: '120', META_POLL_SECONDS: '600' }, loadConfig);
  assert.deepEqual([c.pollSeconds, c.slowPollSeconds, c.metaPollSeconds], [30, 120, 600]);
});

test('bad intervals fail at startup with a clear message', () => {
  assert.throws(() => withEnv({ ...CLEAR, POLL_SECONDS: '1' }, loadConfig), /POLL_SECONDS must be between 5 and 600/);
  assert.throws(() => withEnv({ ...CLEAR, POLL_SECONDS: 'x' }, loadConfig), /must be an integer/);
  assert.throws(() => withEnv({ ...CLEAR, SLOW_POLL_SECONDS: '15' }, loadConfig), /SLOW_POLL_SECONDS \(15\) must be >= POLL_SECONDS/);
  assert.throws(() => withEnv({ ...CLEAR, META_POLL_SECONDS: '45' }, loadConfig), /META_POLL_SECONDS \(45\) must be >= SLOW_POLL_SECONDS/);
  assert.throws(() => withEnv({ ...CLEAR, POLL_SECONDS: '200', SLOW_POLL_SECONDS: '200' }, loadConfig), /INDEX_RATE_WINDOW_SECONDS/);
});
