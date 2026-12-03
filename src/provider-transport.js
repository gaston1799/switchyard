// Provider wire formats are isolated here; sessions retain the existing chat/tool shape.
import { createHash } from "node:crypto";
import { normalizeProvider, providerConfig } from "./providers.js";
import { applyThinkingOptions } from "./deepseek-request.js";
import { deepSeekHttpError } from "./api-error.js";
import { isMultimodalResult, modelCapabilities, multimodalText } from './multimodal.js';

export function providerHeaders(provider, apiKey) {
  return {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(normalizeProvider(provider) === "anthropic" ? { "anthropic-version": "2023-06-01" } : {})
  };
}

function contentText(content) {
  if (isMultimodalResult(content)) return multimodalText(content);
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (Array.isArray(content)) return content.map((part) => part.text || JSON.stringify(part)).join("\n");
  return JSON.stringify(content);
}

function dataUrl(image) {
  return `data:${image.mimeType};base64,${image.data}`;
}

function nativeState(message, opts) {
  const state = message.providerState;
  return state?.provider === normalizeProvider(opts.provider) && state.model === opts.model ? state : null;
}

function anthropicMessages(messages, opts) {
  const output = [];
  for (const message of messages) {
    if (["system", "developer"].includes(message.role)) continue;
    const role = message.role === "assistant" ? "assistant" : "user";
    let content;
    if (message.role === "tool") {
      const result = message.content;
      const resultContent = isMultimodalResult(result)
        ? [
            ...(result.text ? [{ type: 'text', text: result.text }] : []),
            ...result.images.filter(image => image.data).map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } }))
          ]
        : contentText(result);
      content = [{ type: "tool_result", tool_use_id: message.tool_call_id, content: resultContent }];
    } else if (nativeState(message, opts)?.content) {
      content = nativeState(message, opts).content;
    } else {
      content = contentText(message.content) ? [{ type: "text", text: contentText(message.content) }] : [];
      for (const call of message.tool_calls || []) {
        content.push({ type: "tool_use", id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments || "{}") });
      }
    }
    if (!content.length) continue;
    // Tool results must immediately follow their tool_use block, in one user message.
    if (output.at(-1)?.role === role) output.at(-1).content.push(...content);
    else output.push({ role, content: [...content] });
  }
  return output;
}

function responseInput(messages, opts) {
  const input = [];
  const pendingImages = [];
  const flushImages = () => {
    if (!pendingImages.length) return;
    input.push({ role: 'user', content: pendingImages.splice(0) });
  };
  for (const message of messages) {
    const native = nativeState(message, opts);
    if (message.role === "assistant" && native?.output) {
      input.push(...native.output);
      continue;
    }
    if (message.role === "tool") {
      input.push({ type: "function_call_output", call_id: message.tool_call_id, output: contentText(message.content) });
      if (isMultimodalResult(message.content) && message.content.images.some(image => image.data)) {
        pendingImages.push(
          { type: 'input_text', text: message.content.text || 'Image returned by the preceding tool call.' },
          ...message.content.images.filter(image => image.data).map(image => ({ type: 'input_image', image_url: dataUrl(image), detail: 'auto' }))
        );
      }
      continue;
    }
    flushImages();
    const text = contentText(message.content);
    if (text) input.push({ role: message.role === "system" ? "developer" : message.role, content: text });
    for (const call of message.tool_calls || []) {
      input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments || "{}" });
    }
  }
  flushImages();
  return input;
}

function compatibleChatMessages(messages, provider, model) {
  const output = [];
  const pendingImages = [];
  const flushImages = () => {
    if (!pendingImages.length) return;
    output.push({ role: 'user', content: pendingImages.splice(0) });
  };
  for (const message of messages) {
    if (message.role !== 'tool') flushImages();
    const media = isMultimodalResult(message.content);
    output.push({ role: message.role, content: media ? message.content.text : message.content ?? '',
      ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
      ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
      ...(message.reasoning_content && ['deepseek', 'reflection'].includes(provider) ? { reasoning_content: message.reasoning_content } : {}) });
    if (media && message.content.images.some(image => image.data) && modelCapabilities(provider, model).vision) {
      pendingImages.push(
        { type: 'text', text: message.content.text || 'Image returned by the preceding tool call.' },
        ...message.content.images.filter(image => image.data).map(image => ({ type: 'image_url', image_url: { url: dataUrl(image) } }))
      );
    }
  }
  flushImages();
  return output;
}

export function buildProviderRequest(opts, messages, { apiKey, stream = false, tools = [] } = {}) {
  const provider = normalizeProvider(opts.provider);
  const config = providerConfig(provider);
  const base = String(opts.baseUrl || config.baseUrl).replace(/\/$/, "");
  const model = opts.model || config.model;
  opts = { ...opts, provider, model };
  let body;
  let endpoint;
  if (config.protocol === "messages") {
    endpoint = "messages";
    body = { model, stream, max_tokens: opts.maxTokens || 16384,
      system: messages.filter((m) => ["system", "developer"].includes(m.role)).map((m) => contentText(m.content)).join("\n\n"),
      messages: anthropicMessages(messages, opts), cache_control: { type: "ephemeral" } };
    if (tools.length) body.tools = tools.map(({ function: tool }) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
    if (tools.length && opts.toolChoice) body.tool_choice = { type: "tool", name: opts.toolChoice };
    if (opts.thinking === "enabled" && !opts.compactionRequest) {
      if (/^claude-(?:(?:sonnet|opus)-(?:4-6|[5-9](?:[.-]|$))|(?:haiku|fable|mythos)-[5-9](?:[.-]|$))/.test(model)) body.thinking = { type: "adaptive" };
      else if (body.max_tokens > 1024) body.thinking = { type: "enabled", budget_tokens: Math.min(4096, body.max_tokens - 1) };
    }
  } else if (config.protocol === "responses") {
    endpoint = "responses";
    body = { model, stream, store: false, input: responseInput(messages, opts), max_output_tokens: opts.maxTokens || 16384,
      include: ["reasoning.encrypted_content"] };
    if (tools.length) body.tools = tools.map(({ function: tool }) => ({ type: "function", ...tool, strict: false }));
    if (tools.length && opts.toolChoice) body.tool_choice = { type: "function", name: opts.toolChoice };
    if (/^(gpt-[5-9]|o[134])/.test(model)) {
      body.reasoning = { effort: opts.thinking === "disabled" || opts.compactionRequest ? (/^gpt-5(?:-|$)|^o/.test(model) ? "minimal" : "none") : (opts.effort === "max" && !/^gpt-6(?:\.|-)/.test(model) ? "high" : opts.effort || "high") };
    }
    // Deterministic per-session routing key; never contains prompts or credentials.
    body.prompt_cache_key = createHash("sha256").update(`${opts.session || opts.agentId || "switchyard"}:${opts.compactionRequest ? "summary" : "agent"}`).digest("hex");
  } else {
    endpoint = "chat/completions";
    body = { model, stream, max_tokens: opts.maxTokens || 16384,
      messages: compatibleChatMessages(messages, provider, model) };
    if (provider === 'local') {
      // llama.cpp uses template kwargs rather than DeepSeek's thinking object.
      body.chat_template_kwargs = { enable_thinking: opts.thinking !== 'disabled' && !opts.compactionRequest };
      body.reasoning_effort = opts.effort === 'medium' ? 'medium' : 'xhigh';
      const thinking = body.chat_template_kwargs.enable_thinking;
      Object.assign(body, { temperature: thinking ? 1.0 : 0.7, top_p: thinking ? 0.95 : 0.8,
        top_k: 20, min_p: 0, presence_penalty: thinking ? 0 : 1.5, repeat_penalty: 1.0 });
    } else if (provider === 'reflection') {
      // Beam always reasons; low is the supported minimum when the user turns
      // visible reasoning off. The runtime still controls whether it is shown.
      body.reasoning_effort = opts.thinking === 'disabled' ? 'low' : (opts.effort || 'medium');
    } else applyThinkingOptions(body, opts);
    if (stream) body.stream_options = { include_usage: true };
    if (tools.length) body.tools = tools;
    if (tools.length && opts.toolChoice) body.tool_choice = { type: "function", function: { name: opts.toolChoice } };
  }
  return { url: `${base}/${endpoint}`, init: { method: "POST", headers: providerHeaders(provider, apiKey), body: JSON.stringify(body) } };
}

export function normalizeUsage(provider, usage) {
  if (!usage) return null;
  const anthropic = normalizeProvider(provider) === "anthropic";
  const cached = Number(usage.cache_read_input_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0);
  const written = Number(usage.cache_creation_input_tokens ?? usage.input_tokens_details?.cache_write_tokens ?? 0);
  return { prompt_tokens: Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) + (anthropic ? cached + written : 0),
    completion_tokens: Number(usage.completion_tokens ?? usage.output_tokens ?? 0),
    prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: written }, raw: usage };
}

function normalizedMessage(opts, data) {
  if (normalizeProvider(opts.provider) === "anthropic") {
    return { role: "assistant", content: (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""),
      tool_calls: (data.content || []).filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input) } })),
      providerState: { provider: "anthropic", model: opts.model, content: data.content || [] } };
  }
  if (normalizeProvider(opts.provider) === "openai") {
    if (data.error || data.status === "failed" || data.status === "incomplete") throw new Error(data.error?.message || `OpenAI response ${data.status}`);
    return { role: "assistant", content: (data.output || []).flatMap((i) => i.content || []).filter((b) => b.type === "output_text").map((b) => b.text).join(""),
      tool_calls: (data.output || []).filter((i) => i.type === "function_call").map((i) => ({ id: i.call_id, type: "function", function: { name: i.name, arguments: i.arguments } })),
      providerState: { provider: "openai", model: opts.model, output: data.output || [] } };
  }
  return data.choices?.[0]?.message || { role: "assistant", content: "" };
}

export async function completeProvider(opts, messages, { apiKey, signal, fetchImpl = fetch } = {}) {
  const { url, init } = buildProviderRequest(opts, messages, { apiKey });
  const response = await fetchImpl(url, { ...init, signal });
  if (!response.ok) throw await deepSeekHttpError(response, providerConfig(opts.provider).label);
  const data = await response.json();
  return { ...normalizedMessage(opts, data), usage: normalizeUsage(opts.provider, data.usage) };
}

// SSE parser handles arbitrary UTF-8/chunk boundaries and a final frame without a newline.
export async function* readSse(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  let data = [];
  function line(text) {
    if (text === "") { const frame = data.join("\n"); data = []; return frame; }
    if (text.startsWith("data:")) data.push(text.slice(5).trimStart());
    return null;
  }
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const frame = line(buffer.slice(0, end).replace(/\r$/, ""));
      buffer = buffer.slice(end + 1);
      if (frame) yield frame === "[DONE]" ? { done: true } : JSON.parse(frame);
    }
  }
  buffer += decoder.decode();
  if (buffer) line(buffer.replace(/\r$/, ""));
  const frame = line("");
  if (frame) yield frame === "[DONE]" ? { done: true } : JSON.parse(frame);
}

const deltaChunk = (delta, finish_reason) => ({ choices: [{ delta, finish_reason }] });

export async function* providerStream(opts, messages, { apiKey, tools = [], signal, fetchImpl = fetch } = {}) {
  const { url, init } = buildProviderRequest(opts, messages, { apiKey, tools, stream: true });
  const response = await fetchImpl(url, { ...init, signal });
  if (!response.ok) throw await deepSeekHttpError(response, providerConfig(opts.provider).label);
  const provider = normalizeProvider(opts.provider);
  const blocks = [];
  const argumentsByIndex = new Map();
  const callIndexes = new Map();
  let usage = {};
  let finished = false;
  for await (const data of readSse(response.body)) {
    if (data.error || data.type === "error" || data.type === "response.failed") {
      const error = new Error(data.error?.message || data.response?.error?.message || "Provider stream failed");
      if (data.error?.type === "overloaded_error") error.status = 529;
      throw error;
    }
    if (provider === "anthropic") {
      if (data.type === "message_start") usage = { ...data.message?.usage };
      if (data.type === "content_block_start") {
        blocks[data.index] = structuredClone(data.content_block);
        if (data.content_block.type === "text" && data.content_block.text) yield deltaChunk({ content: data.content_block.text });
        if (data.content_block.type === "tool_use") {
          argumentsByIndex.set(data.index, "");
          yield deltaChunk({ tool_calls: [{ index: data.index, id: data.content_block.id, type: "function", function: { name: data.content_block.name, arguments: "" } }] });
        }
      }
      if (data.type === "content_block_delta") {
        const block = blocks[data.index];
        const delta = data.delta;
        if (delta.type === "text_delta") { block.text += delta.text; yield deltaChunk({ content: delta.text }); }
        if (delta.type === "thinking_delta") { block.thinking += delta.thinking; yield deltaChunk({ reasoning_content: delta.thinking }); }
        if (delta.type === "signature_delta") block.signature = (block.signature || "") + delta.signature;
        if (delta.type === "input_json_delta") {
          argumentsByIndex.set(data.index, (argumentsByIndex.get(data.index) || "") + delta.partial_json);
          yield deltaChunk({ tool_calls: [{ index: data.index, function: { arguments: delta.partial_json } }] });
        }
      }
      if (data.type === "content_block_stop" && blocks[data.index]?.type === "tool_use") {
        const args = argumentsByIndex.get(data.index);
        blocks[data.index].input = args ? JSON.parse(args) : blocks[data.index].input || {};
        if (!args) yield deltaChunk({ tool_calls: [{ index: data.index, function: { arguments: JSON.stringify(blocks[data.index].input) } }] });
      }
      if (data.type === "message_delta") { usage = { ...usage, ...data.usage }; yield deltaChunk({}, data.delta?.stop_reason); }
      if (data.type === "message_stop") {
        finished = true;
        yield { usage: normalizeUsage(provider, usage), providerState: { provider, model: opts.model, content: blocks.filter(Boolean) } };
      }
    } else if (provider === "openai") {
      if (data.type === "response.output_text.delta") yield deltaChunk({ content: data.delta });
      if (data.type === "response.reasoning_summary_text.delta") yield deltaChunk({ reasoning_content: data.delta });
      if (data.type === "response.output_item.added" && data.item.type === "function_call") {
        callIndexes.set(data.output_index, data.item);
        argumentsByIndex.set(data.output_index, "");
        yield deltaChunk({ tool_calls: [{ index: data.output_index, id: data.item.call_id, type: "function", function: { name: data.item.name, arguments: "" } }] });
      }
      if (data.type === "response.function_call_arguments.delta") {
        argumentsByIndex.set(data.output_index, (argumentsByIndex.get(data.output_index) || "") + data.delta);
        yield deltaChunk({ tool_calls: [{ index: data.output_index, function: { arguments: data.delta } }] });
      }
      if (data.type === "response.output_item.done" && data.item.type === "function_call" && !argumentsByIndex.get(data.output_index)) {
        yield deltaChunk({ tool_calls: [{ index: data.output_index, ...(callIndexes.has(data.output_index) ? {} : { id: data.item.call_id, type: "function" }),
          function: { ...(callIndexes.has(data.output_index) ? {} : { name: data.item.name }), arguments: data.item.arguments } }] });
      }
      if (data.type === "response.incomplete") throw new Error(`OpenAI response incomplete: ${data.response?.incomplete_details?.reason || "unknown reason"}`);
      if (data.type === "response.completed") {
        finished = true;
        yield { ...deltaChunk({}, "stop"), usage: normalizeUsage(provider, data.response.usage), providerState: { provider, model: opts.model, output: data.response.output || [] } };
      }
    } else {
      if (data.done || data.choices?.[0]?.finish_reason) finished = true;
      if (!data.done) yield { ...data, ...(data.usage ? { usage: normalizeUsage(provider, data.usage) } : {}) };
    }
  }
  if (!finished) {
    const error = new Error("Provider stream ended before completion");
    error.code = "ECONNRESET";
    throw error;
  }
}
