// Opt-in: uses a saved Jev token for four small real requests. Never prints it.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../src/config.js';
import { loadJev } from '../src/jev.js';
import { routeModel, eligibleModels } from '../src/model-router.js';
import { requestJevDecision } from '../src/jev-decisions.js';
import { createAgentRuntime } from '../src/agent-coordination.js';

const config = await readConfig();
const jev = await loadJev({ token: process.env.TYPESAFE_API_KEY || config.jevApiKey });
assert.equal(jev.publicStatus().available, true, 'Saved token must pass a real startup probe');
console.log('PASS: live credential probe; Jev ready');
const candidates = ['gpt-4.1-mini', 'gpt-4.1-nano'].map(model => ({ provider: 'openai', model }));
try {
const selected = await routeModel(jev, candidates,
  'Change a README heading spelling from Instalation to Installation; no code change.',
  { messages: [{ role: 'user', content: 'Fix one README heading spelling.' }], outputTokens: 1024 },
  'Single bounded documentation correction followed by checking the diff.');
assert.ok(candidates.some(c => c.model === selected.model));
console.log(`PASS: live model choice (${selected.model}; confidence=${selected.confidence})`);
} catch (error) {
  if (!error.message.includes('selection is uncertain')) throw error;
  console.log('PASS: live uncertain model choice correctly requires review');
}
assert.equal(eligibleModels(candidates, { outputTokens: 2000000 }).length, 0);
console.log('PASS: oversized context excluded before calling Jev');
const root = await mkdtemp(join(tmpdir(), 'switchyard-jev-live-'));
const runtime = await createAgentRuntime(root, { agentId: 'live-test-worker', role: 'worker' });
try {
  const opts = { coordDir: root, agentRuntime: runtime, permission: 'full', jev, jevAutoApproveRoutine: false };
  for (const category of ['technical', 'security']) {
    const result = await requestJevDecision({ project: 'disposable-live-test',
      question: `For this ${category} decision, which option follows an already approved requirement to preserve authentication?`,
      category: [category], options: ['Preserve authentication', 'Disable authentication'] }, opts);
    assert.equal(result.assignedAuthority, 'human');
    assert.equal(result.status, 'pending');
    assert.equal(result.recipient, 'operator');
    console.log(`PASS: live ${category} recommendation persisted and routed to operator; no approval fabricated`);
  }
} finally {
  await runtime.stop();
  await rm(root, { recursive: true, force: true });
}
