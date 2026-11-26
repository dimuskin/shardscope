import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describePolicy, summarizePolicy } from '../src/forecast.js';
import { tierAttribute, tierOf } from '../src/model.js';
import { adaptOpenSearch, mergeSmExplain, phaseOfState } from '../src/opensearch.js';

const POLICIES = {
  policies: [
    {
      _id: 'shop-logs',
      policy: {
        policy_id: 'shop-logs',
        default_state: 'ingest',
        states: [
          { name: 'ingest', actions: [{ retry: { count: 3 }, rollover: { min_size: '50mb', min_index_age: '1d' } }], transitions: [{ state_name: 'old', conditions: { min_rollover_age: '2d' } }] },
          { name: 'old', actions: [{ allocation: { require: { temp: 'warm' } } }, { replica_count: { number_of_replicas: 0 } }], transitions: [{ state_name: 'gone', conditions: { min_index_age: '30d' } }] },
          { name: 'gone', actions: [{ delete: {} }], transitions: [] },
        ],
      },
    },
  ],
};

test('ISM states map to ILM phases by name, then by what they do', () => {
  assert.equal(phaseOfState('hot'), 'hot');
  assert.equal(phaseOfState('warm_phase'), 'warm');
  assert.equal(phaseOfState({ name: 'gone', actions: [{ delete: {} }] }), 'delete');
  assert.equal(phaseOfState({ name: 'old', actions: [{ allocation: { require: { temp: 'warm' } } }] }), 'warm');
  assert.equal(phaseOfState({ name: 'ingest', actions: [{ rollover: {} }] }), 'hot');
});

test('ISM policy → ILM phases, so retention text and forecast work unchanged', () => {
  const p = adaptOpenSearch('ilmPolicies', POLICIES)['shop-logs'];
  assert.deepEqual(Object.keys(p.policy.phases), ['hot', 'warm', 'delete']);
  assert.deepEqual(p.policy.phases.hot.actions.rollover, { max_age: '1d', max_size: '50mb' });
  assert.equal(p.policy.phases.warm.min_age, '2d');
  assert.equal(p.policy.phases.warm.actions.allocate.number_of_replicas, 0);
  assert.equal(describePolicy(summarizePolicy(p.policy.phases)), 'rollover 1d / 50 MB → warm after 2d → delete after 30d');
});

test('ISM explain → ILM explain: phase from the policy, rollover wait, failures', () => {
  adaptOpenSearch('ilmPolicies', POLICIES); // remembers state → phase
  const ex = adaptOpenSearch('ilm', {
    a: { index: 'a', policy_id: 'shop-logs', index_creation_date: 1000, state: { name: 'ingest', start_time: 2000 }, action: { name: 'rollover', failed: false }, step: { name: 'attempt_rollover', start_time: 3000, step_status: 'condition_not_met' } },
    b: { index: 'b', policy_id: 'shop-logs', state: { name: 'old' }, action: { name: 'allocation', failed: true, consumed_retries: 3 }, step: { name: 'attempt_allocation', start_time: 5 }, info: { cause: 'no node matches' } },
    total_managed_indices: 2,
  }).indices;
  assert.equal(ex.a.phase, 'hot');
  assert.equal(ex.a.step, 'check-rollover-ready');
  assert.equal(ex.a.lifecycle_date_millis, 1000);
  assert.equal(ex.b.phase, 'warm');
  assert.equal(ex.b.step, 'ERROR');
  assert.equal(ex.b.failed_step, 'attempt_allocation');
  assert.equal(ex.b.step_info.reason, 'no node matches');
  assert.equal(ex.total_managed_indices, undefined);
});

test('cluster_manager counts as master', () => {
  const s = adaptOpenSearch('nodesStats', { nodes: { x: { roles: ['cluster_manager', 'data'] } } });
  assert.ok(s.nodes.x.roles.includes('master'));
});

test('tiers from a node attribute when roles carry none; a zone attribute is not a tier', () => {
  const nodes = [
    { roles: ['data', 'ingest'], attributes: { temp: 'hot', box: 'zone1' } },
    { roles: ['data'], attributes: { temp: 'warm', box: 'zone2' } },
    { roles: ['master'], attributes: {} },
  ];
  assert.equal(tierAttribute(nodes), 'temp');
  assert.equal(tierOf(nodes[1].roles, nodes[1].attributes, 'temp'), 'warm');
  assert.equal(tierOf(nodes[2].roles, nodes[2].attributes, 'temp'), 'master');
  assert.equal(tierAttribute([{ roles: ['data_hot'], attributes: { temp: 'hot' } }]), null);
});

test('Snapshot Management → SLM shape with last run from explain', () => {
  const slm = adaptOpenSearch('slm', { policies: [{ _id: 'daily-sm-policy', sm_policy: { name: 'daily', creation: { schedule: { cron: { expression: '0 3 * * *', timezone: 'UTC' } } }, snapshot_config: { repository: 'backups' } } }] });
  mergeSmExplain(slm, { policies: [{ name: 'daily', creation: { latest_execution: { status: 'FAILED', end_time: 9, info: { cause: 'repo missing' } }, trigger: { time: 99 } } }] });
  assert.deepEqual(slm.daily.policy, { repository: 'backups', schedule: '0 3 * * * UTC' });
  assert.deepEqual(slm.daily.last_failure, { time: 9, details: 'repo missing' });
  assert.equal(slm.daily.next_execution_millis, 99);
});
