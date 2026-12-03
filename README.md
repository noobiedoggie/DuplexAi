# WaveFlow

An Android AI chat app in the style of Claude: white and navy, smooth and minimal. It has two kinds of models:

- **On-device models** you download inside the app. They run offline on the phone: chat and coding LLMs through llama.cpp, image generation through stable-diffusion.cpp.
- **A shared API key pool.** Paste an API key in Settings and it joins the pool. You can then use every model behind every member's key, up to a daily limit. When you hit the limit, your key leaves the pool and you lose access to all pooled keys (yours included) until midnight UTC.

When a model writes a file (HTML, React, SVG, Markdown, JavaScript, Python), WaveFlow shows it as an artifact card. You can run it live inside the app, read the code, copy it or download it to `Download/WaveFlow`.

## Install

Grab `WaveFlow.apk` (arm64 phones, Android 10+) and open it on your phone. You'll need to allow installs from your browser or file manager.

The APK is signed with a debug key. If a later version is signed with a different key, Android won't update over it: uninstall first.

## Project layout

| Path | What it is |
|---|---|
| `app/src/main/assets/web/` | The whole UI (vanilla JS, `marked`, DOMPurify, highlight.js). It runs in a WebView. |
| `app/src/main/java/ai/duplex/app/` | Activity, plus `Bridge.kt` (downloads, inference, saving files) exposed to JS as `DuplexNative` |
| `app/src/main/cpp/duplex_llama.cpp` | JNI wrapper around llama.cpp: chat templates, KV-cache reuse and UTF-8-safe streaming |
| `sdnative/` | Separate module for stable-diffusion.cpp. Its ggml is statically linked and its symbols hidden, so it can't clash with llama.cpp's. |
| `server/` | Pool server: a Cloudflare Worker with a SQLite-backed Durable Object |
| `pc/` | WaveFlow for PC: a Node server (node-llama-cpp, MCP client) that serves the same UI to an Edge/Chrome app window |

## Build the APK

Requirements: JDK 17+, Android SDK 36, NDK 28.2.13676358 and CMake 3.31.6. The build fetches llama.cpp and stable-diffusion.cpp with CMake FetchContent.

```sh
./gradlew assembleRelease   # -> app/build/outputs/apk/release/app-release.apk
```

## The pool server

The shared key pool needs one server that holds the encrypted keys and counts daily limits. It's a
Cloudflare Worker (`server/`, configured by `wrangler.toml` at the repo root): free, no credit card, always on. Its address is built into the app
(`POOL_URL` in `app/src/main/assets/web/app.js`), so members never type an address.

**Deploy it (once):** open this link, sign in to Cloudflare (or create a free account), and confirm:

https://deploy.workers.cloudflare.com/?url=https://github.com/noobiedoggie/DuplexAi

Or connect the repo in the Cloudflare dashboard (Workers & Pages → Create → Import a repository) with the default settings. The Worker name must match `name` in `wrangler.toml`.

You get an address like `https://duplexai.<your-name>.workers.dev`. Put it in `POOL_URL` and rebuild the APK.

| Setting (Worker variables) | Default | Meaning |
|---|---|---|
| `DAILY_LIMIT` | `100` | Base credits per member per UTC day. A message uses 1 (light models: mini, flash, haiku, Groq, DeepSeek), 3 (standard) or 10 (Opus, `-pro`, o1); an image uses 5; a Google search uses 1 |
| `POOL_SECRET` | none | Optional secret to encrypt keys with. Without it, the key is generated and stored next to the data. |

How the pool works:

- Keys are checked when added (by listing their models) and stored AES-256-GCM encrypted. They only ever go from the server to the provider, never to other members' phones.
- Requests try your own key first, then other members' keys in random order.
- A key the provider rejects (401/402/403) is marked invalid. A rate-limited or failing key (429/5xx) is skipped, and the request moves on to the next key.
- A request that fails before any answer arrives doesn't count toward your limit.
- Answers stream straight from the provider through the server; the app decodes them.
- Keys worth more give their owner more credits: +1 a day per dollar, up to +500 a key. The worth is the balance where the provider reports one (OpenRouter, DeepSeek), or the spend implied by the account's usage tier (OpenAI, Anthropic: read from the rate-limit headers of a tiny request). Re-checked once a day. Other providers count as $0.
- Web search (`POST /v1/search`, the Search chip in the app): members search the whole web through a pooled key that can (1 credit): Gemini (Google Search grounding), Claude (web search tool) or OpenAI (web search tool, Responses API). Their own keys go first, then up to two other members' keys. Guests, and any failed search, get Wikipedia for free: the Wikipedia in the phone's language first, then English; the app says why it fell back. The results go into the model's instructions with numbered sources; for image models they describe what the subject looks like, so a named character comes out right.
- Supported providers: OpenAI, Anthropic (official SDK), Google Gemini, OpenRouter, Groq, Mistral, DeepSeek and xAI. The provider is detected from the key's prefix.

Tests: `npm install && npm test` at the repo root. Local run: `npm run dev -w server`.

> **Heads-up:** most providers' terms forbid sharing API keys with other people. Run a pool only with people whose usage you're willing to answer for.

## On-device model catalog

| Model | Use | Download | RAM |
|---|---|---|---|
| Qwen3.5 0.8B | fast chat | 0.8 GB | 2 GB |
| Qwen2.5 Coder 1.5B / 3B / 7B | coding | 1.1 / 2.1 / 4.7 GB | 3 / 4 / 8 GB |
| Gemma 4 E2B / E4B | general, multilingual | 2.8 / 4.6 GB | 5 / 8 GB |
| Qwen3.5 4B | reasoning, coding | 3.0 GB | 6 GB |
| SDXS 512 | images in about 1 step | 0.7 GB | 2 GB |
| SD Turbo | images in 4 steps | 2.0 GB | 4 GB |

Any other GGUF can be added from **Models → Add a custom model** with an https link to the `.gguf` file.

## WaveFlow for PC

`pc/` runs the same UI on a PC, with bigger models (Qwen3.5 up to 35B, gpt-oss 20B, Gemma 4 31B, Devstral, GLM-4.7 Flash, Qwen3 Coder 30B) and MCP tools.

- **Run from source:** `cd pc && npm install && npm start` (Node 22+). Models and settings live in `~/WaveFlow`.
- **Windows build:** `cd pc && npm run build:win` makes `pc/dist/WaveFlow-PC-win64.zip` (portable: unzip, double-click `WaveFlow.cmd`).
- **MCP tools:** Settings → Tools adds Roblox Studio, Blender, or any MCP server by command (`npx -y …`) or URL. Local models and shared API models can call them.
- **Phone link:** the PC holds a WebSocket to the pool server. Settings → *Show a pairing code* gives a one-time 6-digit code; the phone types it under Settings → *Your PC* and then sees the PC's models in its model menu. Chats are relayed through the pool server, so it works from anywhere.
- The server only listens on 127.0.0.1 and only answers its own window (Host, Origin and `X-WaveFlow` header checks).

Tests: `cd pc && npm test`.
