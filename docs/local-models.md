# Local Bonsai 2.5 with Switchyard

Switchyard connects to an already running inference server. The model weights
remain on disk between runs; the inference runtime loads weights and context
into VRAM/RAM. Switchyard does not install drivers, download weights, or start
the inference server automatically.

## Windows setup on the GPU PC

Use PrismML's [official demo](https://github.com/PrismML-Eng/Bonsai-demo) and
[model card](https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF).
PTQ1_0 requires the PrismML llama.cpp fork; official Q2_0 requires upstream
llama.cpp b11556 or newer. A generic older GGUF runtime is insufficient.
The official setup currently selects the CUDA PTQ1_0 variant on NVIDIA GPUs.

```powershell
git clone https://github.com/PrismML-Eng/Bonsai-demo.git
Set-Location Bonsai-demo
$env:BONSAI_OPENWEBUI = '0'
$env:BONSAI_CODE_INTERPRETER = '0'
.\setup.ps1
$env:BONSAI_CTX = '65536'
.\scripts\start_llama_server.ps1 -np 1 --alias bonsai
```

These commands download several GB. Keep that server running. In another
PowerShell window in the project to work on:

```powershell
switchyard --provider local --model bonsai --effort medium --compact-limit 65536 --max-tokens 4096 -p "Inspect this project and summarize its structure."
```

The server normally binds to loopback at port 8080. To confirm its actual model
ID, query `(Invoke-RestMethod http://127.0.0.1:8080/v1/models).data`. Use that ID
with `--model` if not using the `bonsai` alias. Run the official launcher's
`--jinja` tool-calling path (enabled for 27B) rather than an arbitrary chat template.

## Serving configuration and workers

| Setting | Default | Purpose |
| --- | --- | --- |
| `LOCAL_BASE_URL` / `--base-url` | `http://127.0.0.1:8080/v1` | Chat Completions API base, including `/v1` |
| `LOCAL_MODEL` / `--model` | `bonsai` | Exact served ID or explicit server alias |
| `LOCAL_CONTEXT_LIMIT` / `--compact-limit` | 65536 | Must match the server's configured context per request |
| `LOCAL_API_KEY` | unset | Optional authentication for a protected server |
| `--max-tokens` | 4096 for local CLI sessions | Output reserve, part of the total context |
| `--effort` | `high` maps to `xhigh` | Prefer `medium` for shorter Bonsai reasoning |

For a cloud coordinator spawning local workers, set `LOCAL_BASE_URL`,
`LOCAL_MODEL` and `LOCAL_CONTEXT_LIMIT` in the coordinator's environment before
starting it. For example:

```powershell
$env:LOCAL_BASE_URL = 'http://127.0.0.1:8080/v1'
$env:LOCAL_MODEL = 'bonsai'
$env:LOCAL_CONTEXT_LIMIT = '65536'
```

Workers of a local coordinator inherit its explicit endpoint and context.
Cross-provider workers use the local environment configuration. They never
inherit a cloud model's larger window. Worker output reserves are capped at a
quarter of the local context. Keep the inference server at one request slot
initially and use orchestration `maxConcurrency: 1`; Switchyard does not manage
the server's request queue or reserve VRAM across unrelated runs.

Jev can consider reachable local catalog models when local is explicitly selected
or `LOCAL_BASE_URL` is set. Its token still must pass the startup probe. Context
admission includes prompt, tool schemas, output reserve and a safety margin.
The effective deployment context, not the theoretical 262K checkpoint window,
is used. Local API token cost is zero, excluding hardware and electricity;
Jev and cloud fallback calls have their own charges. This integration initially
serves text and tools; image input remains disabled even if a vision projector
is installed. The provider appears in the connection/model pickers as Local / Bonsai.

The full default prompt and tool schemas did not fit the 8K mock deployment.
The read-only worker CLI round-trip test passes at 32K; the full coordinator
tool set exceeded 32K and is tested at 64K. For a smaller read-only deployment,
set the server and `--compact-limit` to 32768 and use `--permission review`.
Lower serving contexts need a smaller
system prompt/tool surface and measured admission checks; do not simply disable
compaction to hide a context-fit error. Disk size is not total inference memory.

## Validation before release

Run `node --test scripts/self-test-local.mjs`, `npm run test:providers`,
`npm run test:pricing`, `npm run test:compaction`, and `npm run check`.
The local tests include a real CLI subprocess against a mock HTTP/SSE server,
native tool-result pairing, optional authentication, LLM compaction, routing
admission, and a real detached worker preserving its endpoint/context. They do
not load Bonsai.

On the release PC, record the runtime build and model filename; verify GPU
offload and peak VRAM with `nvidia-smi`. Validate a real read-only tool round
trip, a small edit in a disposable project, compaction and session resume,
and two sequential workers preserving the configured context. Measure prompt
processing, time to first answer, decode speed, and tool retry rate. Check
streamed reasoning/final answer separation and medium vs xhigh. Increase
context or enable MTP only after measuring memory and correctness. Run the
official demo's API smoke checks against the same endpoint as an additional
model/runtime check. Build/tag/publish only after this hardware validation.

No GPU benchmark, real-model tool reliability result, or release publication
is claimed by this integration's mock-server checks.
