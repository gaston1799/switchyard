import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, link, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createTask, listTasks, listAgents, validateTaskId, verifyBoardTask } from './agent-coordination.js';

function path(root, id) { return join(root, 'orchestration', validateTaskId(id)); }
function requireCoordinator(actor) {
  if (actor?.role !== 'coordinator' || !actor.agentId) throw new Error('Orchestration requires a coordinator runtime.');
}
export async function runIds(root) {
  try { return (await readdir(join(root, 'orchestration'), { withFileTypes: true })).filter(e => e.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(e.name)).map(e => e.name).sort(); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
const string = { type: 'string' };
export const ORCHESTRATION_TOOLS = [
  { name: 'orchestration_create', description: 'COORDINATOR ONLY. Create and activate a bounded durable task DAG. Ready tasks dispatch automatically at coordinator turn boundaries and while waiting. No automatic retry of ambiguous launches.',
    properties: { id: string, maxConcurrency: { type: 'integer', minimum: 1, maximum: 16 }, maxStarts: { type: 'integer', minimum: 1, maximum: 100 },
      tasks: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', properties: { id: string, prompt: string, model: string, provider: string, dependsOn: { type: 'array', items: string } }, required: ['id', 'prompt'], additionalProperties: false } } }, required: ['id', 'tasks'] },
  { name: 'orchestration_get', description: 'Read durable orchestration status, worker assignments and verification evidence.', properties: { id: string }, required: ['id'] },
  { name: 'orchestration_tick', description: 'COORDINATOR ONLY. Reconcile handoffs and dispatch ready tasks within admission limits.', properties: { id: string }, required: ['id'] },
  { name: 'orchestration_verify', description: 'COORDINATOR ONLY. After checking a worker handoff, record concrete verification evidence to unblock dependent tasks.',
    properties: { id: string, taskId: string, expectedRevision: { type: 'integer', minimum: 1 }, evidence: string }, required: ['id', 'taskId', 'expectedRevision', 'evidence'] }
].map(({ name, description, properties, required }) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } }));
async function publish(root, record) {
  const dir = path(root, record.id);
  await mkdir(dir, { recursive: true });
  const temporary = join(dir, `.tmp-${randomUUID()}`);
  try {
    const file = await open(temporary, 'wx');
    try { await file.writeFile(JSON.stringify(record)); await file.sync(); } finally { await file.close(); }
    try { await link(temporary, join(dir, `${record.revision}.json`)); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('Orchestration revision conflict; reload.'); throw error; }
  } finally { await unlink(temporary).catch(() => {}); }
  return record;
}
export async function getRun(root, id) {
  const dir = path(root, id);
  const revisions = (await readdir(dir)).filter(n => /^[1-9]\d*\.json$/.test(n)).map(n => Number(n.slice(0, -5))).sort((a, b) => a - b);
  if (!revisions.length || revisions.some((n, i) => n !== i + 1)) throw new Error('Orchestration history missing or corrupt.');
  const record = JSON.parse(await readFile(join(dir, `${revisions.at(-1)}.json`), 'utf8'));
  if (record.schemaVersion !== 1 || record.id !== id || record.revision !== revisions.at(-1) || !Array.isArray(record.tasks)) throw new Error('Invalid orchestration record.');
  return record;
}
export function validatePlan(tasks) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 100) throw new Error('Plan requires 1 to 100 tasks.');
  const map = new Map();
  for (const task of tasks) {
    validateTaskId(task.id);
    if (map.has(task.id) || typeof task.prompt !== 'string' || !task.prompt.trim() || task.prompt.length > 32000) throw new Error('Duplicate task or invalid bounded prompt.');
    if (task.dependsOn !== undefined && (!Array.isArray(task.dependsOn) || task.dependsOn.some(d => typeof d !== 'string'))) throw new Error('Invalid dependencies.');
    map.set(task.id, task);
  }
  const visiting = new Set(), done = new Set();
  function visit(id) {
    if (!map.has(id)) throw new Error(`Unknown dependency: ${id}`);
    if (visiting.has(id)) throw new Error('Task dependency cycle.');
    if (done.has(id)) return;
    visiting.add(id);
    for (const dependency of map.get(id).dependsOn || []) visit(dependency);
    visiting.delete(id); done.add(id);
  }
  for (const id of map.keys()) visit(id);
}
export async function createRun(root, input, actor) {
  requireCoordinator(actor); validateTaskId(input.id); validatePlan(input.tasks);
  const maxConcurrency = input.maxConcurrency ?? 2;
  const maxStarts = input.maxStarts ?? input.tasks.length;
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 16
    || !Number.isSafeInteger(maxStarts) || maxStarts < 1 || maxStarts > 100) throw new Error('Invalid admission limits.');
  return publish(root, { schemaVersion: 1, id: input.id, revision: 1, coordinatorId: actor.agentId,
    status: 'active', maxConcurrency, maxStarts, starts: 0, createdAt: new Date().toISOString(),
    tasks: input.tasks.map(t => ({ id: t.id, prompt: t.prompt, dependsOn: [...new Set(t.dependsOn || [])],
      model: t.model || null, provider: t.provider || null, status: 'pending',
      boardTaskId: `orch-${createHash('sha256').update(`${input.id}:${t.id}`).digest('hex').slice(0, 32)}` })) });
}
export async function verifyTask(root, id, input, actor) {
  requireCoordinator(actor);
  const run = await getRun(root, id);
  if (run.revision !== input.expectedRevision) throw new Error('Orchestration revision conflict; reload.');
  const task = run.tasks.find(t => t.id === input.taskId);
  if (!task || task.status !== 'review' || typeof input.evidence !== 'string' || !input.evidence.trim()) throw new Error('Verify a reviewed task with concrete evidence.');
  await verifyBoardTask(root, task.boardTaskId, input.evidence, actor);
  task.status = 'verified'; task.evidence = input.evidence; task.verifiedBy = actor.agentId;
  run.revision++; return publish(root, run);
}
// Persist launch intent BEFORE side effects. Ambiguous launches are held for
// review after restart; never trade duplicate execution for automatic retry.
export async function tickRun(root, id, actor, dispatch) {
  requireCoordinator(actor);
  let run = await getRun(root, id);
  if (run.status !== 'active') return run;
  const [tasks, agents] = await Promise.all([listTasks(root), listAgents(root, { includeStopped: true })]);
  let changed = false;
  for (const task of run.tasks) {
    if (!['launching', 'running'].includes(task.status)) continue;
    const board = tasks.find(t => t.taskId === task.boardTaskId);
    const agent = agents.find(a => a.agentId === task.agentId);
    if (board && board.status !== 'open') {
      task.status = board.status === 'blocked' ? 'blocked' : 'review'; task.result = board.result;
      changed = true;
    } else if (agent?.live) { if (task.status !== 'running') { task.status = 'running'; changed = true; } }
    else { task.status = 'launch_unknown'; changed = true; }
  }
  if (changed) { run.revision++; run = await publish(root, run); }
  let active = run.tasks.filter(t => ['launching', 'running', 'launch_unknown'].includes(t.status)).length;
  for (const task of run.tasks) {
    if (active >= run.maxConcurrency || run.starts >= run.maxStarts) break;
    if (task.status !== 'pending' || task.dependsOn.some(d => run.tasks.find(t => t.id === d).status !== 'verified')) continue;
    const board = tasks.find(t => t.taskId === task.boardTaskId);
    if (board?.decisionBlockers?.length || board?.needsRevalidation) continue;
    // Refuse adoption of pre-existing claims instead of stealing a task.
    if (board?.claim) continue;
    task.agentId = `orch-${createHash('sha256').update(`${run.id}:${task.id}`).digest('hex').slice(0, 24)}`;
    task.status = 'launching'; run.starts++; active++; run.revision++;
    run = await publish(root, run);
    try {
      if (!board) await createTask(root, { taskId: task.boardTaskId, title: task.id, description: task.prompt,
        dependsOn: task.dependsOn.map(d => run.tasks.find(t => t.id === d).boardTaskId), createdBy: actor.agentId });
      const result = await dispatch({ agent_id: task.agentId, display_name: `${run.id}: ${task.id}`,
        ...(task.model ? { model: task.model } : {}), ...(task.provider ? { provider: task.provider } : {}),
        prompt: `Assigned task ${task.boardTaskId}. Claim this task only, perform the bounded work below, then agent_handoff with status ready_for_review and concrete test evidence. Do not claim dependent work.\n${task.prompt}` });
      task.status = result?.registered ? 'running' : 'launch_unknown';
    } catch { task.status = 'launch_unknown'; }
    run.revision++; run = await publish(root, run);
  }
  if (run.tasks.every(t => t.status === 'verified')) { run.status = 'completed'; run.revision++; run = await publish(root, run); }
  return run;
}
