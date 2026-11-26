// OpenSearch responses translated into the Elasticsearch shapes the model
// reads, so there is one model and one UI for both products.
//
// Index State Management (ISM) is a state machine: named states with actions,
// and transitions on index age / rollover age / doc count / size. ILM is a fixed
// sequence of phases (hot → warm → cold → frozen → delete) with a min_age each.
// Each ISM state is mapped to the ILM phase it plays the role of; the mapping is
// by name first ("hot", "warm", …), then by what the state does.

const PHASES = ['hot', 'warm', 'cold', 'frozen', 'delete'];

// state name → phase, per policy; refreshed whenever policies are fetched, so
// explain can name phases the same way the policy cards do.
const statePhase = new Map(); // `${policy}|${state}` → phase

export function phaseOfState(state, policyStates = []) {
  const name = String(state?.name ?? state ?? '').toLowerCase();
  for (const p of PHASES) if (name === p || name.startsWith(`${p}_`) || name.startsWith(`${p}-`) || name.endsWith(`_${p}`) || name.endsWith(`-${p}`)) return p;
  for (const p of PHASES) if (name.includes(p)) return p;
  const actions = (state?.actions ?? policyStates.find((s) => s.name === state)?.actions ?? []).flatMap((a) => Object.keys(a));
  if (actions.includes('delete')) return 'delete';
  if (actions.includes('rollover')) return 'hot';
  const req = state?.actions?.map((a) => a.allocation?.require ?? a.allocation?.include).find(Boolean);
  const tier = req && Object.values(req).map(String).find((v) => PHASES.includes(v));
  if (tier) return tier;
  if (actions.includes('read_only') || actions.includes('force_merge')) return 'warm';
  if (actions.includes('snapshot')) return 'cold';
  return name || 'hot';
}

// ISM condition → ILM min_age. ILM's min_age counts from rollover; ISM's
// min_index_age from creation and min_rollover_age from rollover. For the
// retention text and forecast both are "time since the index started taking
// writes" closely enough; min_rollover_age adds nothing on top.
const ageOf = (c = {}) => c.min_index_age ?? c.min_rollover_age ?? null;

function convertPolicy(p) {
  const states = p.states ?? [];
  const byName = new Map(states.map((s) => [s.name, s]));
  const phases = {};
  const order = [];
  // Walk from default_state along the first transition: the main path.
  const seen = new Set();
  let cur = p.default_state ?? states[0]?.name;
  let minAge = '0ms';
  while (cur && byName.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const s = byName.get(cur);
    const phase = phaseOfState(s);
    statePhase.set(`${p.policy_id}|${s.name}`, phase);
    const actions = {};
    for (const a of s.actions ?? []) {
      if (a.rollover) {
        const r = a.rollover;
        actions.rollover = {
          ...(r.min_index_age && { max_age: r.min_index_age }),
          ...(r.min_primary_shard_size && { max_primary_shard_size: r.min_primary_shard_size }),
          ...(r.min_size && { max_size: r.min_size }),
          ...(r.min_doc_count != null && { max_docs: r.min_doc_count }),
        };
      } else if (a.replica_count) actions.allocate = { ...(actions.allocate ?? {}), number_of_replicas: a.replica_count.number_of_replicas };
      else if (a.allocation) actions.allocate = { ...(actions.allocate ?? {}), require: a.allocation.require, include: a.allocation.include, exclude: a.allocation.exclude };
      else if (a.force_merge) actions.forcemerge = { max_num_segments: a.force_merge.max_num_segments };
      else {
        const [k] = Object.keys(a).filter((x) => x !== 'retry' && x !== 'timeout');
        if (k) actions[k] = a[k];
      }
    }
    if (!phases[phase]) {
      phases[phase] = { min_age: minAge, actions };
      order.push(phase);
    } else Object.assign(phases[phase].actions, actions);
    const next = (s.transitions ?? [])[0];
    if (!next) break;
    minAge = ageOf(next.conditions) ?? minAge;
    cur = next.state_name;
  }
  // States off the main path still get a phase name for explain.
  for (const s of states) if (!statePhase.has(`${p.policy_id}|${s.name}`)) statePhase.set(`${p.policy_id}|${s.name}`, phaseOfState(s));
  return { phases, states: order };
}

// GET _plugins/_ism/policies → GET _ilm/policy shape: { name: { policy: { phases }, ism } }
export function ismPoliciesToIlm(body) {
  const out = {};
  for (const item of body?.policies ?? []) {
    const p = { ...item.policy, policy_id: item.policy?.policy_id ?? item._id };
    const { phases } = convertPolicy(p);
    out[p.policy_id] = {
      policy: { phases, _meta: { description: p.description ?? null } },
      modified_date: p.last_updated_time ? new Date(p.last_updated_time).toISOString() : null,
      in_use_by: { indices: [], data_streams: [] },
      ism: { default_state: p.default_state, states: p.states, ism_template: p.ism_template ?? null },
    };
  }
  return out;
}

// GET _plugins/_ism/explain → GET */_ilm/explain shape: { indices: { name: {...} } }
export function ismExplainToIlm(body) {
  const indices = {};
  for (const [name, x] of Object.entries(body ?? {})) {
    if (!x || typeof x !== 'object' || name === 'total_managed_indices') continue;
    const policy = x.policy_id ?? x['index.plugins.index_state_management.policy_id'] ?? x['index.opendistro.index_state_management.policy_id'] ?? null;
    if (!policy) {
      indices[name] = { index: name, managed: false };
      continue;
    }
    const stateName = x.state?.name ?? null;
    const failed = Boolean(x.action?.failed || x.retry_info?.failed || x.step?.step_status === 'failed');
    let step = x.step?.name ?? null;
    if (step === 'attempt_rollover' && x.step?.step_status === 'condition_not_met') step = 'check-rollover-ready';
    if (failed) step = 'ERROR';
    else if (x.policy_completed) step = 'complete';
    indices[name] = {
      index: name,
      managed: true,
      policy,
      phase: stateName ? (statePhase.get(`${policy}|${stateName}`) ?? phaseOfState(stateName)) : null,
      state: stateName,
      action: x.action?.name ?? null,
      step,
      // ISM ages count from index creation.
      lifecycle_date_millis: x.index_creation_date ?? null,
      phase_time_millis: x.state?.start_time ?? null,
      step_time_millis: x.step?.start_time ?? x.action?.start_time ?? null,
      failed_step: failed ? (x.step?.name ?? x.action?.name ?? null) : undefined,
      failed_step_retry_count: x.action?.consumed_retries ?? x.retry_info?.consumed_retries ?? 0,
      step_info: x.info?.message || x.info?.cause ? { type: x.info?.cause ? 'error' : 'info', reason: x.info?.cause ?? x.info?.message } : undefined,
      enabled: x.enabled ?? null,
    };
  }
  return { indices };
}

// GET _plugins/_sm/policies → GET _slm/policy shape. Last runs come from the
// separate explain call (smExplain), merged in by mergeSmExplain.
export function smPoliciesToSlm(body) {
  const out = {};
  for (const item of body?.policies ?? []) {
    const p = item.sm_policy ?? {};
    const cron = p.creation?.schedule?.cron;
    out[p.name ?? item._id] = {
      policy: { repository: p.snapshot_config?.repository ?? null, schedule: cron ? `${cron.expression}${cron.timezone ? ` ${cron.timezone}` : ''}` : null },
      enabled: p.enabled ?? null,
    };
  }
  return out;
}

export function mergeSmExplain(slm, explain) {
  if (!slm || !explain?.policies) return slm;
  for (const e of explain.policies) {
    const p = slm[e.name];
    const run = e.creation?.latest_execution;
    if (!p) continue;
    if (run?.status === 'SUCCESS') p.last_success = { time: run.end_time ?? run.start_time };
    else if (run && ['FAILED', 'TIME_LIMIT_EXCEEDED'].includes(run.status)) p.last_failure = { time: run.end_time ?? run.start_time, details: run.info?.cause ?? run.info?.message ?? run.status };
    if (run?.status === 'IN_PROGRESS') p.in_progress = true;
    if (e.creation?.trigger?.time) p.next_execution_millis = e.creation.trigger.time;
  }
  return slm;
}

// es.js calls this for every response when the cluster is OpenSearch.
export function adaptOpenSearch(name, body) {
  switch (name) {
    case 'ilmPolicies':
    case 'detail.ilmPolicies':
      return ismPoliciesToIlm(body);
    case 'slm':
      return smPoliciesToSlm(body);
    case 'ilm':
    case 'detail.indexIlm':
      return ismExplainToIlm(body);
    case 'nodesStats':
      // cluster_manager is OpenSearch's name for master.
      for (const n of Object.values(body?.nodes ?? {})) if (n.roles?.includes('cluster_manager') && !n.roles.includes('master')) n.roles = [...n.roles, 'master'];
      return body;
    default:
      return body;
  }
}
