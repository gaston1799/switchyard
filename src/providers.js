export const PROVIDERS = {
  local: {
    label: "Local / Bonsai", envKey: "LOCAL_API_KEY", protocol: "chat",
    baseUrl: "http://127.0.0.1:8080/v1", model: "bonsai", contextLimit: 65_536
  },
  deepseek: {
    label: "DeepSeek",
    envKey: "DEEPSEEK_API_KEY",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    contextLimit: 1_000_000
  },
  glm: {
    label: "GLM",
    envKey: "GLM_API_KEY",
    baseUrl: "https://api.z.ai/api/paas/v4",
    model: "glm-4.7",
    contextLimit: 204_800
  },
  anthropic: {
    label: "Claude", envKey: "ANTHROPIC_API_KEY", protocol: "messages",
    baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-6", contextLimit: 1_000_000
  },
  openai: {
    label: "OpenAI", envKey: "OPENAI_API_KEY", protocol: "responses",
    baseUrl: "https://api.openai.com/v1", model: "gpt-5", contextLimit: 400_000
  },
  reflection: {
    label: "Reflection AI", envKey: "REFLECTION_API_KEY",
    baseUrl: "https://api.reflection.ai/openai/v1", model: "Beam-1.0-501B-A23B", contextLimit: 1_048_576
  }
};

export function normalizeProvider(provider) {
  const input = String(provider || "deepseek").trim().toLowerCase();
  const value = ({ claude: "anthropic", gpt: "openai" })[input] || input;
  if (!PROVIDERS[value]) throw new Error(`Unknown provider '${provider}'. Use ${Object.keys(PROVIDERS).join(" or ")}.`);
  return value;
}

export function providerConfig(provider) {
  const normalized = normalizeProvider(provider);
  if (normalized === 'local') return { ...PROVIDERS.local,
    baseUrl: process.env.LOCAL_BASE_URL || PROVIDERS.local.baseUrl,
    model: process.env.LOCAL_MODEL || PROVIDERS.local.model,
    contextLimit: localContextLimit() };
  return PROVIDERS[normalized];
}

// Deployment limit, not the checkpoint's theoretical training window.
export function localContextLimit() {
  const value = process.env.LOCAL_CONTEXT_LIMIT;
  if (!value) return PROVIDERS.local.contextLimit;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 2000) throw new Error('LOCAL_CONTEXT_LIMIT must be an integer >= 2000 matching the inference server.');
  return limit;
}

export function workerConnectionOptions(provider, model, parent = {}) {
  const same = provider === parent.provider;
  return { baseUrl: same && parent.baseUrl ? parent.baseUrl : providerConfig(provider).baseUrl,
    contextLimit: provider === 'local' && same && parent.contextLimit ? parent.contextLimit : contextLimitFor(provider, model) };
}

/**
 * Context windows, per model.
 *
 * Vendor reference windows for API compaction. Most catalogs return IDs only;
 * Anthropic and Reflection can also supply limits for display. New entries
 * were checked against vendor documentation on 2026-11-03 without paid probes.
 *
 * CONFIRMED entries come from vendor docs or provider listings. INFERRED
 * entries are marked as such and take the conservative reading of their family,
 * because guessing high is the dangerous direction: auto-compaction would not
 * fire before the real limit and the request fails outright on overflow.
 * Guessing low only compacts earlier than necessary.
 *
 * Exact-name matches are tried before family patterns, so a model that differs
 * from its family cannot be swallowed by the family rule.
 */
const MODEL_CONTEXT_LIMITS = new Map([
  // GPT-5 family -- CONFIRMED at 400K by vendor documentation. The `^gpt-5`
  // family rule below covers 5.1, 5.2, the pro and codex variants, and every
  // dated alias (gpt-5-2025-08-07 and friends), which previously all fell
  // through to the 131K floor and compacted at ~118K on a 400K model.
  ["gpt-5", 400_000],
  ["gpt-5-mini", 400_000],
  ["gpt-5-nano", 400_000],

  // The exceptions the family rule must NOT swallow. Exact names are matched
  // first, which is what makes a broad `^gpt-5` rule safe.
  //
  // `gpt-5-chat-latest` is the non-reasoning chat model and does not carry the
  // family's window; held at the documented 128K. `gpt-5-search-api` has no
  // published figure, so it stays at the floor rather than inheriting 400K --
  // guessing high is the direction that breaks a request outright.
  ["gpt-5-chat-latest", 128_000],
  ["gpt-5-search-api", 131_072],

  // GPT-4o -- CONFIRMED at 128K.
  ["gpt-4o", 128_000],
  ["gpt-4o-mini", 128_000],

  // o-series reasoning models -- CONFIRMED at 200K.
  ["o3", 200_000],
  ["o3-mini", 200_000],
  ["o4-mini", 200_000],

  // MEASURED 2026-09-21: a ~200K-token request was ACCEPTED, so this is not a
  // 128K-class model. Priced identically to deepseek-v4-flash and behaves like
  // it, so it takes the same documented 1M window.
  ["deepseek-flash", 1_000_000],
  ["beam-501b-a23b", 262_144],

  // Vendor model pages, checked 2026-11-03. These are API windows; native
  // subscription backends manage their own account-specific context budgets.
  ["gpt-6-astra", 1_050_000],
  ["gpt-6.1-sol", 1_050_000],
  ["gpt-6.1-terra", 1_050_000],
  ["gpt-6-sol", 1_050_000],
  ["gpt-6-luna", 1_050_000],
  ["beam-1.0-501b-a23b", 1_048_576],
  ["claude-opus-5-5", 1_000_000],
  ["claude-sonnet-5-5", 1_000_000],
  ["claude-haiku-5-5", 1_000_000],
  // Claude -- VERIFIED 2026-09-21 against
  // platform.claude.com/docs/en/build-with-claude/context-windows:
  //   "Claude Fable 5.1, Mythos 5.1, Fable 5, Mythos 5, Opus 5, Opus 4.8,
  //    Opus 4.7, Opus 4.6, Sonnet 5, Sonnet 4.6 [...] have a 1M-token context
  //    window [...] 1M is the default: you don't need a beta header."
  //   "Other Claude models, including Claude Sonnet 4.5, have a 200k-token
  //    context window."
  //
  // The previous entries held sonnet-4-6 and opus-4-6 at 200K as a
  // "conservative baseline [...] configure a larger window only when your
  // endpoint supports it". That was true of an older beta-header regime and is
  // no longer: 1M is the default, so the caution was discarding 800K of usable
  // context on every one of these models.
  ["claude-fable-5-1", 1_000_000],
  ["claude-fable-5", 1_000_000],
  ["claude-mythos-5-1", 1_000_000],
  ["claude-mythos-5", 1_000_000],
  ["claude-opus-5", 1_000_000],
  ["claude-opus-4-8", 1_000_000],
  ["claude-opus-4-7", 1_000_000],
  ["claude-opus-4-6", 1_000_000],
  ["claude-sonnet-5", 1_000_000],
  ["claude-sonnet-4-6", 1_000_000],
  // The 200K generation, explicitly: these are NOT 1M.
  ["claude-sonnet-4-5", 200_000],
  ["claude-opus-4-5", 200_000],
  ["claude-haiku-4-5", 200_000],
  // GLM 4.x — CONFIRMED. 4.6 expanded the window from 128K to 200K; 4.5 and the
  // air variant remain at 128K.
  ["glm-4.5", 131_072],
  ["glm-4.5-air", 131_072],
  ["glm-4.6", 204_800],
  ["glm-4.7", 204_800],

  // GLM 5.x — 5.2 and 5.3 CONFIRMED at 1M by vendor documentation.
  ["glm-5.2", 1_048_576],
  ["glm-5.3", 1_048_576],

  // INFERRED. No vendor figure found for these. They sit in the 5.x family, but
  // "turbo" variants can be cut down relative to the model
  // they derive from -- glm-4.5-air is exactly that at half its family's
  // window. Held at the conservative floor until someone confirms a number.
  ["glm-5", 131_072],
  ["glm-5-turbo", 131_072],
  ["glm-5.1", 131_072],
  // Native multimodal Flash family: vendor overview, checked 2026-11-03.
  ["glm-5.3-flash", 1_000_000],
  ["glm-5.3-flashx", 1_000_000],
  ["glm-5.3-flashx-legal", 1_000_000],

  // DeepSeek V4 — CONFIRMED. Documented as a 1,000,000-token total context for
  // every hosted V4 id. Deliberately the documented round million rather than
  // 2^20, which is 48,576 tokens more than the vendor promises.
  ["deepseek-v4-flash", 1_000_000],
  ["deepseek-v4-pro", 1_000_000],
  ["deepseek-v4-flash-vision-exp", 1_000_000]
]);

/** Family fallbacks, tried only when no exact name matches. */
const MODEL_CONTEXT_FAMILIES = [
  [/^glm-4\.5|^glm-4-32b/, 131_072],
  [/^glm-4\./, 204_800],
  [/^deepseek-v4/, 1_000_000],

  // GPT-5, every variant and dated alias -- INFERRED from the family's
  // CONFIRMED 400K. One live data point agrees: on 2026-09-21 a ~400K-token
  // input to gpt-5.2 was rejected as exceeding the window, which is what a
  // 400K TOTAL budget does once a completion is reserved.
  //
  // Safe in the conservative direction. If a newer 5.x ships a larger window
  // this compacts earlier than it needs to; it cannot overrun one. The two
  // models that genuinely sit below the family have exact entries above.
  [/^gpt-5/, 400_000],

  // Claude, anything not named above. The docs put every other Claude model at
  // 200K, so this is the documented value rather than a guess -- and it is the
  // safe direction for a future model nobody has added: 200K compacts early on
  // a 1M model, where the reverse would overrun a 200K one.
  //
  // NOTE: Anthropic is the one provider that DOES expose this at runtime. Its
  // Models API returns max_input_tokens per model, so this family rule could be
  // replaced by a live read. Not done here: there is no ANTHROPIC_API_KEY
  // configured to test that path against, and an untested fetch deciding when to
  // compact is worse than a table checked against the docs.
  [/^claude-/, 200_000],

  // GPT-4.1 family -- CONFIRMED at ~1M by vendor documentation.
  [/^gpt-4\.1/, 1_047_576]
];

/**
 * What an unrecognised model is assumed to hold.
 *
 * The smallest window any supported model has. A newly released model nobody
 * has added here degrades to cautious rather than broken.
 */
export const UNKNOWN_MODEL_CONTEXT_LIMIT = 131_072;

export function contextLimitFor(provider, model) {
  const normalized = normalizeProvider(provider);
  if (normalized === 'local') return localContextLimit();
  const name = String(model || providerConfig(normalized).model).toLowerCase();
  const exact = MODEL_CONTEXT_LIMITS.get(name);
  if (exact !== undefined) return exact;
  for (const [pattern, limit] of MODEL_CONTEXT_FAMILIES) {
    if (pattern.test(name)) return limit;
  }
  return UNKNOWN_MODEL_CONTEXT_LIMIT;
}

/** True when the table recognises the model rather than falling back. */
export function hasKnownContextLimit(model) {
  const name = String(model || "").toLowerCase();
  if (MODEL_CONTEXT_LIMITS.has(name)) return true;
  return MODEL_CONTEXT_FAMILIES.some(([pattern]) => pattern.test(name));
}

/**
 * The models a provider will actually serve for this key.
 *
 * Listing is not entitlement, but a model absent from the list is certainly not
 * spawnable, so this is worth having before a spawn rather than after a failed
 * one. Returns null — never throws — when the catalog cannot be fetched: an
 * unreachable models endpoint must not stop an agent starting on a model that
 * would have worked.
 */
export async function fetchProviderModelCatalog(provider, apiKey, { timeoutMs = 15_000, baseUrl, fetchImpl = fetch } = {}) {
  const normalized = normalizeProvider(provider);
  const endpoint = String(baseUrl || providerConfig(normalized).baseUrl).replace(/\/$/, "");
  if (!apiKey && normalized !== 'local') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const models = new Map();
    let after = "";
    for (let page = 0; page < 20; page++) {
      const query = normalized === "anthropic" ? `?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ""}` : (after ? `?after=${encodeURIComponent(after)}` : "");
      const response = await fetchImpl(`${endpoint}/models${query}`, {
        headers: { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...(normalized === "anthropic" ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : {}) },
        signal: controller.signal
      });
      if (!response.ok) return null;
      const body = await response.json();
      for (const entry of body?.data || body?.models || []) {
        const id = entry?.id || entry?.name;
        if (typeof id !== "string" || !id.length || models.has(id)) continue;
        const label = entry.display_name || entry.displayName || id;
        const context = Number(entry.context_length || entry.max_input_tokens);
        const output = Number(entry.max_output_tokens);
        const description = [
          Number.isSafeInteger(context) && context > 0 ? `Context: ${context.toLocaleString('en-US')} tokens (provider metadata)` : '',
          Number.isSafeInteger(output) && output > 0 ? `Max output: ${output.toLocaleString('en-US')} tokens` : ''
        ].filter(Boolean).join(' · ');
        models.set(id, { id, label, description });
      }
      if (!body.has_more) return models.size ? [...models.values()] : null;
      if (!body.last_id || body.last_id === after) return null;
      after = body.last_id;
    }
    return null; // Incomplete catalogs must not reject otherwise usable models.
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Preserve the ID-only contract used by launch validation and existing callers.
export async function fetchProviderModels(provider, apiKey, options) {
  const models = await fetchProviderModelCatalog(provider, apiKey, options);
  return models?.map(model => model.id) || null;
}
