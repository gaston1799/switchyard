import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRun, getRun, tickRun, verifyTask, validatePlan } from '../src/orchestration.js';
import { claimTask, completeTask, createAgentRuntime } from '../src/agent-coordination.js';

test('DAG rejects duplicates, cycles, absent dependencies and invalid admission limits', async () => {
  assert.throws(() => validatePlan([{ id: 'a', prompt: 'A', dependsOn: ['a'] }]), /cycle/);
  assert.throws(() => validatePlan([{ id: 'a', prompt: 'A', dependsOn: ['missing'] }]), /Unknown/);
  assert.throws(() => validatePlan([{ id: 'a', prompt: 'A' }, { id: 'a', prompt: 'B' }]), /Duplicate/);
});
test('durable dispatch, verified dependencies, restart and bounded admission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'switchyard-orch-'));
  const actor = { agentId: 'coordinator', role: 'coordinator' };
  const workers = [];
  const launches = [];
  const dispatch = async input => {
    launches.push(input);
    workers.push(await createAgentRuntime(root, { agentId: input.agent_id, role: 'worker' }));
    return { registered: true };
  };
  try {
    await assert.rejects(createRun(root, { id: 'bad', tasks: [{ id: 'a', prompt: 'A' }], maxConcurrency: 0 }, actor), /limits/);
    await assert.rejects(createRun(root, { id: 'bad', tasks: [{ id: 'a', prompt: 'A' }] }, { role: 'worker' }), /coordinator/);
    await createRun(root, { id: 'plan', maxConcurrency: 1, maxStarts: 2,
      tasks: [{ id: 'a', prompt: 'A' }, { id: 'b', prompt: 'B', dependsOn: ['a'] }] }, actor);
    let run = await tickRun(root, 'plan', actor, dispatch);
    assert.equal(launches.length, 1);
    assert.equal(run.tasks[1].status, 'pending');
    await tickRun(root, 'plan', actor, dispatch);
    assert.equal(launches.length, 1, 'reload never duplicates a live worker');
    await claimTask(root, { taskId: run.tasks[0].boardTaskId, agentId: run.tasks[0].agentId });
    await assert.rejects(completeTask(root, { taskId: run.tasks[0].boardTaskId, agentId: run.tasks[0].agentId, status: 'verified' }), /cannot verify/);
    await completeTask(root, { taskId: run.tasks[0].boardTaskId, agentId: run.tasks[0].agentId, summary: 'Tests passed' });
    run = await tickRun(root, 'plan', actor, dispatch);
    assert.equal(run.tasks[0].status, 'review');
    assert.equal(launches.length, 1, 'handoff alone does not unblock dependency');
    await assert.rejects(verifyTask(root, 'plan', { taskId: 'a', expectedRevision: 1, evidence: 'Test output' }, actor), /conflict/);
    await verifyTask(root, 'plan', { taskId: 'a', expectedRevision: run.revision, evidence: 'Checked passing tests and diff' }, actor);
    run = await tickRun(root, 'plan', actor, dispatch);
    assert.equal(launches.length, 2);
    await claimTask(root, { taskId: run.tasks[1].boardTaskId, agentId: run.tasks[1].agentId });
    await completeTask(root, { taskId: run.tasks[1].boardTaskId, agentId: run.tasks[1].agentId, summary: 'Integration passed' });
    run = await tickRun(root, 'plan', actor, dispatch);
    await verifyTask(root, 'plan', { taskId: 'b', expectedRevision: run.revision, evidence: 'Checked integration output' }, actor);
    run = await tickRun(root, 'plan', actor, dispatch);
    assert.equal(run.status, 'completed');
    assert.equal((await getRun(root, 'plan')).starts, 2);
  } finally { for (const worker of workers) await worker.stop(); await rm(root, { recursive: true, force: true }); }
});
test('ambiguous launch holds reservation across restart instead of retrying', async () => {
  const root = await mkdtemp(join(tmpdir(), 'switchyard-orch-'));
  const actor = { agentId: 'coordinator', role: 'coordinator' };
  let launches = 0;
  try {
    await createRun(root, { id: 'plan', tasks: [{ id: 'a', prompt: 'A' }] }, actor);
    const dispatch = async () => { launches++; throw new Error('transport disappeared after spawn'); };
    await tickRun(root, 'plan', actor, dispatch);
    const run = await tickRun(root, 'plan', actor, dispatch);
    assert.equal(run.tasks[0].status, 'launch_unknown');
    assert.equal(launches, 1);
    assert.equal(run.starts, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('concurrent dispatchers cannot both launch the same task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'switchyard-orch-'));
  const actor = { agentId: 'coordinator', role: 'coordinator' };
  let launches = 0;
  try {
    await createRun(root, { id: 'plan', tasks: [{ id: 'a', prompt: 'A' }] }, actor);
    await Promise.allSettled([1, 2].map(() => tickRun(root, 'plan', actor, async () => { launches++; return {}; })));
    assert.equal(launches, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
