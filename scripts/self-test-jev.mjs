import test from 'node:test';
import assert from 'node:assert/strict';
import { loadJev } from '../src/jev.js';
import { eligibleModels, routeModel } from '../src/model-router.js';
import { requestJevDecision } from '../src/jev-decisions.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentRuntime } from '../src/agent-coordination.js';

test('missing credentials never send a request or enable decisions', async () => {
  const client = await loadJev({ fetchImpl: () => { throw new Error('must not call'); } });
  assert.deepEqual(client.publicStatus(), { status: 'missing', available: false });
  await assert.rejects(client.choose({}, '', {}), /unavailable/);
});
test('HTTP failures, malformed results, and negative probes fail closed', async () => {
  for (const response of [new Response('', { status: 401 }), Response.json({}),
    Response.json({ answers: { probe: { type: 'choice', choice: 'unavailable', confidence: 1 } } })]) {
    assert.equal((await loadJev({ token: 'secret', fetchImpl: async () => response })).publicStatus().available, false);
  }
});
function fakeFetch(url, init) {
  assert.equal(url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(init.redirect, 'error');
  const body = JSON.parse(init.body);
  const id = Object.keys(body.questions)[0];
  return Response.json({ answers: { [id]: { type: 'choice', choice: Object.keys(body.questions[id].criteria)[0], confidence: 0.99 } } });
}
test('successful typed probe enables choice without exposing credentials', async () => {
  const client = await loadJev({ token: 'fixture-token', fetchImpl: fakeFetch });
  assert.equal(client.publicStatus().available, true);
  assert.equal((await client.choose('task', 'pick', { a: 'A', b: 'B' })).choice, 'a');
  assert.ok(!JSON.stringify(client).includes('fixture-token'));
});
test('oversize and invalid choices revoke availability', async () => {
  const client = await loadJev({ token: 'fixture', fetchImpl: fakeFetch });
  await assert.rejects(client.choose('x'.repeat(24001), 'pick', { a: 'A' }), /too large/);
  assert.equal(client.publicStatus().available, false);
});
const candidates = [{ provider: 'openai', model: 'gpt-4.1-mini' }, { provider: 'openai', model: 'unknown-model' },
  { provider: 'reflection', model: 'Beam-1.0-501B-A23B' }];
test('auto routing excludes unknown windows/prices and counts system/tools/output', () => {
  assert.deepEqual(eligibleModels(candidates).map(m => m.model), ['gpt-4.1-mini']);
  assert.equal(eligibleModels(candidates, { messages: [{ role: 'system', content: 'x'.repeat(4500000) }] }).length, 0);
  assert.equal(eligibleModels(candidates, { tools: ['x'.repeat(4500000)] }).length, 0);
  assert.equal(eligibleModels(candidates, { outputTokens: 1047576 }).length, 0);
  assert.throws(() => eligibleModels(candidates, { outputTokens: -1 }));
});
test('model selection uses bounded candidates and refuses uncertainty', async () => {
  const client = await loadJev({ token: 'fixture', fetchImpl: fakeFetch });
  assert.equal((await routeModel(client, candidates, 'task', {}, 'plan')).model, 'gpt-4.1-mini');
  await assert.rejects(routeModel({ choose: async () => ({ choice: 'm0', confidence: 0.2 }) }, candidates, '', {}), /uncertain/);
  await assert.rejects(routeModel(client, [], '', {}), /No verified/);
});
test('decision triage preserves authority, records recommendations, and routes failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'switchyard-jev-'));
  const worker = await createAgentRuntime(root, { agentId: 'worker', role: 'worker' });
  const coordinator = await createAgentRuntime(root, { agentId: 'coordinator', role: 'coordinator' });
  const opts = { coordDir: root, agentRuntime: worker, permission: 'full', jevAutoApproveRoutine: true,
    jev: { publicStatus: () => ({ available: true }), choose: async () => ({ choice: 'o0', confidence: 0.99 }) } };
  const args = category => ({ project: 'test', question: `Choose ${category}`, category: [category], options: ['A', 'B'] });
  try {
    const routine = await requestJevDecision(args('routine'), opts);
    assert.equal(routine.status, 'approved');
    assert.equal(routine.approval.role, 'worker');
    assert.equal(routine.recommendation, 'A');
    const technical = await requestJevDecision(args('technical'), opts);
    assert.equal(technical.assignedAuthority, 'coordinator');
    assert.equal(technical.status, 'pending');
    const human = await requestJevDecision(args('security'), opts);
    assert.equal(human.assignedAuthority, 'human');
    assert.equal(human.status, 'pending');
    opts.jev.choose = async () => { throw new Error('offline'); };
    await coordinator.stop();
    const fallback = await requestJevDecision(args('library'), opts);
    assert.equal(fallback.assignedAuthority, 'human');
    assert.equal(fallback.recommendation, 'Review required');
    opts.permission = 'review';
    await assert.rejects(requestJevDecision(args('algorithm'), opts), /blocked/);
  } finally {
    await worker.stop();
    await coordinator.stop();
    await rm(root, { recursive: true, force: true });
  }
});
