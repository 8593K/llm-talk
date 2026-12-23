# llm-talk

DeepSeek Harness 的连续语音对话插件——用嘴巴跟你的 AI 代理说话。

[English](README.md) | 中文

## 它能干什么

llm-talk 给你的 DSH 代理装上嘴巴耳朵。调用 `llm_talk` 工具就能进语音模式——插件收音、转写、把文字送到代理的会话里。代理用 `llm_talk_speak` 带声音回你。

- **连续语音模式**——一 call 就进语音模式；按 F9 切录音，F10 退出，或者说「停」
- **语音输出**——用 `llm_talk_speak` 让代理说话（edge-tts，零外部依赖；edge-tts 超时自动切 Matcha-TTS 本地合成）
- **全局热键**——pynput 监听 F9/F10，窗口在后台也生效
- **ASR 自管**——启动探测 52000 端口；没跑就自动拉起 speech.cpp，退出时关掉
- **人设档案**——`prompt.md` 人设文件注入语音模式提示词（config 的 `personaFile` 可配）
- **无黑框**——用 pythonw.exe 起，只留一个 tkinter 录音小窗；日志落盘 voice_loop.log

## 差异化——全本地链路

大多数 DSH 语音插件依赖浏览器 Web Speech API 或云端 TTS/ASR（OpenAI、Groq、DashScope、火山引擎、Edge 在线）。llm-talk 把**整条链路放在本地**——不用云端 API、不按次计费、你的声音不出本机：

| 环节 | llm-talk 用的 | 它替代的云端方案 |
|---|---|---|
| 收音 | `sounddevice`（本地麦克风） | 浏览器 Web Speech API |
| 静音断句 | 本地 VAD | — |
| 语音转文字 | **speech.cpp** 本地 ASR（`qwen3-asr-0.6b`，52000 端口） | 云端 Whisper / Groq / DashScope |
| 理解 + 回话 | 经桥送到**当前会话**（当前会话负责理解+回话；dsh-world 桥可兼容，也可走云端 LLM 接口） | 云端 LLM 接口 |
| 文字转语音 | **`llm_talk_speak`**（edge-tts，内置） | 云端 TTS（Edge 在线、OpenAI 等） |

- **零成本**——不用 API key、不按次计费；ASR 模型下载一次就在本机跑
- **隐私**——音频本地转写，不发往任何第三方语音服务
- **随处可控**——全局 F9/F10 热键 + 小窗，DSH 最小化或你干别的事的时候也好使

> 唯一的网络触点只是安装时可选的一次性下载（ASR 模型 + speech.cpp 二进制）；之后整条对话链路全在本地。

## 前置条件

1. **DeepSeek Harness**——插件跑在 DSH 里，借它内置的 LLM 通道
2. **speech.cpp ASR 服务**——`speech serve qwen3-asr-0.6b --port 52000`（或者让插件自动拉起）
3. **管理员权限**——全局热键要管理员权限跑 DSH（不然 pynput 收不到按键）

> dsh-world 桥不再是前置条件：插件没有它也能跑（比如走云端 LLM 接口）；检测到没有 dsh-world 时**不会**自动帮你生成桥。

## 安装

**一键安装**（推荐）：
```
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```
这一条命令全搞定：建 `.venv`、装依赖、检查 speech.cpp、把插件复制进 DSH projects。
缺什么会提示你（speech.exe 放 `%LOCALAPPDATA%\Programs\speech.cpp\current\`）。dsh-world 桥可选，没找到也不会自动创建。

**手动安装**：
1. 把插件目录复制到你的 DSH projects 目录（例如 `<你的DSH>/projects/llm-talk`）
2. 在 DSH 设置里启用插件
3. 装 Python 环境：
   ```
   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
   ```
   这在插件目录里建 `.venv`，按 `requirements.txt` 装依赖
   （Python 3.9+；`numpy`、`sounddevice`、`httpx`、`pynput`）

## 用法

在会话里说「开语音模式」或者「开桥」，代理就会调 `llm_talk` 工具。

- **F9** = 切录音（说「停」退语音模式）
- **F10** = 退语音环
- 窗口最小化或者你干别的事的时候也好使

### 语音输出：`llm_talk_speak`

让代理说话用 `llm_talk_speak` 工具：

```
llm_talk_speak(text="你好，我是你的语音助手", emotion="happy")
```

- **text** — 要说话的文字（短而自然；长内容拆成多次调用）
- **emotion** — neutral（默认）/ happy / excited / sad，影响语速和音高
- 零外部依赖——用内置 edge-tts（晓伊音色），不用 API key
- 串行队列 + 同句去重——同一句话已在队列就跳过

## 配置

配置外置在 `config.json`，JS 和 Python 共用：

```json
{
  "bridgeFile": "myworld",      // 世界名 → DSH_HOME/worlds/<name>/bridge.json；留空 = 默认桥；也支持相对/绝对路径
  "exitCommand": "停",         // 退出命令
  "asrPort": 52000,            // ASR 服务端口
  "asrEnabled": true,          // ASR 开关（设置页可开关，切换时自动写入）
  "speechExe": "",             // 留空 = 默认路径（LOCALAPPDATA/Programs/speech.cpp/current/speech.exe）
  "pythonPath": "",            // 留空 = 自动找插件自己的 .venv
  "language": "zh",            // 界面语言：zh（中文）/ en（英文），默认中文
  "personaFile": "prompt.md",  // 人设档案文件，注入语音模式提示词；绝对路径或相对插件目录；默认 prompt.md；留空 = 不注入人设
  "silenceMs": 2000,           // 距最后一个说话块满多少毫秒静音就切句（默认 2s）
  "minSpeechMs": 300,          // 一句里至少多少毫秒人声才算数（默认 0.3s）
  "vadThreshold": 0.01,        // VAD 能量阈值，噪声大可调到 0.02~0.03
  "filterProvider": "basalt",  // 中间 LLM 过滤的 provider
  "filterModel": "Qwen4-35B-A3B", // 中间 LLM 过滤的 model（注意大小写）
  "filterPromptFile": "filter-prompt.md", // 过滤 prompt 文件
  "filterMaxTokens": 300,      // 过滤 LLM 的 maxTokens
  "filterTimeoutMs": 6000,     // 过滤 LLM 超时（毫秒），超时 fail-open 原文直送
  "voicePromptFile": "voice-prompt.md" // 语音系统提示词文件（派工/汇报/改主意规则）
}
```

> **注意**：语音环收音、转写后，**经中间 LLM（basalt，走宿主 `/voice/filter`）过滤总结，再发桥**送到**当前会话**（不是家会话）。主 LLM（理解+回话）跑在当前会话里，所以主模型在会话那边配；过滤模型在 llm-talk 的 config 里配（`filterProvider`/`filterModel`）。过滤失败会 fail-open（原文直送），不丢话。

`cordis.patch.yml` 里的配置覆盖 `config.json`（优先级：cordis > config.json > 内置默认）。

> **Matcha-TTS 模型**：edge-tts 超时兜底的 Matcha-TTS 本地合成需要模型文件放 `models/matcha/`——`model-steps-3.onnx`、`vocos-22khz-univ.onnx`、`lexicon.txt`、`tokens.txt`（可选 `phone.fst`/`date.fst`/`number.fst` 做文本正则）。

## 语言切换

设置页有 **Language** 下拉（中文 / English）和 **Save** 按钮：

- 选语言只改内存，点 **Save** 才写回 `config.json`（永久保存）
- 下次起语音环读 `config.json` 的 `language`，小窗 GUI 和设置页文字跟着切
- 留空 = 中文（默认）

## 文件结构

```
llm-talk/
├── package.json          # 插件元数据
├── cordis.patch.yml      # 插件配置（DSH 加载）
├── config.json           # 外置配置（JS/Python 共用）
├── prompt.md             # 人设档案（注入语音模式提示词）
├── filter-prompt.md      # 中间 LLM 过滤 prompt（判有效信息 + 压缩摘要）
├── voice-prompt.md       # 语音系统提示词（派工/汇报/改主意规则）
├── requirements.txt      # Python 依赖
├── icon.svg              # 插件图标
├── locale/               # 多语言（zh/en）
├── src/
│   ├── index.js          # 插件主逻辑（HTTP 代理 + 工具注册 + /voice/filter 过滤端点）
│   ├── client.js         # Client 半边（设置页按钮，状态由宿主 /state 轮询决定）
│   ├── voice_loop.py     # 语音交互循环（收音→VAD 切句→STT→过滤总结→发桥去当前会话）
│   ├── tts.py            # TTS 模块（edge-tts 合成 + 播放）
│   ├── matcha_tts.py     # Matcha-TTS 本地合成（sherpa-onnx，edge-tts 超时兜底）
│   ├── edge-tts.js       # edge-tts 协议客户端（Node.js，供 llm_talk_speak 用）
│   └── edge-drm-v2.js    # edge-tts DRM 令牌生成器
└── scripts/
    ├── install.ps1       # 一键安装（venv+依赖+检查 speech/桥+装进 DSH）
    ├── setup.ps1         # 环境搭建（建 .venv + 装依赖）
    ├── speak.bat         # 语音播放 BAT 文件
    └── speak.ps1         # 语音播放 PowerShell 脚本
```

## 依赖

- **Python**：`numpy`、`sounddevice`、`httpx`、`pynput`、`edge-tts`、`sherpa-onnx`（Matcha-TTS 本地合成）
- **Node.js**：`ws`（edge-tts WebSocket 用，llm_talk_speak 内置）
- **外部服务**：speech.cpp ASR（52000 端口）、dsh-world 桥（bridge.json，可兼容/可选）

## 注意

- 语音环的 LLM 走 DSH 内置 llm 服务（用你配好的通道，不用单独填 key）
- 插件另起一个本地 OpenAI 兼容代理（`/v1/chat/completions`）供外部客户端调 DSH 的 LLM；语音环本身经桥发当前会话，不走这个代理
- 全局热键要管理员权限跑 DSH（不然 pynput 收不到按键）
- ASR 服务自管：启动探测 52000，没跑就自动拉起，退出时关掉
- 无黑框：用 pythonw.exe 起，日志落盘 voice_loop.log
