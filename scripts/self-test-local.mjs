import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProviderRequest } from '../src/provider-transport.js';
import { contextLimitFor, fetchProviderModelCatalog, workerConnectionOptions } from '../src/providers.js';
import { eligibleModels } from '../src/model-router.js';
import { summarizeWithLlm } from '../src/context-compactor.js';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
test('local protocol uses optional auth, Bonsai sampling and native tool calls', () => {
  const tools = [{ type: 'function', function: { name: 'read_text_file', parameters: { type: 'object' } } }];
  const request = buildProviderRequest({ provider: 'local', model: 'bonsai', effort: 'medium', thinking: 'enabled', maxTokens: 2048 },
    [{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_text_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'file content' }], { tools, stream: true });
  const body = JSON.parse(request.init.body);
  assert.match(request.url, /\/v1\/chat\/completions$/);
  assert.equal(request.init.headers.Authorization, undefined);
  assert.equal(body.thinking, undefined);
  assert.equal(body.reasoning_effort, 'medium');
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: true });
  assert.equal(body.temperature, 1);
  assert.equal(body.min_p, 0);
  assert.equal(body.messages.at(-1).tool_call_id, 'c1');
  assert.deepEqual(body.tools, tools);
  const disabled = buildProviderRequest({ provider: 'local', thinking: 'disabled' }, [], { apiKey: 'local-fixture' });
  assert.equal(disabled.init.headers.Authorization, 'Bearer local-fixture');
  assert.equal(JSON.parse(disabled.init.body).chat_template_kwargs.enable_thinking, false);
});

test('local deployment context overrides model names and survives worker handoffs', () => {
  const previous = process.env.LOCAL_CONTEXT_LIMIT;
  try {
    process.env.LOCAL_CONTEXT_LIMIT = '32768';
    assert.equal(contextLimitFor('local', 'gpt-5'), 32768);
    assert.deepEqual(workerConnectionOptions('local', 'bonsai', { provider: 'local', baseUrl: 'http://127.0.0.1:9999/v1', contextLimit: 8192 }),
      { baseUrl: 'http://127.0.0.1:9999/v1', contextLimit: 8192 });
    assert.equal(workerConnectionOptions('local', 'bonsai', { provider: 'deepseek', contextLimit: 1000000 }).contextLimit, 32768);
    process.env.LOCAL_CONTEXT_LIMIT = 'bad';
    assert.throws(() => contextLimitFor('local', 'bonsai'), /LOCAL_CONTEXT_LIMIT/);
  } finally { if (previous === undefined) delete process.env.LOCAL_CONTEXT_LIMIT; else process.env.LOCAL_CONTEXT_LIMIT = previous; }
});

test('local routing requires deployment context and rejects oversized/vision work', () => {
  const candidate = { provider: 'local', model: 'bonsai', contextLimit: 8192 };
  assert.equal(eligibleModels([{ provider: 'local', model: 'bonsai' }], { outputTokens: 1024 }).length, 0);
  assert.equal(eligibleModels([candidate], { outputTokens: 1024 })[0].estimatedCost, 0);
  assert.equal(eligibleModels([candidate], { outputTokens: 8192 }).length, 0);
  assert.equal(eligibleModels([candidate], { outputTokens: 1024, vision: true }).length, 0);
});

test('local catalog and LLM compaction work without an API key', async () => {
  let authorization;
  const catalog = await fetchProviderModelCatalog('local', '', { fetchImpl: async (url, init) => {
    authorization = init.headers.authorization;
    return Response.json({ data: [{ id: 'bonsai' }] });
  } });
  assert.equal(authorization, undefined);
  assert.equal(catalog[0].id, 'bonsai');
  const summary = await summarizeWithLlm({ provider: 'local', model: 'bonsai', contextLimit: 16384 }, 'fixture transcript', {
    apiKey: '', fetchImpl: async (url, init) => {
      assert.match(url, /chat\/completions$/);
      assert.equal(JSON.parse(init.body).chat_template_kwargs.enable_thinking, false);
      return Response.json({ choices: [{ message: { content: 'Saved objective and verified result.' } }] });
    }
  });
  assert.match(summary, /verified result/);
});

for (const scenario of ['tools', 'worker']) test(`real CLI local ${scenario} round trip preserves endpoint and context`, { timeout: 35000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'switchyard-local-'));
  const servingContext = scenario === 'worker' ? 65536 : 32768;
  const requests = [];
  let workerRequests = 0;
  const failures = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'bonsai' }] }));
      return;
    }
    try {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, undefined);
      assert.equal(body.thinking, undefined);
      assert.equal(body.model, 'bonsai');
      res.setHeader('Content-Type', 'text/event-stream');
      let delta;
      if (body.tools?.length === 1 && body.tools[0].function.name === 'name_chat') {
        delta = { tool_calls: [{ index: 0, id: 'n1', type: 'function', function: { name: 'name_chat', arguments: '{"title":"Local smoke"}' } }] };
      } else if (body.messages.some(m => m.role === 'user' && m.content === 'LOCAL_CHILD_FIXTURE')) {
        workerRequests++;
        delta = { content: 'Local child complete.' };
      } else {
        requests.push(body);
        delta = requests.length === 1
          ? { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: scenario === 'worker'
            ? { name: 'spawn_agent', arguments: JSON.stringify({ agent_id: 'local-child', display_name: 'Local fixture', provider: 'local', model: 'bonsai', permission: 'review', prompt: 'LOCAL_CHILD_FIXTURE' }) }
            : { name: 'list_files', arguments: '{"path":"."}' } }] }
          : { content: 'Local tool round trip complete.' };
      }
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
    } catch (error) { failures.push(error); res.statusCode = 500; res.end('fixture assertion failed'); }
  });
  let child;
  try {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const session = join(root, 'session.json');
    child = spawn(process.execPath, [join(repo, 'src/deepseek-watch.js'), '--provider', 'local', '--model', 'bonsai',
      '--base-url', `http://127.0.0.1:${server.address().port}/v1`, '--compact-limit', String(servingContext),
      '--effort', 'medium', '--permission', scenario === 'worker' ? 'full' : 'review', '--agent-role', scenario === 'worker' ? 'coordinator' : 'worker', '--coord-dir', join(root, 'coord'), '--session', session,
      '--retry-attempts', '1', '--max-tool-turns', '3', '--no-color', '-p', 'List the files and report completion.'], {
      cwd: root, windowsHide: true, env: { ...process.env, APPDATA: root, XDG_CONFIG_HOME: root,
        TYPESAFE_API_KEY: '', LOCAL_API_KEY: '', DSW_PROVIDER: '', DEEPSEEK_CONTEXT_LIMIT: '', LOCAL_CONTEXT_LIMIT: '',
        DSW_MODEL: '', DSW_BASE_URL: '', SWITCHYARD_BACKEND: '' }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = ''; child.stdout.on('data', b => { log += b; }); child.stderr.on('data', b => { log += b; });
    const timer = setTimeout(() => child.kill(), 25000);
    const code = await new Promise((r, reject) => { child.once('exit', r); child.once('error', reject); }).finally(() => clearTimeout(timer));
    assert.deepEqual(failures, []);
    assert.equal(code, 0, log);
    assert.equal(requests.length, 2, log);
    assert.ok(requests[1].messages.some(m => m.role === 'tool' && m.tool_call_id === 'c1'));
    const saved = JSON.parse(await readFile(session, 'utf8'));
    assert.equal(saved.config.contextLimit, servingContext);
    assert.equal(requests[0].max_tokens, 4096);
    assert.equal(saved.provider, 'local');
    assert.match(log, /Local tool round trip complete/);
    if (scenario === 'worker') {
      assert.equal(workerRequests, 1);
      const record = JSON.parse(await readFile(join(root, 'coord', 'agents', 'local-child.json'), 'utf8'));
      const workerSession = JSON.parse(await readFile(record.session, 'utf8'));
      assert.equal(workerSession.config.contextLimit, servingContext);
      assert.equal(workerSession.baseUrl, `http://127.0.0.1:${server.address().port}/v1`);
    }
  } finally {
    if (child?.exitCode === null) { const exited = new Promise(r => child.once('exit', r)); child.kill(); await exited; }
    await new Promise(r => server.close(r));
    await rm(root, { recursive: true, force: true });
  }
});
