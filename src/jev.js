// Jev uses typed questions, not chat completions. Credentials stay in this closure.
// Wire contract: https://docs.typesafe.ai/introduction/quickstart
export async function loadJev({ token, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  let status = token?.trim() ? 'testing' : 'missing';
  const publicStatus = () => ({ status, available: status === 'ready' });
  async function request(state, questions) {
    // Keep the decision packet bounded independently of the worker context.
    const body = JSON.stringify({ model: 'jev-latest', state, questions });
    if (Buffer.byteLength(body) > 24000) throw new Error('Jev packet too large; supply a bounded task/plan summary.');
    const response = await fetchImpl('https://api.typesafe.ai/v1/systemone', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${token.trim()}`, 'Content-Type': 'application/json' }, body
    });
    if (!response.ok) throw new Error(`Jev request failed (HTTP ${response.status}).`);
    const result = await response.json();
    for (const [id, question] of Object.entries(questions)) {
      const answer = result.answers?.[id];
      if (question.type !== 'choice' || answer?.type !== 'choice' || !Object.hasOwn(question.criteria, answer.choice)
        || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) {
        throw new Error('Jev returned an invalid typed choice.');
      }
    }
    return result;
  }
  if (status === 'testing') {
    try {
      const probe = await request('Switchyard credential test: choose ready.', {
        probe: { type: 'choice', instructions: 'Choose ready.', criteria: { ready: 'Ready', unavailable: 'Unavailable' } }
      });
      status = probe.answers.probe.choice === 'ready' ? 'ready' : 'failed';
    } catch { status = 'failed'; }
  }
  return {
    publicStatus,
    async choose(state, instructions, criteria) {
      if (status !== 'ready') throw new Error('Jev unavailable: a token must pass the startup test.');
      try { return (await request(state, { selection: { type: 'choice', instructions, criteria } })).answers.selection; }
      catch (error) { status = 'failed'; throw error; }
    }
  };
}
