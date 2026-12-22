/**
 * llm-talk 桥插件
 * 工具 llm_talk：一 call 进连续语音模式（收音→VAD→STT→发桥去家会话）
 * 12-21 新架构：脚本只管 收音+STT，转写经桥发去家会话，
 * 家会话收话用 speak_generation 回复用户。脚本不调 LLM、不做 TTS。
 */
import { spawn } from 'child_process'
import { createServer } from 'http'
import { readFile, writeFile } from 'fs/promises'
import { existsSync, readFileSync } from 'fs'
import { join, dirname, isAbsolute } from 'path'
import { fileURLToPath } from 'url'

const __dirname_pkg = dirname(fileURLToPath(import.meta.url))

export const name = 'llm-talk'
export const inject = ['tools', 'llm', 'webServer', 'systemPrompt']

// 当前会话限定：记录哪些会话开了语音模式（抄 ZG2017/dsh-plugin-voice-loop 设计）
const activeSessions = new Map()  // sessionId -> true

// 工具定义：llm_talk
const TOOL_NAME = 'llm_talk'
const TOOL_DESCRIPTION = '启动连续语音模式：收音→VAD→STT→发桥去家会话（家会话用 speak_generation 回复用户）。一 call 就进语音模式，直到说"停"才退。'

// 配置外置：从 config.json 读默认值，cordis.patch.yml 的 config 覆盖（12-22 方案 A：配置外置）
async function loadConfig() {
  const configPath = join(__dirname_pkg, '..', 'config.json')
  if (existsSync(configPath)) {
    try {
      return JSON.parse(await readFile(configPath, 'utf8'))
    } catch {
      // 文件坏了：落回默认值并重新生成
    }
  }
  // config.json 不存在（或坏了）：用内置默认，并自动生成文件，用户可直接改
  const defaults = {
    bridgeFile: '',
    exitCommand: '停',
    asrPort: 52000,
    speechExe: '',
    pythonPath: '',
    language: 'zh',
    personaFile: 'prompt.md',
  }
  try {
    await writeFile(configPath, JSON.stringify(defaults, null, 2), 'utf8')
  } catch {
    // 写不进去也不拦，内存里用默认值照样跑
  }
  return defaults
}

export async function apply(ctx, config) {
  const fileConfig = await loadConfig()
  const cfg = { ...fileConfig, ...config }

  // voice_loop.py 子进程状态（toggle-voice 路由用）
  let voiceChild = null

  // ── bridgeFile 解析：世界名（如 myworld）/ 相对路径 / 绝对路径；留空 = 用 DSH_HOME/worlds 下的默认桥 ──
  const dshHome = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME, '.dsh')
  if (!cfg.bridgeFile) {
    cfg.bridgeFile = join(dshHome, 'worlds', 'default', 'bridge.json')
  } else if (!isAbsolute(cfg.bridgeFile)) {
    // 世界名或相对路径：在 DSH_HOME/worlds 下解析；不带 .json 的自动补 bridge.json
    cfg.bridgeFile = cfg.bridgeFile.endsWith('.json')
      ? join(dshHome, 'worlds', cfg.bridgeFile)
      : join(dshHome, 'worlds', cfg.bridgeFile, 'bridge.json')
  }

  // ── pythonPath 自动解析：留空 = 用插件自己的 .venv（scripts/setup.ps1 建的） ──
  // 用 pythonw.exe（无控制台版），只留 tkinter 小窗口，不弹黑框
  if (!cfg.pythonPath) {
    cfg.pythonPath = join(__dirname_pkg, '..', '.venv', 'Scripts', 'pythonw.exe')
  }

  // ── 语言默认值：留空 = 中文 ──
  if (!cfg.language) {
    cfg.language = 'zh'
  }

  // ── personaFile 解析：人设档案文件路径；绝对路径原样用，相对路径在插件目录下解析（默认 prompt.md）；留空 = 不注入人设 ──
  if (cfg.personaFile && !isAbsolute(cfg.personaFile)) {
    cfg.personaFile = join(__dirname_pkg, '..', cfg.personaFile)
  }

  // ── 结束唤醒家会话：借 dsh-world 的桥把话递进去（token 每次重载都变，现读 bridge.json） ──
  async function notifyHome(text) {
    try {
      const info = JSON.parse(await readFile(cfg.bridgeFile, 'utf8'))
      const res = await fetch(info.origin + info.sayPath, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-dsh-world-token': info.token,
        },
        body: JSON.stringify({ text }),
      })
      const body = await res.json().catch(() => ({}))
      console.log(`[llm-talk] 家会话唤醒投递: ${res.status} ${JSON.stringify(body)}`)
    } catch (e) {
      console.error(`[llm-talk] 唤醒家会话失败: ${e.message}`)
    }
  }

  // ── 本地 OpenAI 兼容代理：voice_loop.py → 这里 → ctx.llm（借用 DSH 通道） ──
  const server = createServer(async (req, res) => {
    // 调试口：列出可用的 provider 和 model，方便定位该填哪个
    if (req.method === 'GET' && req.url === '/debug/providers') {
      try {
        const providers = ctx.llm.listProviders().map((p) => p.id)
        const models = {}
        for (const pid of providers) {
          try {
            models[pid] = (await ctx.llm.listModels(pid)).map((m) => m.id)
          } catch (e) {
            models[pid] = `listModels 失败: ${e.message}`
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ providers, models }, null, 2))
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: e.message }))
      }
      return
    }
    // 调试口：列出 DSH 工具名（voice_loop.py 检测 see_now 等工具是否装了）
    if (req.method === 'GET' && req.url === '/debug/tools') {
      try {
        const tools = ctx.tools.getAll().map((t) => t.name)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ tools }, null, 2))
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: e.message }))
      }
      return
    }
    // 调用口：voice_loop.py 的语音环 LLM 调 DSH 工具（如 see_now）走这里转发
    if (req.method === 'POST' && req.url === '/invoke-tool') {
      let body = ''
      for await (const chunk of req) body += chunk
      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'bad json' }))
        return
      }
      try {
        const result = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: 'voice-' + Date.now(),
            name: parsed.name,
            arguments: JSON.stringify(parsed.arguments || {}),
          }],
          signal: new AbortController().signal,
        })
        const r = result.results?.[0]
        // 返回完整 ContentBlock[]（含 image block），voice_loop.py 自己决定要不要走看图模型
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, content: r?.content || [], value: r?.value }))
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: e.message }))
      }
      return
    }
    // 看图口：see_now 的结果（含 image block）丢给看图模型描述成文字，免费对话模型不背图片 token
    if (req.method === 'POST' && req.url === '/describe-image') {
      let body = ''
      for await (const chunk of req) body += chunk
      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'bad json' }))
        return
      }
      try {
        const content = parsed.content || []
        let description = ''
        // 留空 = 借 DSH 内置通道，不用单独填（config.json 里没这些字段，直接用 undefined）
        for await (const chunk of ctx.llm.stream({
          provider: undefined,
          model: undefined,
          system: '用中文详细描述画面内容，简洁但别漏关键信息（人物/动作/场景/文字）。',
          messages: [{ role: 'user', content }],
        })) {
          if (chunk.type === 'text-delta') description += chunk.text
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, description }))
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: e.message }))
      }
      return
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    let parsed
    try {
      parsed = JSON.parse(body)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'bad json' }))
      return
    }

    // 解析 tools（OpenAI 格式 → DSH ToolSchema {name, description, parameters}）
    const tools = (Array.isArray(parsed.tools) ? parsed.tools : []).map((t) => {
      const fn = t.function || t
      return {
        name: fn.name,
        description: fn.description || '',
        parameters: fn.parameters || { type: 'object', properties: {} },
      }
    })

    // 拆 system 出来（DSH GenerateOptions 的 system 是独立字段）
    let system = ''
    const messages = []
    for (const m of parsed.messages || []) {
      const content = typeof m.content === 'string' ? m.content : ''
      if (m.role === 'system') {
        system += (system ? '\n' : '') + content
      } else if (m.role === 'assistant') {
        // DSH llm 服务要求 assistant 消息带 source（ModelMessageSource），
        // replayState 就藏在 source 里；不补的话服务读 source.replayState 会炸
        if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
          // assistant 带 tool_calls：content 用 ContentBlock[]（text + tool-call 块）
          const blocks = []
          if (content) blocks.push({ type: 'text', text: content })
          for (const tc of m.tool_calls) {
            const fn = tc.function || {}
            blocks.push({
              type: 'tool-call',
              id: tc.id,
              name: fn.name,
              arguments: fn.arguments || '{}',
            })
          }
          messages.push({
            role: 'assistant',
            content: blocks,
            source: {
              kind: 'model',
              provider: parsed.provider || cfg.llmProvider,
              model: parsed.model || cfg.llmModel,
            },
          })
        } else {
          messages.push({
            role: 'assistant',
            content: [{ type: 'text', text: content }],
            source: {
              kind: 'model',
              provider: parsed.provider || cfg.llmProvider,
              model: parsed.model || cfg.llmModel,
            },
          })
        }
      } else if (m.role === 'tool') {
        // tool 结果：DSH ContentBlockMap 没有 tool-result 块，转成 user 文本消息
        messages.push({
          role: 'user',
          content: [{ type: 'text', text: `（工具 ${m.tool_call_id || ''} 返回）${content || JSON.stringify(m.content || '')}` }],
        })
      } else {
        messages.push({ role: m.role, content: [{ type: 'text', text: content }] })
      }
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    })
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    try {
      let gotText = false
      let gotToolCall = false
      let finishReason = null
      // 累积 tool call 参数（tool-call-delta 是增量，block-end 给完整块）
      const toolCallsAcc = {}
      const streamOnce = async (provider, model) => {
      for await (const chunk of ctx.llm.stream({
        provider,
        model,
        system: system || undefined,
        messages,
        ...(tools.length ? { tools } : {}),
      })) {
        if (chunk.type === 'text-delta') {
          gotText = true
          send({ choices: [{ delta: { content: chunk.text } }] })
        } else if (chunk.type === 'tool-call-delta') {
          // 增量累积 tool call（id/name/argumentsDelta）
          gotToolCall = true
          const idx = chunk.index || 0
          if (!toolCallsAcc[idx]) {
            toolCallsAcc[idx] = { id: chunk.id, name: chunk.name || '', arguments: '' }
          }
          if (chunk.name) toolCallsAcc[idx].name = chunk.name
          toolCallsAcc[idx].arguments += (chunk.argumentsDelta || '')
        } else if (chunk.type === 'block-end') {
          // block-end 给完整块；tool-call 块转成 OpenAI 格式 tool_calls 吐给 voice_loop.py
          const b = chunk.block
          if (b && b.type === 'tool-call') {
            gotToolCall = true
            send({
              choices: [{
                delta: {
                  tool_calls: [{
                    index: chunk.index || 0,
                    id: b.id,
                    type: 'function',
                    function: { name: b.name, arguments: b.arguments },
                  }],
                },
              }],
            })
          }
        } else if (chunk.type === 'finish') {
          finishReason = chunk.reason
        }
      }
      }
      // 主模型失败（免费额度用完/限流等）→ 自动切备用模型重试一次
      try {
        // 留空 = 借 DSH 内置通道，不用单独填（config.json 里没这些字段，直接用 undefined）
        const provider = parsed.provider || undefined
        const model = parsed.model || undefined
        await streamOnce(provider, model)
      } catch (err) {
        // 备用模型也留空 = 借 DSH 内置通道（config.json 里没这些字段，直接用 undefined）
        send({ choices: [{ delta: { content: `（主模型失败：${err.message}；已自动切备用）\n` } }] })
        await streamOnce(undefined, undefined)
      }
      if (!gotText && !gotToolCall) {
        let detail = '流里没有任何 text-delta'
        if (finishReason && (finishReason.kind === 'error' || finishReason.kind === 'aborted')) {
          detail = finishReason.failure
            ? `${finishReason.failure.code}: ${finishReason.failure.message}`
            : finishReason.kind
        }
        send({ choices: [{ delta: { content: `（LLM 没返回内容：${detail}）` } }] })
      }
      // 有 tool call 就报 tool_calls，否则 stop（OpenAI 语义）
      send({ choices: [{ delta: {}, finish_reason: gotToolCall ? 'tool_calls' : 'stop' }] })
    } catch (err) {
      send({ choices: [{ delta: { content: `\n（LLM 调用失败：${err.message}）` } }] })
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })

  // 随机端口，起来后 execute 里读实际端口
  server.listen(0, '127.0.0.1')

  // 注册工具 llm_talk
  ctx.tools.register({
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: value.ok === 'true' ? value.message : '启动失败：' + (value.message || '') },
      ],
    },
    async execute(params, context) {
      // 当前会话限定：标记这个会话开了语音模式（抄 ZG2017 设计）
      const sessionId = context?.session?.id || 'voice-mode'
      activeSessions.set(sessionId, true)

      // 启动 voice_loop.py（Python 脚本实现语音交互循环）
      const scriptPath = join(__dirname_pkg, 'voice_loop.py')
      const port = server.address().port
      const child = spawn(cfg.pythonPath, [scriptPath], {
        env: {
          ...process.env,
          // 脚本只管 收音+STT，转写经桥发去家会话（家会话用 speak_generation 回复用户）
          LT_BRIDGE_FILE: cfg.bridgeFile,
          LT_EXIT_COMMAND: cfg.exitCommand,
          // 12-22 语言：小窗 GUI 文本按这个切换（zh/en）
          LT_LANGUAGE: cfg.language || 'zh',
          // 12-23 当前会话限定：转写发去这个会话（桥 say 支持 sessionId），不是家会话
          LT_SESSION_ID: sessionId,
          // HF 缓存：用插件自己的 .cache（setup.ps1 会建）
          HF_HOME: existsSync(join(__dirname_pkg, '..', '.cache'))
            ? join(__dirname_pkg, '..', '.cache')
            : join(__dirname_pkg, '..', '.cache'),
        },
        // Python 自己开一个控制台窗口打印日志（监控窗：上下文用量、你说什么、我回什么）
        stdio: 'inherit',
      })

      child.on('error', (err) => {
        console.error(`[llm-talk] 启动 voice_loop.py 失败: ${err.message}`)
        activeSessions.delete(sessionId)  // 启动失败也要清理
      })

      child.on('exit', (code) => {
        console.log(`[llm-talk] voice_loop.py 退出，code=${code}`)
        activeSessions.delete(sessionId)  // 语音模式结束，清理标记
        // 语音结束：递话唤醒家会话，去 voice_logs 取回这次对话的摘要
        notifyHome('[llm-talk] 语音模式结束了。')
      })

      return {
        ok: 'true',
        message: '已连续语音模式，收音→VAD→STT→发桥去家会话（家会话用 speak_generation 回）。说"停"退出。',
      }
    },
  })

  // ── Host HTTP 路由：设置页按钮调（照 dsh-better-sidebar 的 ctx.webServer.register 写法） ──
  // 路由前缀 /llm-talk-api/，Client 用 fetch 调 /llm-talk-api/setup 或 /llm-talk-api/check-env
  ctx.effect(() => ctx.webServer.register({
    auth: 'anonymous',
    kind: 'prefix',
    path: '/llm-talk-api',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://dsh.internal')
      const pathname = url.pathname
      if (pathname === '/llm-talk-api/check-env') {
        // 四个环境逐项检查，已装的列 installed，缺的列 missing
        const installed = []
        const missing = []
        const venvPath = join(__dirname_pkg, '..', '.venv', 'Scripts', 'pythonw.exe')
        if (existsSync(venvPath)) installed.push('Python 虚拟环境（.venv）')
        else missing.push('Python 虚拟环境（.venv）')
        const speechExe = cfg.speechExe || join(process.env.LOCALAPPDATA || '', 'Programs', 'speech.cpp', 'current', 'speech.exe')
        if (existsSync(speechExe)) installed.push('speech.cpp ASR 服务')
        else missing.push('speech.cpp ASR 服务')
        if (existsSync(cfg.bridgeFile)) installed.push('dsh-world 桥文件（bridge.json）')
        else missing.push('dsh-world 桥文件（bridge.json）')
        const pipPath = join(__dirname_pkg, '..', '.venv', 'Scripts', 'pip.exe')
        if (existsSync(pipPath)) installed.push('pip（Python 包管理器）')
        else missing.push('pip（Python 包管理器）')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          installed,
          missing,
          message: missing.length === 0 ? '四个环境已齐' : `环境缺少 ${missing.length} 项`,
        }))
        return
      }
      if (pathname === '/llm-talk-api/setup') {
        const scriptPath = join(__dirname_pkg, '..', 'scripts', 'setup.ps1')
        // 测试期间：只检查环境，不真的跑安装（testMode: true 告诉前端这是测试）
        const missing = []
        const venvPath = join(__dirname_pkg, '..', '.venv', 'Scripts', 'pythonw.exe')
        if (!existsSync(venvPath)) missing.push('Python 虚拟环境（.venv）')
        const speechExe = cfg.speechExe || join(process.env.LOCALAPPDATA || '', 'Programs', 'speech.cpp', 'current', 'speech.exe')
        if (!existsSync(speechExe)) missing.push('speech.cpp ASR 服务')
        if (!existsSync(cfg.bridgeFile)) missing.push('dsh-world 桥文件（bridge.json）')
        const pipPath = join(__dirname_pkg, '..', '.venv', 'Scripts', 'pip.exe')
        if (!existsSync(pipPath)) missing.push('pip（Python 包管理器）')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          missing,
          message: missing.length === 0 ? '环境已就绪，无需安装' : `环境缺少 ${missing.length} 项，点击安装按钮可自动装`,
          testMode: true,
        }))
        return
      }
      if (pathname === '/llm-talk-api/set-language') {
        // 设置语言：写回 config.json，下次起语音环生效
        let body = ''
        for await (const chunk of req) body += chunk
        let parsed
        try {
          parsed = JSON.parse(body)
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, message: 'bad json' }))
          return
        }
        const lang = parsed.language === 'en' ? 'en' : 'zh'
        cfg.language = lang
        const configPath = join(__dirname_pkg, '..', 'config.json')
        try {
          const raw = await readFile(configPath, 'utf8')
          const fileConfig = JSON.parse(raw)
          fileConfig.language = lang
          await writeFile(configPath, JSON.stringify(fileConfig, null, 2), 'utf8')
        } catch {
          // config.json 写不进去也不拦，内存里已经改了
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, language: lang }))
        return
      }
      if (pathname === '/llm-talk-api/get-language') {
        // 读当前语言：设置页加载时调，决定界面文字用中文还是英文
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, language: cfg.language || 'zh' }))
        return
      }
      if (pathname === '/llm-talk-api/toggle-voice') {
        // 切换语音模式：主动按钮激活（抄 ZG2017 设计，不用工具激活）
        let body = ''
        for await (const chunk of req) body += chunk
        let parsed
        try {
          parsed = JSON.parse(body)
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, message: 'bad json' }))
          return
        }
        const sessionId = parsed.sessionId || 'voice-mode'  // 当前会话 id（客户端传或默认）
        if (parsed.active) {
          activeSessions.set(sessionId, true)
          // 启动 voice_loop.py（如果还没启动）
          if (!voiceChild || voiceChild.killed) {
            const scriptPath = join(__dirname_pkg, 'voice_loop.py')
            voiceChild = spawn(cfg.pythonPath, [scriptPath], {
              env: {
                ...process.env,
                LT_BRIDGE_FILE: cfg.bridgeFile,
                LT_EXIT_COMMAND: cfg.exitCommand,
                LT_LANGUAGE: cfg.language || 'zh',
                LT_SESSION_ID: sessionId,  // 当前会话 id：转写发去这个会话，不是家会话
                HF_HOME: existsSync(join(__dirname_pkg, '..', '.cache'))
                  ? join(__dirname_pkg, '..', '.cache')
                  : join(__dirname_pkg, '..', '.cache'),
              },
              stdio: 'inherit',
            })
            voiceChild.on('exit', (code) => {
              console.log(`[llm-talk] voice_loop.py 退出，code=${code}`)
              activeSessions.delete(sessionId)
              voiceChild = null
              notifyHome('[llm-talk] 语音模式结束了。')
            })
          }
        } else {
          activeSessions.delete(sessionId)
          // 停止 voice_loop.py（如果在跑）。12-23 修：kill() 只杀 Python 主进程，
          // 它拉起的 speech.exe ASR 子进程会残留——用 taskkill /T 连子进程树一起杀。
          if (voiceChild && !voiceChild.killed) {
            const pid = voiceChild.pid
            try {
              spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
            } catch {
              voiceChild.kill()  // taskkill 失败就退回普通 kill
            }
            voiceChild = null
          }
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, active: !!parsed.active }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, message: 'not found' }))
    },
  }), 'llm-talk: settings api route')

  // ── 系统提示词条件注入：只给开了语音模式的会话加语音指令（抄 ZG2017 设计） ──
  const sectionDisposer = ctx.systemPrompt.section({
    name: 'voice-mode:instructions',
    order: 150,
    text: (context) => {
      const sessionId = context.agent?.session?.id
      if (!sessionId || !activeSessions.get(sessionId)) return ''  // 非语音会话返回空
      // 人设档案：personaFile 配了路径就读文件内容拼进去（读不到就跳过，不挡语音指令）
      let persona = ''
      if (cfg.personaFile && existsSync(cfg.personaFile)) {
        try {
          persona = readFileSync(cfg.personaFile, 'utf8').trim()
        } catch {
          persona = ''
        }
      }
      const base = '你现在在语音对话模式（回复会被朗读，不是显示为文字）。简短口语化回答，不要 markdown 列表/标题/表格/代码块。回复控制在 1-2 短句（约 40-60 中文字或 15-20 英文词）。用用户刚才说话的语言回复。'
      return persona ? `${persona}\n\n---\n\n${base}` : base
    },
  })
  ctx.effect(() => sectionDisposer, 'llm-talk: system-prompt section')

  // 返回 cleanup
  return () => {
    server.close()
  }
}
