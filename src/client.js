/**
 * llm-talk Client 半边：设置页按钮，一键跑装依赖命令
 */
window.__ModuleLoader__.load({
  id: '@local/llm-talk',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect } = React

    // Composer toggle 按钮（抄 ZG2017 设计：挂在 conversation.input.left，composer 里的圆形按钮）
    // D1：按钮状态完全由宿主决定——轮询 GET /llm-talk-api/state，不把组件本地 state 当真源
    function ComposerVoiceMode(props) {
      const React = require('react')
      const [active, setActive] = React.useState(false)
      const [busy, setBusy] = React.useState(false)

      // 轮询宿主语音状态：只有「语音环在跑 且 绑定会话就是当前会话」才点亮
      const pollState = React.useCallback(async () => {
        try {
          const res = await fetch('/llm-talk-api/state')
          const r = await res.json()
          if (r && r.ok) {
            setActive(!!r.running && r.sessionId === props.sessionId)
          }
        } catch (e) {
          // 轮询失败：保持当前状态，不闪断
        }
      }, [props.sessionId])

      React.useEffect(() => {
        pollState()                       // 首帧立即拉一次（切回会话 A 时按钮即刻亮）
        const t = setInterval(pollState, 1000)  // 每 1s 轮询（≤1.5s 内点亮）
        return () => clearInterval(t)
      }, [pollState])

      // D3：检查返回 ok，失败回滚（乐观更新先行，失败/网络错都弹回并立刻同步宿主真态）
      const toggleVoice = async () => {
        if (busy) return
        const next = !active
        setBusy(true)
        setActive(next)
        try {
          const res = await fetch('/llm-talk-api/toggle-voice', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: props.sessionId, active: next }),
          })
          const r = await res.json().catch(() => ({}))
          if (!res.ok || !r.ok) {
            setActive(!next)  // 失败回滚（如 409 异会话冲突 / 400 缺 sessionId）
          }
        } catch (e) {
          console.error('[llm-talk] toggle voice failed:', e.message)
          setActive(!next)    // 网络错也回滚
        } finally {
          setBusy(false)
          pollState()         // 切换后立刻与宿主真态对齐
        }
      }

      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'llm-talk-voice-toggle',
            'aria-label': active ? '退出语音模式' : '进入语音模式',
            'data-active': active ? 'true' : 'false',
            onClick: toggleVoice,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '28px',
              height: '28px',
              borderRadius: '50%',
              border: 'none',
              background: active ? 'var(--dsw-alias-button-info-fill, #2563eb)' : 'transparent',
              color: active ? 'white' : 'var(--dsw-alias-label-secondary, rgb(97, 102, 107))',
              cursor: 'pointer',
              padding: 0,
              transition: 'background-color .15s, color .15s',
            },
          },
          // 声波条图标：外圈 + 5 根高低不同的圆角竖条，像音频均衡器
          React.createElement(
            'svg',
            { 'aria-hidden': 'true', width: '16', height: '16', viewBox: '0 0 16 16', fill: 'none' },
            // 外圈
            React.createElement('circle', { cx: '8', cy: '8', r: '6.8', stroke: 'currentColor', strokeWidth: '1.6', fill: 'none' }),
            // 5 根声波条（对称高低：短-中-高-中-短）
            React.createElement('rect', { x: '3.9', y: '6.8', width: '1', height: '2.4', rx: '0.5', fill: 'currentColor' }),
            React.createElement('rect', { x: '5.7', y: '5.5', width: '1', height: '5', rx: '0.5', fill: 'currentColor' }),
            React.createElement('rect', { x: '7.5', y: '4', width: '1', height: '8', rx: '0.5', fill: 'currentColor' }),
            React.createElement('rect', { x: '9.3', y: '5.5', width: '1', height: '5', rx: '0.5', fill: 'currentColor' }),
            React.createElement('rect', { x: '11.1', y: '6.8', width: '1', height: '2.4', rx: '0.5', fill: 'currentColor' }),
          ),
        ),
      )
    }

    function SettingsPanel() {
      const [status, setStatus] = useState('未检查')
      const [checking, setChecking] = useState(false)
      const [installing, setInstalling] = useState(false)
      const [installed, setInstalled] = useState([])
      const [missing, setMissing] = useState([])
      const [language, setLanguage] = useState('zh')
      const [saving, setSaving] = useState(false)
      const [saveStatus, setSaveStatus] = useState('')
      // D2：语音状态由宿主决定——轮询 /state，不再另存一份本地 voiceActive
      const [voiceRunning, setVoiceRunning] = useState(false)
      const voiceSessionRef = React.useRef(null)  // 最近一次绑定会话 id（切换时带 sessionId 用）

      // 轮询宿主语音状态：running 决定按钮亮灭；sessionId 记下来供 toggle 携带
      const pollVoiceState = React.useCallback(async () => {
        try {
          const res = await fetch('/llm-talk-api/state')
          const r = await res.json()
          if (r && r.ok) {
            setVoiceRunning(!!r.running)
            if (r.sessionId) voiceSessionRef.current = r.sessionId
          }
        } catch (e) {
          // 轮询失败：保持当前状态，不闪断
        }
      }, [])

      React.useEffect(() => {
        pollVoiceState()                            // 进设置页首帧即拉一次
        const t = setInterval(pollVoiceState, 1500) // 每 1.5s 轮询，与宿主对齐
        return () => clearInterval(t)
      }, [pollVoiceState])

      // 语言切换：只改内存，点保存才写 config.json（永久保存）
      const setLang = (lang) => setLanguage(lang)

      // 设置页文字：按 language 切中文/英文
      const T = language === 'en' ? {
        statusUnchecked: 'Not checked',
        checking: 'Checking environment...',
        installing: 'Installing dependencies...',
        installed: '✓ Dependencies installed',
        installFailed: '✗ Install failed: ',
        checkFailed: 'Check failed: ',
        envIncomplete: 'Environment incomplete',
        envReady: 'All 4 environments ready',
        save: 'Save',
        saving: 'Saving...',
        saved: 'Saved',
        saveFailed: 'Save failed: ',
        installedLabel: 'Installed:',
        missingLabel: 'Missing:',
        installBtn: 'Install Environment',
        installBtnBusy: 'Installing...',
        checkBtn: 'Check Environment',
        checkBtnBusy: 'Checking...',
      } : {
        statusUnchecked: '未检查',
        checking: '正在检查环境...',
        installing: '正在安装依赖...',
        installed: '✓ 依赖装好了',
        installFailed: '✗ 安装失败：',
        checkFailed: '检查失败：',
        envIncomplete: '环境不完整',
        envReady: '四个环境已齐',
        save: '保存',
        saving: '保存中...',
        saved: '已保存',
        saveFailed: '保存失败：',
        installedLabel: '已安装：',
        missingLabel: '环境缺少：',
        installBtn: '一键安装环境',
        installBtnBusy: '安装中...',
        checkBtn: '检查环境',
        checkBtnBusy: '检查中...',
      }

      // 保存语言：写回 config.json，下次起语音环生效
      const saveLanguage = async () => {
        setSaving(true)
        try {
          await fetch('/llm-talk-api/set-language', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ language }),
          })
          setSaveStatus(T.saved)
        } catch (e) {
          setSaveStatus(T.saveFailed + e.message)
        } finally {
          setSaving(false)
        }
      }

      // 切换语音模式：状态由宿主决定（轮询），D3 检查返回 ok，失败重轮询同步宿主真态
      // 设置页是全局 UI、无会话 props，切换时带最近一次绑定的 sessionId
      const toggleVoice = async () => {
        const next = !voiceRunning
        const sessionId = voiceSessionRef.current
        try {
          const res = await fetch('/llm-talk-api/toggle-voice', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, active: next }),
          })
          const result = await res.json().catch(() => ({}))
          if (!res.ok || !result.ok) {
            console.error('[llm-talk] 切换语音模式失败:', result.message || res.status)
          }
        } catch (e) {
          console.error('[llm-talk] 切换语音模式失败:', e.message)
        }
        // 无论成败都立刻轮询，把按钮态对齐到宿主真态（不本地置位）
        pollVoiceState()
      }

      // 检查环境：调 Host 的 check 命令
      const checkEnv = async () => {
        setChecking(true)
        setStatus(T.checking)
        try {
          const res = await fetch('/llm-talk-api/check-env')
          const result = await res.json()
          if (result.ok) {
            setInstalled(result.installed || [])
            setMissing(result.missing || [])
            setStatus(result.missing && result.missing.length > 0 ? T.envIncomplete : T.envReady)
          } else {
            setStatus(T.checkFailed + result.message)
            setInstalled([])
            setMissing([])
          }
        } catch (e) {
          setStatus(T.checkFailed + e.message)
          setInstalled([])
          setMissing([])
        } finally {
          setChecking(false)
        }
      }

      // 一键安装：调 Host 的 setup 命令
      const runSetup = async () => {
        setInstalling(true)
        setStatus(T.installing)
        try {
          const res = await fetch('/llm-talk-api/setup')
          const result = await res.json()
          if (result.ok) {
            setStatus(T.installed)
            setInstalled(result.installed || [])
            setMissing([])
          } else {
            setStatus(T.installFailed + result.message)
          }
        } catch (e) {
          setStatus(T.installFailed + e.message)
        } finally {
          setInstalling(false)
        }
      }

      // 初始：先读 config 的语言（决定界面文字），再自动检查一次
      useEffect(() => {
        fetch('/llm-talk-api/get-language')
          .then((r) => r.json())
          .then((r) => { if (r.ok) setLanguage(r.language || 'zh') })
          .catch(() => {})
          .finally(() => checkEnv())
      }, [])

      const allReady = missing.length === 0 && installed.length === 4

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '8px 0' } },
        // 语言选择
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('span', { style: { fontSize: '13px', color: 'var(--dsw-alias-text-muted)' } }, 'Language:'),
          h('select', {
            value: language,
            onChange: (e) => setLang(e.target.value),
            style: {
              padding: '4px 8px',
              background: 'var(--dsw-alias-bg-layer-2)',
              color: 'var(--dsw-alias-text)',
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: '4px',
              cursor: 'pointer',
            },
          },
            h('option', { value: 'zh' }, '中文'),
            h('option', { value: 'en' }, 'English'),
          ),
          h('button', {
            onClick: saveLanguage,
            disabled: saving,
            style: {
              padding: '4px 10px',
              background: 'var(--dsw-alias-accent)',
              color: 'var(--dsw-alias-accent-text)',
              border: 'none',
              borderRadius: '4px',
              cursor: saving ? 'not-allowed' : 'pointer',
              opacity: saving ? 0.7 : 1,
              fontSize: '13px',
            },
          }, saving ? T.saving : T.save),
          saveStatus && h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-text-muted)' } }, saveStatus),
        ),
        // 按钮行
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('button', {
            onClick: runSetup,
            disabled: installing || allReady,
            style: {
              padding: '6px 12px',
              background: allReady ? 'var(--dsw-alias-bg-layer-3)' : 'var(--dsw-alias-accent)',
              color: allReady ? 'var(--dsw-alias-text-muted)' : 'var(--dsw-alias-accent-text)',
              border: 'none',
              borderRadius: '4px',
              cursor: installing || allReady ? 'not-allowed' : 'pointer',
              opacity: installing ? 0.7 : 1,
            },
          }, installing ? T.installBtnBusy : T.installBtn),
          h('button', {
            onClick: checkEnv,
            disabled: checking,
            style: {
              padding: '6px 12px',
              background: 'transparent',
              color: 'var(--dsw-alias-text)',
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: '4px',
              cursor: checking ? 'not-allowed' : 'pointer',
              opacity: checking ? 0.7 : 1,
            },
          }, checking ? T.checkBtnBusy : T.checkBtn),
          // 语音模式 toggle 按钮（抄 ZG2017 设计，主动按钮激活；亮灭由宿主轮询态 voiceRunning 决定）
          h('button', {
            onClick: toggleVoice,
            style: {
              padding: '6px 12px',
              background: voiceRunning ? 'var(--dsw-alias-green)' : 'transparent',
              color: voiceRunning ? 'var(--dsw-alias-accent-text)' : 'var(--dsw-alias-text)',
              border: voiceRunning ? 'none' : '1px solid var(--dsw-alias-border-l2)',
              borderRadius: '4px',
              cursor: 'pointer',
            },
          }, voiceRunning ? '🎤 语音模式已开' : '🎤 开启语音模式'),
        ),
        // 状态文本
        h('div', { style: { fontSize: '13px', color: status.includes('失败') ? 'var(--dsw-alias-red)' : 'var(--dsw-alias-text-muted)' } }, status),
        // 已安装项列表（绿色勾）
        installed.length > 0 && h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-text-muted)' } }, T.installedLabel),
          ...installed.map((item, i) =>
            h('div', { key: i, style: { fontSize: '13px', color: 'var(--dsw-alias-green)', paddingLeft: '8px' } }, '✓ ' + item)
          ),
        ),
        // 缺失项列表（红色）
        missing.length > 0 && h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-text-muted)' } }, T.missingLabel),
          ...missing.map((item, i) =>
            h('div', { key: i, style: { fontSize: '13px', color: 'var(--dsw-alias-red)', paddingLeft: '8px' } }, '• ' + item)
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'llm-talk-settings', order: 60, label: () => 'LLM Talk 环境',
        }, SettingsPanel))

        // Composer toggle 按钮（抄 ZG2017 设计：挂在 conversation.input.left，composer 里的圆形按钮）
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'llm-talk-voice-toggle', order: 25,
        }, ComposerVoiceMode))
      },
    }
  },
})
