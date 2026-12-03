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
| `server/` | Pool server (Node 22, `node:sqlite`, zero config) |

## Build the APK

Requirements: JDK 17+, Android SDK 36, NDK 28.2.13676358 and CMake 3.31.6. The build fetches llama.cpp and stable-diffusion.cpp with CMake FetchContent.

```sh
./gradlew assembleRelease   # -> app/build/outputs/apk/release/app-release.apk
```

## Run the pool server

The app talks to one pool server that you and your friends share. The server needs **https**: API keys travel to it, and the app refuses plain http addresses.

```sh
cd server
docker build -t waveflow-pool .
docker run -d -p 8787:8787 -v waveflow-data:/app/data -e DAILY_LIMIT=50 waveflow-pool
```

Put it behind any https reverse proxy (Caddy, nginx, a Fly.io or Render deployment). Then paste its address in **Settings → Pool server** on every phone.

| Env var | Default | Meaning |
|---|---|---|
| `DAILY_LIMIT` | `50` | Requests per member per UTC day, counting chat and images |
| `PORT` | `8787` | Listen port |
| `DATA_DIR` | `./data` | Holds the SQLite database and the encryption key |
| `POOL_SECRET` | generated | Optional passphrase for encrypting keys. If unset, a random key is saved to `data/secret.key`. |

How the pool works:

- Keys are checked when added (by listing their models) and stored AES-256-GCM encrypted. They only ever go from the server to the provider, never to other members' phones.
- Requests try your own key first, then other members' keys in random order.
- A key the provider rejects (401/402/403) is marked invalid. A rate-limited or failing key (429/5xx) is skipped, and the request moves on to the next key.
- A request that fails before any output arrives doesn't count toward your limit.
- Supported providers: OpenAI, Anthropic (official SDK), Google Gemini, OpenRouter, Groq, Mistral, DeepSeek and xAI. The provider is detected from the key's prefix.

Tests: `cd server && npm install && npm test`.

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
