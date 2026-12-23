# llm-talk

A continuous voice conversation plugin for DeepSeek Harness — talk to your AI agent by voice.

## What it does

llm-talk gives your DSH agent a voice. Call the `llm_talk` tool and start speaking — the plugin captures audio, transcribes it, and delivers the text to your agent's session. Your agent replies with voice via `llm_talk_speak`.

- **Continuous voice mode** — one call enters voice mode; press F9 to toggle recording, F10 to exit, or just say "stop"
- **Voice output** — use `llm_talk_speak` to make your agent speak (edge-tts, zero external dependencies; falls back to Matcha-TTS local synthesis when edge-tts times out)
- **Global hotkeys** — pynput listens for F9/F10 even when the window is in the background
- **Self-managed ASR** — probes port 52000 on startup; auto-launches speech.cpp if not running, shuts it down on exit
- **Persona profile** — a `prompt.md` persona file is injected into the voice-mode prompt (configurable via `personaFile`)
- **No console window** — runs via pythonw.exe with a small tkinter recording overlay; logs go to voice_loop.log

## Why it's different — fully local pipeline

Most DSH voice plugins lean on the browser Web Speech API or cloud TTS/ASR (OpenAI, Groq, DashScope, Volcengine, Edge online). llm-talk runs the **whole chain locally** — no cloud API, no per-request cost, and your voice never leaves the machine:

| Stage | What llm-talk uses | Cloud alternative it replaces |
|---|---|---|
| Capture | `sounddevice` (local mic) | browser Web Speech API |
| Voice activity | local VAD (silence split) | — |
| Speech-to-text | **speech.cpp** local ASR (`qwen3-asr-0.6b`, port 52000) | cloud Whisper / Groq / DashScope |
| Understanding + reply | over the bridge to the **current session** (the current session handles understanding + reply; dsh-world bridge is compatible, can also fall back to a cloud LLM endpoint) | cloud LLM endpoint |
| Text-to-speech | **`llm_talk_speak`** (edge-tts, built-in) | cloud TTS (Edge online, OpenAI, etc.) |

- **Zero cost** — no API key, no per-request billing; the ASR model downloads once and runs on your machine
- **Private** — audio is transcribed locally; nothing is sent to a third-party speech service
- **Controllable anywhere** — global F9/F10 hotkeys plus a small overlay window keep it usable even when DSH is minimized or you're working in another app

> The only network touchpoint is the optional one-time download of the ASR model and the speech.cpp binary during install; after that the conversation pipeline is entirely local.

## Requirements

1. **DeepSeek Harness** — the plugin runs inside DSH and uses its built-in LLM channel
2. **speech.cpp ASR service** — `speech serve qwen3-asr-0.6b --port 52000` (or let the plugin auto-launch it)
3. **Administrator privileges** — global hotkeys require running DSH as administrator (pynput cannot capture keys otherwise)

> The dsh-world bridge is no longer a requirement: the plugin works without it (e.g. via a cloud LLM endpoint); if dsh-world is missing, the bridge will NOT be auto-generated.

## Installation

**One-click install** (recommended):
```
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```
This single command handles everything: creates `.venv`, installs dependencies, checks for speech.cpp, and copies the plugin into DSH projects.
If anything is missing, it will prompt you (speech.exe goes to `%LOCALAPPDATA%\Programs\speech.cpp\current\`). The dsh-world bridge is optional; if not found, it will NOT be auto-created.

**Manual install**:
1. Copy the plugin directory into your DSH projects directory (e.g. `<your-DSH>/projects/llm-talk`)
2. Enable the plugin in DSH settings
3. Install the Python environment:
   ```
   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
   ```
   This creates a `.venv` inside the plugin directory and installs dependencies from `requirements.txt`
   (Python 3.9+; `numpy`, `sounddevice`, `httpx`, `pynput`)

## Usage

Say "start voice mode" or "open bridge" in your session, and the agent calls the `llm_talk` tool.

- **F9** = toggle recording (say "stop" to exit voice mode)
- **F10** = exit voice loop
- Works even when the window is minimized or you're doing something else

### Voice output: `llm_talk_speak`

To make your agent speak, use the `llm_talk_speak` tool:

```
llm_talk_speak(text="Hello, I am your voice assistant", emotion="happy")
```

- **text** — the text to speak (short and natural; split long content into multiple calls)
- **emotion** — neutral (default) / happy / excited / sad, affects speech rate and pitch
- Zero external dependencies — uses built-in edge-tts (Xiaoyi voice), no API key needed
- Serial queue with dedup — same sentence already queued will be skipped

## Configuration

Configuration is externalized in `config.json`, shared by both JS and Python:

```json
{
  "bridgeFile": "myworld",      // World name → DSH_HOME/worlds/<name>/bridge.json; empty = default bridge; relative/absolute paths also work
  "exitCommand": "停",         // Exit command
  "asrPort": 52000,            // ASR service port
  "asrEnabled": true,          // ASR switch (toggleable on the settings page, written automatically when toggled)
  "speechExe": "",             // Empty = default path (LOCALAPPDATA/Programs/speech.cpp/current/speech.exe)
  "pythonPath": "",            // Empty = auto-find plugin's own .venv
  "language": "zh",            // UI language: zh (Chinese) / en (English), default zh
  "personaFile": "prompt.md",  // Persona profile file injected into the voice-mode prompt; absolute path, or relative to the plugin directory; default prompt.md; empty = no persona
  "silenceMs": 2000,           // Silence this many ms after the last speech chunk to split the sentence (default 2s)
  "minSpeechMs": 300,          // A speech chunk must be at least this many ms to count (default 0.3s)
  "vadThreshold": 0.01,        // VAD energy threshold; raise to 0.02~0.03 in noisy environments
  "filterProvider": "basalt",  // Provider for the intermediate LLM filter
  "filterModel": "Qwen4-35B-A3B", // Model for the intermediate LLM filter (mind the casing)
  "filterPromptFile": "filter-prompt.md", // Filter prompt file
  "filterMaxTokens": 300,      // maxTokens for the filter LLM
  "filterTimeoutMs": 6000,     // Filter LLM timeout (ms); on timeout, fail-open and send the raw text
  "voicePromptFile": "voice-prompt.md" // Voice system prompt file (dispatch/report/change-mind rules)
}
```

> **Note**: After capturing and transcribing, the voice loop runs the text through an **intermediate LLM filter** (basalt, via the host's `/voice/filter`) to summarize it, then sends it over the bridge to the **current session** (not the home session). The main LLM (understanding + reply) runs in the current session, so the main model is configured there, not in llm-talk's config; the filter model is configured in llm-talk's config (`filterProvider`/`filterModel`). If the filter fails, it fails open (sends the raw text) so nothing is lost.

The config in `cordis.patch.yml` overrides `config.json` (priority: cordis > config.json > built-in defaults).

> **Matcha-TTS models**: The Matcha-TTS local synthesis (edge-tts fallback) needs model files in `models/matcha/` — `model-steps-3.onnx`, `vocos-22khz-univ.onnx`, `lexicon.txt`, `tokens.txt` (optional `phone.fst`/`date.fst`/`number.fst` for text normalization).

## Language switch

The settings page has a **Language** dropdown (中文 / English) and a **Save** button:

- Choosing a language only changes memory; clicking **Save** writes it back to `config.json` (permanent)
- The next voice loop reads `language` from `config.json`; the overlay GUI and settings page text follow
- Empty = Chinese (default)

## File structure

```
llm-talk/
├── package.json          # Plugin metadata
├── cordis.patch.yml      # Plugin config (loaded by DSH)
├── config.json           # External config (shared by JS/Python)
├── prompt.md             # Persona profile (injected into voice-mode prompt)
├── voice-prompt.md       # Voice-mode system prompt (injected when voice mode active)
├── filter-prompt.md      # LLM filter prompt (for transcript summarization)
├── requirements.txt      # Python dependencies
├── icon.svg              # Plugin icon
├── locale/               # Multi-language (zh/en)
├── src/
│   ├── index.js          # Main plugin logic (HTTP proxy + tool registration + /voice/filter filter endpoint)
│   ├── client.js         # Client half (settings-page toggle button)
│   ├── voice_loop.py     # Voice interaction loop (capture→VAD sentence splitting→STT→filter summary→bridge to current session)
│   ├── tts.py            # TTS module (edge-tts synthesis + playback)
│   ├── matcha_tts.py     # Matcha-TTS local synthesis (sherpa-onnx, edge-tts fallback)
│   ├── edge-tts.js       # edge-tts protocol client (Node.js, for llm_talk_speak)
│   └── edge-drm-v2.js    # edge-tts DRM token generator
└── scripts/
    ├── install.ps1       # One-click install (venv+deps+check speech/bridge+install to DSH)
    ├── setup.ps1         # Environment setup (create .venv + install deps)
    ├── speak.bat         # Voice playback BAT file
    └── speak.ps1         # Voice playback PowerShell script
```

## Dependencies

- **Python**: `numpy`, `sounddevice`, `httpx`, `pynput`, `edge-tts`, `sherpa-onnx` (Matcha-TTS local synthesis)
- **Node.js**: `ws` (for edge-tts WebSocket, bundled with llm_talk_speak)
- **External services**: speech.cpp ASR (port 52000), dsh-world bridge (bridge.json, compatible/optional)

## Notes

- The voice loop's LLM goes through DSH's built-in llm service (uses your configured channel, no separate key needed)
- The plugin also starts a local OpenAI-compatible proxy (`/v1/chat/completions`) for external clients to call DSH's LLM; the voice loop itself sends over the bridge to the current session, not through this proxy
- Global hotkeys require running DSH as administrator (pynput cannot capture keys otherwise)
- ASR service is self-managed: probes 52000 on startup, auto-launches if not running, shuts down on exit
- No console window: runs via pythonw.exe, logs go to voice_loop.log
