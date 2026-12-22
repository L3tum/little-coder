# Configuring models

How little-coder registers model providers and how per-model profiles are resolved. Your model file is the whole catalog — the package ships none — and profiles in `settings.json` tune registered models without registering anything.

Overview and quick start: [README — Configuring models](../README.md#configuring-models).

## The model file

The `llama-cpp-provider` extension reads one file at startup and registers every provider in it via pi's `registerProvider()`. Nothing ships at the package root any more, so there is no install-time copy to edit, no copy for `npm install -g` to overwrite, and no package provider that survives behind your back.

Resolution order (one file wins outright; nothing merges across paths):

1. `$LITTLE_CODER_MODELS_FILE` — explicit path, useful for ad-hoc tests.
2. `$XDG_CONFIG_HOME/little-coder/models.json` — chosen whenever `XDG_CONFIG_HOME` is set. It does **not** fall through to `~/.config` if that path is missing, so either leave `XDG_CONFIG_HOME` unset or put the file where it points.
3. `~/.config/little-coder/models.json`

If no file is found, the extension logs `[llama-cpp-provider] no providers loaded — checked: <paths and their status>` and registers nothing. pi's own cloud providers (Anthropic, OpenAI, Google, AWS Bedrock) are unaffected; `llamacpp/…`, `ollama/…` and `lmstudio/…` only exist if you declare them.

**No deep-merge, per provider or per model.** Each top-level provider key you write is taken verbatim; there is no shipped entry underneath it to inherit fields from, and no provider you omitted gets invented. To run two local servers, declare two provider keys.

Example — one llama.cpp server with the two models little-coder is tuned for, on a non-default port:

```json
{
  "providers": {
    "llamacpp": {
      "api": "openai-completions",
      "baseUrl": "http://127.0.0.1:8888/v1",
      "apiKey": "LLAMACPP_API_KEY",
      "models": [
        {
          "id": "Qwen-3.8-27B",
          "name": "Qwen3.8-27B (local llama.cpp, 64K)",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 65536,
          "maxTokens": 0,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        },
        {
          "id": "Qwen-3.8-Flash-Next",
          "name": "Qwen3.8-Flash-Next (local llama.cpp, 128K)",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 131072,
          "maxTokens": 0,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }
      ]
    }
  }
}
```

Then verify with `little-coder --list-models` — you should see `llamacpp/Qwen-3.8-27B` and `llamacpp/Qwen-3.8-Flash-Next`.

`LLAMACPP_BASE_URL`, `OLLAMA_BASE_URL` and `LMSTUDIO_BASE_URL` replace the `baseUrl` of those three providers for a single run. They patch an entry your file already declared and never create one: with no file, setting `LLAMACPP_BASE_URL` alone registers nothing.

**Provider names are load-bearing.** Three ids — `llamacpp`, `ollama`, `lmstudio` — are recognised as local servers, which is what makes `max_tokens: 0` mean "no output cap, let the server clamp". A provider declared under any other name (`vllm`, `llama-swap`, a per-host key) is treated as remote: its profiles miss, and `max_tokens: 0` falls back to "inject no cap" instead of the local path. Name local servers with one of the three.

A live llama.cpp server also gets its `contextWindow` probed at startup (`GET /props` next to the `/v1` root, cached between launches, and the probed number **replaces** the one you wrote). Set `LITTLE_CODER_NO_CTX_PROBE=1` to skip the probe and pin your declared window; `LITTLE_CODER_CTX_PROBE_TIMEOUT_MS` bounds the request.

`.pi/settings.json` is a separate concern: it controls per-model **profiles** (context_limit, temperature, max_tokens, benchmark_overrides) referenced by the `<provider>/<id>` key. Profiles don't register or describe models — they only tune how little-coder runs against models that are already registered. A profile's `max_tokens` is applied to the outgoing request (capped by the model's registered context window); `max_tokens: 0` disables the output cap **on local servers** (llama.cpp/ollama/lmstudio — the server clamps to the remaining context). On a remote provider `max_tokens: 0` simply omits the cap (the model catalog default applies — remote APIs reject the unlimited sentinel). Profiles resolve per key across three scopes, deepest first: the repo's
`.pi/settings.json` (honored only once that repo is trusted), your per-user
`~/.pi/agent/settings.json`, then the package default. The shipped package
default is deliberately tiny — `loop_detection` plus a `default_model_profile`
carrying `max_tokens`, `system_prompt_budget` and `max_retries` — because it is
the one scope an installed user cannot opt out of (project scope is gated on
trust; package scope never is). So per-model and per-benchmark tuning does not
belong there: put it in your user file, or in the repo you are working in.

Keys match exactly except for separators: `normKey()` maps `:` to `-` (a key
written `llamacpp/qwen3.6-35b-a3b` matches the runtime id
`llamacpp/qwen3.6:35b-a3b`) but it does not fold case, and a miss is silent —
you get `default_model_profile`. Write keys in the exact case of the model id
(`llamacpp/Qwen-3.8-27B`, not `llamacpp/qwen-3.8-27b`).

A profile's `max_tokens` caps TOTAL output tokens — unlike the removed `thinking_budget` field, it does not separately cap the reasoning stream: there is no thinking-specific guard anymore.
