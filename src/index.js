/**
 * llm-talk 桥插件
 * 工具 llm_talk：一 call 进连续语音模式（收音→VAD→STT→发桥去家会话）
 * 工具 llm_talk_speak：TTS 合成+播放（edge-tts 晓伊音色，零外部服务依赖）
 * 12-23 重构：纯函数抽到模块顶层，路由表驱动，可变状态收进工厂闭包
 */
import { spawn, spawnSync } from 'child_process'
import { createServer } from 'http'
import { readFile, writeFile } from 'fs/promises'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join, dirname, isAbsolute } from 'path'
import { fileURLToPath } from 'url'

const __dirname_pkg = dirname(fileURLToPath(import.meta.url))

export const name = 'llm-talk'
export const inject = ['tools', 'llm', 'webServer', 'systemPrompt']

// ════════════════════════════════════════════════════════════
// 纯函数区：无副作用、不依赖 ctx/cfg，可单独测试
// ════════════════════════════════════════════════════════════

const DEFAULT_CONFIG = {
  bridgeFile: '',
  exitCommand: '停',
  asrPort: 52000,
  asrEnabled: true,
  speechExe: '',
  pythonPath: '',
  language: 'zh',
  personaFile: 'prompt.md',
  silenceMs: 2000,
  minSpeechMs: 300,
  vadThreshold: 0.01,
  filterProvider: 'basalt',
  filterModel: 'Qwen4-35B-A3B',
  filterPromptFile: 'filter-prompt.md',
  filterMaxTokens: 300,
  filterTimeoutMs: 6000,
  voicePromptFile: 'voice-prompt.md',
}

// 相对路径 → 插件目录下解析；绝对路径 / 空串原样返回
const resolveUnderPkg = (p) => (!p || isAbsolute(p) ? p : join(__dirname_pkg, '..', p))

// 配置归一化：纯函数，返回新对象，不修改输入
const normalizeConfig = (cfg) => {
  const dshHome = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME, '.dsh')
  const bridge = !cfg.bridgeFile
    ? join(dshHome, 'worlds', 'default', 'bridge.json')
    : isAbsolute(cfg.bridgeFile)
      ? cfg.bridgeFile
      : cfg.bridgeFile.endsWith('.json')
        ? join(dshHome, 'worlds', cfg.bridgeFile)
        : join(dshHome, 'worlds', cfg.bridgeFile, 'bridge.json')
  return {
    ...cfg,
    bridgeFile: bridge,
    pythonPath: cfg.pythonPath || join(__dirname_pkg, '..', '.venv', 'Scripts', 'pythonw.exe'),
    language: cfg.language || 'zh',
    personaFile: resolveUnderPkg(cfg.personaFile),
    filterPromptFile: resolveUnderPkg(cfg.filterPromptFile),
    voicePromptFile: resolveUnderPkg(cfg.voicePromptFile),
  }
}

// 读 JSON 文件，失败返回 null（不抛）
const safeJson = (s) => { try { return JSON.parse(s) } catch { return null } }

// 读请求体 → 解析 JSON；失败返回 { ok: false }
const parseJsonBody = async (req) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const parsed = safeJson(Buffer.concat(chunks).toString('utf8'))
  return parsed === null ? { ok: false } : { ok: true, value: parsed }
}

// JSON 响应快捷
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

// 流式收集：text-delta 拼接 + finish 原因
const collectStream = async (stream) => {
  const events = []
  for await (const chunk of stream) events.push(chunk)
  return {
    text: events.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''),
    finishReason: events.findLast((c) => c.type === 'finish')?.reason ?? null,
  }
}

// OpenAI tools → DSH ToolSchema
const toDshTools = (tools) =>
  (Array.isArray(tools) ? tools : []).map((t) => {
    const fn = t.function ?? t
    return {
      name: fn.name,
      description: fn.description ?? '',
      parameters: fn.parameters ?? { type: 'object', properties: {} },
    }
  })

// OpenAI tool_call → DSH ContentBlock
const toolCallToBlock = (tc) => ({
  type: 'tool-call',
  id: tc.id,
  name: (tc.function ?? {}).name,
  arguments: (tc.function ?? {}).arguments ?? '{}',
})

// OpenAI message → DSH ModelMessage
const toDshMessage = (m, source) => {
  const content = typeof m.content === 'string' ? m.content : ''
  if (m.role === 'assistant') {
    const blocks = [
      ...(content ? [{ type: 'text', text: content }] : []),
      ...(Array.isArray(m.tool_calls) ? m.tool_calls.map(toolCallToBlock) : []),
    ]
    return { role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: '' }], source }
  }
  if (m.role === 'tool') {
    return {
      role: 'user',
      content: [{ type: 'text', text: `（工具 ${m.tool_call_id ?? ''} 返回）${content || JSON.stringify(m.content ?? '')}` }],
    }
  }
  return { role: m.role, content: [{ type: 'text', text: content }] }
}

// 拆 system 消息出来
const splitSystem = (messages) => ({
  system: (messages ?? [])
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n'),
  rest: (messages ?? []).filter((m) => m.role !== 'system'),
})

// 剥 ``` 围栏 + 提取 JSON 对象
const parseFilterJson = (out) => {
  const cleaned = out.replace(/```json/gi, '').replace(/```/g, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  return safeJson(cleaned.slice(start, end + 1))
}

// 流异常结束的原因字符串
const streamFailureDetail = (finishReason) =>
  finishReason && (finishReason.kind === 'error' || finishReason.kind === 'aborted')
    ? (finishReason.failure ? `${finishReason.failure.code}: ${finishReason.failure.message}` : finishReason.kind)
    : null

// 读 prompt 文件，读不到落回 fallback
const readPromptFile = (path, fallback) => {
  if (!path || !existsSync(path)) return fallback
  try { return readFileSync(path, 'utf8').trim() || fallback } catch { return fallback }
}

// 情绪 → rate/pitch 映射
const EMOTION_MAP = {
  neutral: { rate: '+0%', pitch: '+10Hz' },
  happy: { rate: '+5%', pitch: '+15Hz' },
  excited: { rate: '+10%', pitch: '+20Hz' },
  sad: { rate: '-30%', pitch: '+0Hz' },
}

// PowerShell 播放脚本
const PLAY_PS1 = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
$b64 = [Console]::In.ReadToEnd().Trim()
if (-not $b64) { exit 1 }
$bytes = [Convert]::FromBase64String($b64)
$mp3 = Join-Path $env:TEMP ("llm_talk_speak_" + [guid]::NewGuid().ToString('N') + ".mp3")
[IO.File]::WriteAllBytes($mp3, $bytes)
$p = New-Object System.Windows.Media.MediaPlayer
$p.Open([uri]$mp3)
$deadline = (Get-Date).AddSeconds(20)
while (-not $p.NaturalDuration.HasTimeSpan -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
$p.Play()
[Console]::Out.WriteLine("PLAYING")
[Console]::Out.Flush()
if ($p.NaturalDuration.HasTimeSpan) {
    Start-Sleep -Milliseconds ([int]$p.NaturalDuration.TimeSpan.TotalMilliseconds + 800)
} else {
    Start-Sleep -Seconds 5
}
$p.Close()
Remove-Item $mp3 -Force
`

// base64 编码 PS 脚本
const psEncoded = (script) => Buffer.from(script, 'utf16le').toString('base64')

// deferred Promise 快捷（一个变量持有 promise+resolve+reject）
const deferred = () => {
  const d = {}
  d.promise = new Promise((res, rej) => { d.resolve = res; d.reject = rej })
  return d
}

// 播放 base64 音频：返回 started/done 两个信号
const playBase64 = (b64) => {
  const started = deferred()
  const done = deferred()
  started.promise.catch(() => {})
  const child = spawn(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', psEncoded(PLAY_PS1)],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )
  const sig = { err: '', startedSettled: false, doneSettled: false }
  child.stderr.on('data', (d) => { sig.err += d.toString() })
  child.stdout.on('data', (d) => {
    if (!sig.startedSettled && d.toString().includes('PLAYING')) {
      sig.startedSettled = true
      started.resolve()
    }
  })
  child.on('error', (e) => {
    if (!sig.doneSettled) {
      sig.doneSettled = true
      if (!sig.startedSettled) { sig.startedSettled = true; started.reject(e) }
      done.reject(e)
    }
  })
  child.on('close', (code) => {
    if (!sig.doneSettled) {
      sig.doneSettled = true
      code === 0 ? done.resolve() : done.reject(new Error(sig.err.trim() || 'powershell exit ' + code))
    }
  })
  child.stdin.write(b64)
  child.stdin.end()
  return { started: started.promise, done: done.promise }
}

// 桌宠日志文件路径
const PET_LOG_FILES = [
  join(process.env.USERPROFILE || '', '.dsh', 'dsh-pet', 'logs.txt'),
  join(process.env.USERPROFILE || '', '.dsh', 'dsh-pet-dshwe', 'logs.txt'),
]

// 从桌宠日志探端口
const candidatePorts = () =>
  [...new Set(
    PET_LOG_FILES.flatMap((file) => {
      try {
        const hits = [...readFileSync(file, 'utf8').matchAll(/desktop helper started \(config: http:\/\/127\.0\.0\.1:(\d+)\//g)]
        return hits.length ? [Number(hits.at(-1)[1])] : []
      } catch { return [] }
    }),
  )].filter(Boolean)

// 桌宠气泡
const bubblePet = async (text, rate) => {
  const duration = Math.min(30000, Math.round((2000 + text.length * 200) / (1 + parseFloat(rate) / 100 || 0)))
  await Promise.allSettled(
    candidatePorts().map((port) =>
      fetch(`http://127.0.0.1:${port}/dsh-pet-7340/broadcast?pet=main&surface=desktop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, duration }),
        signal: AbortSignal.timeout(3000),
      }).then((res) => res.json().catch(() => null)),
    ),
  )
}

// edge-tts 合成
const synth = async (text, rate, pitch) => {
  const { synthesizeSpeech } = await import('./edge-tts.js')
  const buf = await synthesizeSpeech({
    text: '[pause:300ms]' + text,
    voice: 'zh-CN-XiaoyiNeural',
    rate,
    pitch,
  })
  if (!buf?.length) throw new Error('edge-tts 合成结果为空')
  return buf
}

// 本地 Matcha-TTS 合成（调 Python 脚本 matcha_tts.py，sherpa-onnx + matcha-icefall-zh-baker）
// 返回 MP3 字节（脚本内部合成 WAV 再转 MP3，与 edge-tts 输出格式对齐，播放链路不用改）
const synthMatcha = async (text) => {
  const scriptPath = join(__dirname_pkg, 'matcha_tts.py')
  const pythonPath = join(__dirname_pkg, '..', '.venv', 'Scripts', 'python.exe')
  const result = spawnSync(pythonPath, [scriptPath, text], {
    encoding: 'buffer',
    timeout: 60000,
    windowsHide: true,
    maxBuffer: 50 * 1024 * 1024,
  })
  if (result.error) throw new Error('Matcha-TTS 调用失败: ' + result.error.message)
  if (result.status !== 0) {
    const err = result.stderr?.toString('utf8').trim() || 'exit ' + result.status
    throw new Error('Matcha-TTS 合成失败: ' + err)
  }
  if (!result.stdout?.length) throw new Error('Matcha-TTS 合成结果为空')
  return result.stdout
}

// TTS 引擎选择：'edge' | 'matcha'，默认 edge；语音环启动时按测速结果定
let currentTtsEngine = 'edge'

// 按当前引擎合成（统一入口，test-tts 路由和 speak 队列都走这里）
const synthByEngine = async (engine, text, rate, pitch) => {
  if (engine === 'matcha') return synthMatcha(text)
  return synth(text, rate, pitch)
}

// 环境检查项（声明式）
const envCheckItems = (cfg) => [
  { label: 'Python 虚拟环境（.venv）', path: join(__dirname_pkg, '..', '.venv', 'Scripts', 'pythonw.exe') },
  { label: 'speech.cpp ASR 服务', path: cfg.speechExe || join(process.env.LOCALAPPDATA || '', 'Programs', 'speech.cpp', 'current', 'speech.exe') },
  { label: 'dsh-world 桥文件（bridge.json）', path: cfg.bridgeFile },
  { label: 'pip（Python 包管理器）', path: join(__dirname_pkg, '..', '.venv', 'Scripts', 'pip.exe') },
  { label: 'Node.js 依赖（ws）', path: join(__dirname_pkg, '..', 'node_modules', 'ws', 'package.json') },
]

// 环境检查：已装列 installed，缺的列 missing
const envCheck = (cfg) => {
  const items = envCheckItems(cfg)
  return {
    installed: items.filter((it) => existsSync(it.path)).map((it) => it.label),
    missing: items.filter((it) => !existsSync(it.path)).map((it) => it.label),
  }
}

// 真跑安装脚本 setup.ps1，收集输出与退出码
const runSetupScript = () =>
  new Promise((resolve) => {
    const scriptPath = join(__dirname_pkg, '..', 'scripts', 'setup.ps1')
    const logPath = join(__dirname_pkg, '..', 'scripts', 'setup-last.log')
    const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], { stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    const log = (tag) => { try { writeFileSync(logPath, `[${tag}]\n${out.join('')}\n`, 'utf8') } catch {} }
    child.stdout.on('data', (d) => out.push(d.toString()))
    child.stderr.on('data', (d) => out.push(d.toString()))
    child.on('error', (e) => { log('spawn-error'); resolve({ code: -1, out: String(e?.message ?? e) }) })
    child.on('close', (code) => { const c = code ?? -1; log(`exit-${c}`); resolve({ code: c, out: out.join('') }) })
  })

// TTS 队列工厂：串行播放 + 同句去重，可变状态收进闭包
const createSpeakQueue = () => {
  const queue = []
  let current = null
  let pumping = false
  const enqueue = ({ norm, text, rate, pitch }) => {
    queue.push({ norm, text, rate, pitch })
    if (pumping) return
    pumping = true
    void (async () => {
      while (queue.length) {
        const item = queue.shift()
        current = item.norm
        try {
          const buf = await synthByEngine(currentTtsEngine, item.text, item.rate, item.pitch)
          const { started, done } = playBase64(buf.toString('base64'))
          started.then(() => bubblePet(item.text, item.rate)).catch(() => {})
          await done
        } catch (e) {
          console.error('[llm-talk speak] 合成/播放失败:', e)
        }
      }
      current = null
      pumping = false
    })()
  }
  const isPending = (norm) => norm === current || queue.some((it) => it.norm === norm)
  return { enqueue, isPending }
}

// ════════════════════════════════════════════════════════════
// 配置加载
// ════════════════════════════════════════════════════════════

const loadConfig = async () => {
  const configPath = join(__dirname_pkg, '..', 'config.json')
  const fromFile = existsSync(configPath)
    ? await readFile(configPath, 'utf8').then(JSON.parse).catch(() => null)
    : null
  if (fromFile) return fromFile
  await writeFile(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8').catch(() => {})
  return DEFAULT_CONFIG
}

// ════════════════════════════════════════════════════════════
// 会话标记（模块级，跨 apply 调用共享）
// ════════════════════════════════════════════════════════════

const activeSessions = new Map()

// ════════════════════════════════════════════════════════════
// 路由表
// ════════════════════════════════════════════════════════════

const proxyRoutes = {
  'GET /debug/providers': async (ctx, _req, res) => {
    const providers = ctx.llm.listProviders().map((p) => p.id)
    const models = Object.fromEntries(
      await Promise.all(
        providers.map(async (pid) => {
          try { return [pid, (await ctx.llm.listModels(pid)).map((m) => m.id)] }
          catch (e) { return [pid, `listModels 失败: ${e.message}`] }
        }),
      ),
    )
    json(res, 200, { providers, models })
  },

  'GET /debug/tools': async (ctx, _req, res) => {
    json(res, 200, { tools: ctx.tools.getAll().map((t) => t.name) })
  },

  'POST /invoke-tool': async (ctx, req, res) => {
    const { ok, value } = await parseJsonBody(req)
    if (!ok) return json(res, 400, { error: 'bad json' })
    const result = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'voice-' + Date.now(),
        name: value.name,
        arguments: JSON.stringify(value.arguments ?? {}),
      }],
      signal: new AbortController().signal,
    })
    const r = result.results?.[0]
    json(res, 200, { ok: true, content: r?.content ?? [], value: r?.value })
  },

  'POST /describe-image': async (ctx, req, res, cfg) => {
    const { ok, value } = await parseJsonBody(req)
    if (!ok) return json(res, 400, { error: 'bad json' })
    const { text } = await collectStream(ctx.llm.stream({
      provider: undefined,
      model: undefined,
      system: '用中文详细描述画面内容，简洁但别漏关键信息（人物/动作/场景/文字）。',
      messages: [{ role: 'user', content: value.content ?? [] }],
    }))
    json(res, 200, { ok: true, description: text })
  },

  'POST /voice/filter': async (ctx, req, res, cfg) => {
    const { ok, value } = await parseJsonBody(req)
    if (!ok) return json(res, 400, { error: 'bad json' })
    const text = value.text ?? ''
    const system = readPromptFile(cfg.filterPromptFile, '你是语音转写的过滤器。判断转写有无有效信息，有则压缩成干净摘要。只输出 JSON：{"useful": bool, "summary": str, "reason": str}')
    const { text: out, finishReason } = await collectStream(ctx.llm.stream({
      provider: cfg.filterProvider || 'basalt',
      model: cfg.filterModel || 'Qwen4-35B-A3B',
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      maxTokens: cfg.filterMaxTokens || 300,
    }))
    const failure = streamFailureDetail(finishReason)
    if (failure) throw new Error(`LLM 流异常结束: ${failure}`)
    const parsed = parseFilterJson(out)
    return parsed && typeof parsed.useful === 'boolean'
      ? json(res, 200, { ok: true, useful: parsed.useful, summary: typeof parsed.summary === 'string' ? parsed.summary : '', reason: typeof parsed.reason === 'string' ? parsed.reason : '' })
      : json(res, 200, { ok: true, useful: true, summary: text, reason: 'filter 输出不可解析，落回原文' })
  },

  'POST /v1/chat/completions': async (ctx, req, res, cfg) => {
    const { ok, value: parsed } = await parseJsonBody(req)
    if (!ok) return json(res, 400, { error: 'bad json' })

    const { system, rest } = splitSystem(parsed.messages)
    const source = { kind: 'model', provider: parsed.provider || cfg.llmProvider, model: parsed.model || cfg.llmModel }
    const messages = rest.map((m) => toDshMessage(m, source))
    const tools = toDshTools(parsed.tools)

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    })
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)

    // 累加器：代替散落的 gotText/gotToolCall/finishReason/toolCallsAcc
    const acc = { text: false, toolCall: false, finishReason: null }
    const streamOnce = (provider, model) =>
      ctx.llm.stream({
        provider,
        model,
        system: system || undefined,
        messages,
        ...(tools.length ? { tools } : {}),
      })

    const consumeStream = async (provider, model) => {
      for await (const chunk of streamOnce(provider, model)) {
        if (chunk.type === 'text-delta') {
          acc.text = true
          send({ choices: [{ delta: { content: chunk.text } }] })
        } else if (chunk.type === 'tool-call-delta') {
          acc.toolCall = true
        } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
          acc.toolCall = true
          send({
            choices: [{
              delta: {
                tool_calls: [{
                  index: chunk.index ?? 0,
                  id: chunk.block.id,
                  type: 'function',
                  function: { name: chunk.block.name, arguments: chunk.block.arguments },
                }],
              },
            }],
          })
        } else if (chunk.type === 'finish') {
          acc.finishReason = chunk.reason
        }
      }
    }

    try {
      // 主模型失败 → 自动切备用（留空 = 借 DSH 内置通道）
      try {
        await consumeStream(parsed.provider || undefined, parsed.model || undefined)
      } catch (err) {
        send({ choices: [{ delta: { content: `（主模型失败：${err.message}；已自动切备用）\n` } }] })
        await consumeStream(undefined, undefined)
      }
      if (!acc.text && !acc.toolCall) {
        const detail = streamFailureDetail(acc.finishReason) ?? '流里没有任何 text-delta'
        send({ choices: [{ delta: { content: `（LLM 没返回内容：${detail}）` } }] })
      }
      send({ choices: [{ delta: {}, finish_reason: acc.toolCall ? 'tool_calls' : 'stop' }] })
    } catch (err) {
      send({ choices: [{ delta: { content: `\n（LLM 调用失败：${err.message}）` } }] })
    }
    res.write('data: [DONE]\n\n')
    res.end()
  },
}

// ════════════════════════════════════════════════════════════
// 设置页路由表
// ════════════════════════════════════════════════════════════

// 找监听某端口的进程 pid（netstat -ano 解析）；找不到返回 null
const findPidByPort = (port) => {
  try {
    const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    if (out.status !== 0 || !out.stdout) return null
    for (const line of out.stdout.split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (parts.length >= 5 && /LISTENING/i.test(line) && parts[1].endsWith(`:${port}`)) {
        const pid = Number(parts[parts.length - 1])
        return Number.isInteger(pid) && pid > 0 ? pid : null
      }
    }
  } catch { /* netstat 失败不拦 */ }
  return null
}

// speech.cpp 可执行路径（与 envCheckItems 同口径）
const speechExePath = (cfg) => cfg.speechExe || join(process.env.LOCALAPPDATA || '', 'Programs', 'speech.cpp', 'current', 'speech.exe')

const settingsRoutes = {
  '/llm-talk-api/check-env': async (_req, res, cfg) => {
    const { installed, missing } = envCheck(cfg)
    json(res, 200, {
      ok: true,
      installed,
      missing,
      message: missing.length === 0 ? '五个环境已齐' : `环境缺少 ${missing.length} 项`,
    })
  },

  '/llm-talk-api/setup': async (_req, res, cfg) => {
    const { code, out } = await runSetupScript()
    const { installed, missing } = envCheck(cfg)
    const ok = code === 0
    json(res, 200, {
      ok,
      installed,
      missing,
      output: out.trim(),
      message: ok
        ? (missing.length === 0 ? '环境安装完成，五个环境已齐' : `安装完成，仍缺 ${missing.length} 项`)
        : `安装脚本退出码 ${code}：${out.trim().split('\n').filter(Boolean).slice(0, 3).join(' ') || '无输出'}`,
    })
  },

  '/llm-talk-api/set-language': async (req, res, cfg) => {
    const { ok, value } = await parseJsonBody(req)
    if (!ok) return json(res, 400, { ok: false, message: 'bad json' })
    const lang = value.language === 'en' ? 'en' : 'zh'
    cfg.language = lang
    const configPath = join(__dirname_pkg, '..', 'config.json')
    try {
      const fileConfig = JSON.parse(await readFile(configPath, 'utf8'))
      fileConfig.language = lang
      await writeFile(configPath, JSON.stringify(fileConfig, null, 2), 'utf8')
    } catch { /* 写不进去也不拦，内存里已经改了 */ }
    json(res, 200, { ok: true, language: lang })
  },

  '/llm-talk-api/get-language': async (_req, res, cfg) => {
    json(res, 200, { ok: true, language: cfg.language || 'zh' })
  },

  // ASR 状态检测：探 52000 的 /v1/models，200 算跑着（设置页开关显示用）
  '/llm-talk-api/asr-state': async (_req, res, cfg) => {
    const port = cfg.asrPort || 52000
    let running = false
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(2000) })
      running = r.status === 200
    } catch { /* 没跑 */ }
    json(res, 200, { ok: true, running, enabled: cfg.asrEnabled !== false, port })
  },

  // 手动开/关 ASR：关=杀掉在跑的 ASR 进程；开=拉起 speech serve（speech.cpp 可用时）
  '/llm-talk-api/set-asr-enabled': async (req, res, cfg) => {
    const { ok, value } = await parseJsonBody(req)
    if (!ok) return json(res, 400, { ok: false, message: 'bad json' })
    const enabled = value.asrEnabled !== false
    cfg.asrEnabled = enabled
    const configPath = join(__dirname_pkg, '..', 'config.json')
    try {
      const fileConfig = JSON.parse(await readFile(configPath, 'utf8'))
      fileConfig.asrEnabled = enabled
      await writeFile(configPath, JSON.stringify(fileConfig, null, 2), 'utf8')
    } catch { /* 写不进去也不拦，内存里已经改了 */ }
    const port = cfg.asrPort || 52000
    let action = 'none'
    if (!enabled) {
      const pid = findPidByPort(port)
      if (pid) {
        try {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 10000, windowsHide: true })
          action = `killed pid ${pid}`
        } catch { action = 'kill failed' }
      } else {
        action = 'no asr running'
      }
    } else {
      const exe = speechExePath(cfg)
      if (exe && existsSync(exe)) {
        const child = spawn(exe, ['serve', 'qwen3-asr-0.6b', '--port', String(port)], { detached: true, stdio: 'ignore', windowsHide: true })
        child.unref()
        action = `launched pid ${child.pid}`
      } else {
        action = 'speech.cpp not found; will auto-launch on next voice start'
      }
    }
    json(res, 200, { ok: true, asrEnabled: enabled, action })
  },

  '/llm-talk-api/get-asr-enabled': async (_req, res, cfg) => {
    json(res, 200, { ok: true, asrEnabled: cfg.asrEnabled !== false })
  },

  // TTS 测试：用指定引擎合成并播放一句样例
  '/llm-talk-api/test-tts': async (req, res, cfg) => {
    const { ok, value } = await parseJsonBody(req)
    if (!ok) return json(res, 400, { ok: false, message: 'bad json' })
    const engine = value.engine === 'matcha' ? 'matcha' : 'edge'
    const sampleText = '你好，这是语音测试。'
    try {
      const buf = await synthByEngine(engine, sampleText, '+0%', '+10Hz')
      const { done } = playBase64(buf.toString('base64'))
      await done
      json(res, 200, { ok: true, engine })
    } catch (e) {
      json(res, 500, { ok: false, message: e.message })
    }
  },

  '/llm-talk-api/state': async (_req, res, _cfg, voice) => {
    const running = !!(voice.child && !voice.child.killed)
    json(res, 200, { ok: true, running, sessionId: running ? voice.sessionId : null })
  },

  '/llm-talk-api/toggle-voice': async (req, res, cfg, voice, notifyHome, serverPort) => {
    const { ok, value } = await parseJsonBody(req)
    if (!ok) return json(res, 400, { ok: false, message: 'bad json' })

    const running = !!(voice.child && !voice.child.killed)
    if (value.active) {
      const sessionId = value.sessionId
      if (!sessionId) return json(res, 400, { ok: false, message: '激活语音模式需要 sessionId' })
      if (running && voice.sessionId && voice.sessionId !== sessionId) {
        return json(res, 409, { ok: false, message: `语音模式已在会话 ${voice.sessionId} 运行`, sessionId: voice.sessionId })
      }
      activeSessions.set(sessionId, true)
      if (!running) startVoiceChild(voice, sessionId, cfg, serverPort)
      json(res, 200, { ok: true, active: true, reused: running, sessionId })
    } else {
      if (running) {
        const { child, sessionId } = voice
        voice.child = null
        voice.sessionId = null
        if (sessionId) activeSessions.delete(sessionId)
        try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) }
        catch { child.kill() }
        notifyHome('[llm-talk] 语音模式结束了。', sessionId, 'say')
      }
      json(res, 200, { ok: true, active: false })
    }
  },
}

// ════════════════════════════════════════════════════════════
// 桥投递（模块级，cfg 作参数传入）
// ════════════════════════════════════════════════════════════

const notifyHome = async (cfg, text, sessionId, action = 'say') => {
  try {
    const info = JSON.parse(await readFile(cfg.bridgeFile, 'utf8'))
    const body = { action, ...(text != null && { text }), ...(sessionId && { sessionId }) }
    const res = await fetch(info.origin + info.sayPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-dsh-world-token': info.token },
      body: JSON.stringify(body),
    })
    const respBody = await res.json().catch(() => ({}))
    console.log(`[llm-talk] 会话唤醒投递(${sessionId || 'home'}): ${res.status} action=${action} ${JSON.stringify(respBody)}`)
  } catch (e) {
    console.error(`[llm-talk] 唤醒会话失败: ${e.message}`)
  }
}

// ════════════════════════════════════════════════════════════
// 语音子进程启动
// ════════════════════════════════════════════════════════════

// 测 edge-tts 合成速度：返回毫秒，用来定 TTS 引擎
const testEdgeTtsSpeed = async () => {
  const start = Date.now()
  await synth('测试', '+0%', '+10Hz')
  return Date.now() - start
}

const startVoiceChild = (voice, sessionId, cfg, serverPort) => {
  voice.sessionId = sessionId
  // 语音环启动后测 edge-tts 速度定 TTS 引擎（≤4s edge-tts，>4s matcha，下次启动重测）
  void (async () => {
    try {
      const ms = await testEdgeTtsSpeed()
      currentTtsEngine = ms <= 4000 ? 'edge' : 'matcha'
      console.log(`[llm-talk] edge-tts 合成耗时 ${ms}ms，TTS 引擎选定: ${currentTtsEngine}`)
    } catch (e) {
      console.error('[llm-talk] edge-tts 测速失败，默认 edge:', e.message)
      currentTtsEngine = 'edge'
    }
  })()
  const child = spawn(cfg.pythonPath, [join(__dirname_pkg, 'voice_loop.py')], {
    env: {
      ...process.env,
      LT_BRIDGE_FILE: cfg.bridgeFile,
      LT_EXIT_COMMAND: cfg.exitCommand,
      LT_LANGUAGE: cfg.language,
      LT_SESSION_ID: sessionId,
      LT_PARENT_PID: String(process.pid),
      LT_ASR_ENABLED: cfg.asrEnabled === false ? '0' : '1',
      LT_FILTER_URL: `http://127.0.0.1:${serverPort}/voice/filter`,
      HF_HOME: join(__dirname_pkg, '..', '.cache'),
    },
    stdio: 'inherit',
  })
  voice.child = child
  child.on('error', (err) => {
    if (voice.child !== child) return
    console.error(`[llm-talk] 启动 voice_loop.py 失败: ${err.message}`)
    if (voice.sessionId) activeSessions.delete(voice.sessionId)
    voice.child = null
    voice.sessionId = null
  })
  child.on('exit', (code) => {
    if (voice.child !== child) return
    const boundSession = voice.sessionId
    console.log(`[llm-talk] voice_loop.py 退出，code=${code}`)
    if (boundSession) activeSessions.delete(boundSession)
    voice.child = null
    voice.sessionId = null
    notifyHome(cfg, '[llm-talk] 语音模式结束了。', boundSession, 'say')
  })
}

// ════════════════════════════════════════════════════════════
// 主入口
// ════════════════════════════════════════════════════════════

export async function apply(ctx, config) {
  const cfg = normalizeConfig({ ...await loadConfig(), ...config })
  const voice = { child: null, sessionId: null }
  const speakQueue = createSpeakQueue()

  // 代理服务器
  const server = createServer(async (req, res) => {
    const key = `${req.method} ${req.url}`
    const handler = proxyRoutes[key]
    if (!handler) return json(res, 404, { error: 'not found' })
    try {
      await handler(ctx, req, res, cfg)
    } catch (e) {
      json(res, 500, { ok: false, error: e.message })
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

  // 注册工具 llm_talk
  ctx.tools.register({
    name: 'llm_talk',
    description: '启动连续语音模式：收音→VAD→STT→发桥去家会话（家会话用 llm_talk_speak 回复用户）。一 call 就进语音模式，直到说"停"才退。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'string' }, message: { type: 'string' } },
      },
      render: (_args, value) => [
        { type: 'text', text: value.ok === 'true' ? value.message : '启动失败：' + (value.message || '') },
      ],
    },
    async execute(params, context) {
      const sessionId = context?.session?.id
      if (!sessionId) return { ok: 'false', message: '无法启动语音模式：拿不到当前会话 id' }
      const running = voice.child && !voice.child.killed
      if (running && voice.sessionId && voice.sessionId !== sessionId) {
        return { ok: 'false', message: `语音模式已在会话 ${voice.sessionId} 运行，请先停掉再在当前会话启动` }
      }
      activeSessions.set(sessionId, true)
      if (!running) startVoiceChild(voice, sessionId, cfg, server.address().port)
      return {
        ok: 'true',
        message: running
          ? '语音模式已在运行，复用当前语音环（收音→VAD→STT→过滤总结→发桥去当前会话）。'
          : '已连续语音模式，收音→VAD→STT→过滤总结→发桥去当前会话（当前会话用 llm_talk_speak 回）。说"停"退出。',
      }
    },
  })

  // 注册工具 llm_talk_speak
  ctx.tools.register({
    name: 'llm_talk_speak',
    description: '把文本合成语音并播放（edge-tts 晓伊音色，零外部服务依赖）。支持 emotion 情绪参数影响语速音高。当需要让助手说话、念一段话、或给语音提醒时用。文本要短而自然；长内容拆成多次调用。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要说话的文字' },
        emotion: {
          type: 'string',
          description: '情绪/语气：neutral（默认）/ happy / excited / sad',
          enum: ['neutral', 'happy', 'excited', 'sad'],
        },
      },
      required: ['text'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean' }, message: { type: 'string' } },
        required: ['ok'],
      },
      render: (_args, value) => [
        { type: 'text', text: value.ok ? '合成成功' : '合成失败：' + (value.message || '') },
      ],
    },
    async execute({ text, emotion }) {
      const norm = String(text ?? '').trim()
      if (!norm) return { ok: false, message: '文本为空' }
      if (speakQueue.isPending(norm)) return { ok: true, message: '同一句话已在队列中，跳过' }
      const em = EMOTION_MAP[emotion] ?? EMOTION_MAP.neutral
      speakQueue.enqueue({ norm, text: norm, rate: em.rate, pitch: em.pitch })
      return { ok: true, message: '已排队播放' }
    },
  })

  // 设置页路由
  ctx.effect(() => ctx.webServer.register({
    auth: 'anonymous',
    kind: 'prefix',
    path: '/llm-talk-api',
    handler: async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      const handler = settingsRoutes[pathname]
      if (!handler) return json(res, 404, { ok: false, message: 'not found' })
      await handler(req, res, cfg, voice, (text, sessionId, action) => notifyHome(cfg, text, sessionId, action), server.address().port)
    },
  }), 'llm-talk: settings api route')

  // 系统提示词条件注入
  const sectionDisposer = ctx.systemPrompt.section({
    name: 'voice-mode:instructions',
    order: 150,
    text: (context) => {
      const sessionId = context.session?.id
      if (!sessionId || !activeSessions.get(sessionId)) return ''
      const persona = readPromptFile(cfg.personaFile, '')
      const base = readPromptFile(cfg.voicePromptFile, '你现在在语音对话模式（回复会被朗读，不是显示为文字）。简短口语化回答，不要 markdown 列表/标题/表格/代码块。回复控制在 1-2 短句（约 40-60 中文字或 15-20 英文词）。用用户刚才说话的语言回复。')
      return persona ? `${persona}\n\n---\n\n${base}` : base
    },
  })
  ctx.effect(() => sectionDisposer, 'llm-talk: system-prompt section')

  // cleanup 函数：杀语音进程树 + 关服务器
  const cleanup = () => {
    if (voice.child && !voice.child.killed) {
      try { voice.child.kill('SIGKILL') } catch { /* 已死 */ }
      try { spawn('taskkill', ['/PID', String(voice.child.pid), '/T', '/F'], { stdio: 'ignore' }) }
      catch { /* 子进程树兜底 */ }
      voice.child = null
      voice.sessionId = null
    }
    server.close()
  }

  // 进程退出钩子：确保 DSH 关闭时语音进程一起杀掉
  process.on('exit', cleanup)
  process.on('SIGINT', cleanup)
  process.on('SIGTERM', cleanup)
  process.on('SIGHUP', cleanup)

  return cleanup
}
