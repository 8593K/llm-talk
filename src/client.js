/**
 * llm-talk Client 半边：设置页按钮 + Composer 语音切换按钮
 * 12-23 重构：抽共享 helper，减少重复 fetch/样式代码
 */
window.__ModuleLoader__.load({
  id: '@local/llm-talk',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    // ── 共享 helper ──

    const fetchJson = (url, opts) =>
      fetch(url, opts).then((r) => r.json().catch(() => ({})))

    const postJson = (url, body) =>
      fetchJson(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

    // 轮询宿主语音状态：running + sessionId
    const useVoiceState = (sessionId) => {
      const [state, setState] = useState({ running: false, sessionId: null })
      const poll = useCallback(async () => {
        try {
          const r = await fetchJson('/llm-talk-api/state')
          if (r?.ok) setState({ running: !!r.running, sessionId: r.sessionId ?? null })
        } catch { /* 轮询失败保持当前状态 */ }
      }, [])
      useEffect(() => {
        poll()
        const t = setInterval(poll, 1000)
        return () => clearInterval(t)
      }, [poll])
      return state
    }

    // 按钮样式工厂
    const btnStyle = (bg, fg, border, extra = {}) => ({
      padding: '6px 12px',
      background: bg,
      color: fg,
      border,
      borderRadius: '4px',
      cursor: 'pointer',
      ...extra,
    })

    const accentBtn = (disabled) =>
      btnStyle(
        disabled ? 'var(--dsh-alias-bg-layer-3)' : 'var(--dsh-alias-accent)',
        disabled ? 'var(--dsh-alias-text-muted)' : 'var(--dsh-alias-accent-text)',
        'none',
        { opacity: disabled ? 0.7 : 1, cursor: disabled ? 'not-allowed' : 'pointer' },
      )

    const outlineBtn = (disabled) =>
      btnStyle(
        'transparent',
        'var(--dsh-alias-text)',
        '1px solid var(--dsw-alias-border-l2)',
        { opacity: disabled ? 0.7 : 1, cursor: disabled ? 'not-allowed' : 'pointer' },
      )

    // TTS 测试按钮：背景填充 + 清晰边框，横排等宽（背景/边框变量用 dsw 前缀，跟 ASR 开关、文本框一致）
    const ttsBtnStyle = (disabled) =>
      btnStyle(
        'var(--dsw-alias-bg-layer-2)',
        'var(--dsh-alias-text)',
        '1px solid var(--dsw-alias-border-l2)',
        { opacity: disabled ? 0.6 : 1, cursor: disabled ? 'not-allowed' : 'pointer', flex: '1' },
      )

    // 声波条图标
    const VoiceIcon = () =>
      h('svg', { 'aria-hidden': 'true', width: '16', height: '16', viewBox: '0 0 16 16', fill: 'none' },
        h('circle', { cx: '8', cy: '8', r: '6.8', stroke: 'currentColor', strokeWidth: '1.6', fill: 'none' }),
        ...[
          { x: '3.9', y: '6.8', height: '2.4' },
          { x: '5.7', y: '5.5', height: '5' },
          { x: '7.5', y: '4', height: '8' },
          { x: '9.3', y: '5.5', height: '5' },
          { x: '11.1', y: '6.8', height: '2.4' },
        ].map((bar, i) =>
          h('rect', { key: i, x: bar.x, y: bar.y, width: '1', height: bar.height, rx: '0.5', fill: 'currentColor' }),
        ),
      )

    // ── Composer 语音切换按钮 ──

    function ComposerVoiceMode(props) {
      const [busy, setBusy] = useState(false)
      const { running, sessionId } = useVoiceState(props.sessionId)
      const active = running && sessionId === props.sessionId

      const toggleVoice = async () => {
        if (busy) return
        setBusy(true)
        try {
          await postJson('/llm-talk-api/toggle-voice', { sessionId: props.sessionId, active: !active })
        } catch (e) {
          console.error('[llm-talk] toggle voice failed:', e.message)
        } finally {
          setBusy(false)
        }
      }

      return h('button', {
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
      }, h(VoiceIcon))
    }

    // ── 设置页文字 ──

    const UI_TEXT = {
      zh: {
        statusUnchecked: '未检查',
        checking: '正在检查环境...',
        installing: '正在安装依赖...',
        installed: '✓ 依赖装好了',
        installFailed: '✗ 安装失败：',
        checkFailed: '检查失败：',
        envIncomplete: '环境不完整',
        envReady: '五个环境已齐',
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
        asrLabel: 'ASR 语音转写',
        asrOn: '开',
        asrOff: '关',
        ttsTestLabel: 'TTS 音色测试',
        ttsEdgeBtn: '测 edge-tts（云端）',
        ttsEdgeBusy: 'edge-tts 测试中...',
        ttsMatchaBtn: '测本地 Matcha',
        ttsMatchaBusy: '本地 Matcha 测试中...',
        ttsHint: '按上方按钮测试是否可执行语音输出，默认走 edge-tts，如合成超时会自动切换 matcha-tts',
        envSectionTitle: '环境',
      },
      en: {
        statusUnchecked: 'Not checked',
        checking: 'Checking environment...',
        installing: 'Installing dependencies...',
        installed: '✓ Dependencies installed',
        installFailed: '✗ Install failed: ',
        checkFailed: 'Check failed: ',
        envIncomplete: 'Environment incomplete',
        envReady: 'All 5 environments ready',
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
        asrLabel: 'ASR transcription',
        asrOn: 'On',
        asrOff: 'Off',
        ttsTestLabel: 'TTS voice test',
        ttsEdgeBtn: 'Test edge-tts (cloud)',
        ttsEdgeBusy: 'Testing edge-tts...',
        ttsMatchaBtn: 'Test local Matcha',
        ttsMatchaBusy: 'Testing local Matcha...',
        ttsHint: 'Tap a button above to test voice output. Defaults to edge-tts; falls back to matcha-tts on timeout.',
        envSectionTitle: 'Environment',
      },
    }

    // ── 设置面板 ──

    function SettingsPanel() {
      const [status, setStatus] = useState('未检查')
      const [checking, setChecking] = useState(false)
      const [installing, setInstalling] = useState(false)
      const [installed, setInstalled] = useState([])
      const [missing, setMissing] = useState([])
      const [language, setLanguage] = useState('zh')
      const [saving, setSaving] = useState(false)
      const [saveStatus, setSaveStatus] = useState('')
      const [asrRunning, setAsrRunning] = useState(false)
      const [ttsTesting, setTtsTesting] = useState(null) // 'edge' | 'matcha' | null

      const T = UI_TEXT[language] ?? UI_TEXT.zh

      const saveLanguage = async () => {
        setSaving(true)
        try {
          await postJson('/llm-talk-api/set-language', { language })
          setSaveStatus(T.saved)
        } catch (e) {
          setSaveStatus(T.saveFailed + e.message)
        } finally {
          setSaving(false)
        }
      }

      const toggleAsr = async () => {
        const next = !asrRunning
        setAsrRunning(next) // 乐观更新，轮询会纠正
        try {
          await postJson('/llm-talk-api/set-asr-enabled', { asrEnabled: next })
        } catch (e) {
          console.error('[llm-talk] 切换 ASR 失败:', e.message)
        }
      }

      const testTts = async (engine) => {
        setTtsTesting(engine)
        try {
          await postJson('/llm-talk-api/test-tts', { engine })
        } catch (e) {
          console.error('[llm-talk] TTS 测试失败:', e.message)
        } finally {
          setTtsTesting(null)
        }
      }

      const checkEnv = async () => {
        setChecking(true)
        setStatus(T.checking)
        try {
          const result = await fetchJson('/llm-talk-api/check-env')
          if (result.ok) {
            setInstalled(result.installed ?? [])
            setMissing(result.missing ?? [])
            setStatus(result.missing?.length > 0 ? T.envIncomplete : T.envReady)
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

      const runSetup = async () => {
        setInstalling(true)
        setStatus(T.installing)
        try {
          const result = await fetchJson('/llm-talk-api/setup')
          setStatus(result.ok ? T.installed : T.installFailed + result.message)
          setInstalled(result.installed ?? [])
          setMissing(result.missing ?? [])
        } catch (e) {
          setStatus(T.installFailed + e.message)
        } finally {
          setInstalling(false)
        }
      }

      // 初始：先读语言，再自动检查一次
      useEffect(() => {
        fetchJson('/llm-talk-api/get-language')
          .then((r) => { if (r.ok) setLanguage(r.language ?? 'zh') })
          .catch(() => {})
          .finally(() => checkEnv())
      }, [])

      // ASR 状态检测：3 秒一轮，跑着=开，停了/没启动=关
      useEffect(() => {
        const poll = () => {
          fetchJson('/llm-talk-api/asr-state')
            .then((r) => { if (r.ok) setAsrRunning(r.running === true) })
            .catch(() => {})
        }
        poll()
        const t = setInterval(poll, 3000)
        return () => clearInterval(t)
      }, [])

      const allReady = missing.length === 0 && installed.length === 5

      // 大框样式（学桌宠「全局开关」的圆角外框）
      const sectionBox = {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '8px',
        padding: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
      }
      const sectionTitle = { fontSize: '13px', color: 'var(--dsh-alias-text)', fontWeight: '600' }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' } },
        // 语言选择（框外，置顶）
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('span', { style: { fontSize: '13px', color: 'var(--dsw-alias-text-muted)' } }, 'Language:'),
          h('select', {
            value: language,
            onChange: (e) => setLanguage(e.target.value),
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
              background: 'var(--dsh-alias-accent)',
              color: 'var(--dsh-alias-accent-text)',
              border: 'none',
              borderRadius: '4px',
              cursor: saving ? 'not-allowed' : 'pointer',
              opacity: saving ? 0.7 : 1,
              fontSize: '13px',
            },
          }, saving ? T.saving : T.save),
          saveStatus && h('span', { style: { fontSize: '12px', color: 'var(--dsh-alias-text-muted)' } }, saveStatus),
        ),
        // 环境大框：安装/检查按钮 + 检测文本 + ASR 开关
        h('div', { style: sectionBox },
          h('span', { style: sectionTitle }, T.envSectionTitle),
          // 按钮行
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('button', {
              onClick: runSetup,
              disabled: installing || allReady,
              style: accentBtn(installing || allReady),
            }, installing ? T.installBtnBusy : T.installBtn),
            h('button', {
              onClick: checkEnv,
              disabled: checking,
              style: outlineBtn(checking),
            }, checking ? T.checkBtnBusy : T.checkBtn),
          ),
          // 环境检测文本：固定文本框
          h('textarea', {
            readOnly: true,
            value: [status, ...installed.map((i) => '✓ ' + i), ...missing.map((m) => '• ' + m)].filter(Boolean).join('\n'),
            style: {
              width: '100%', minHeight: '150px', boxSizing: 'border-box',
              background: 'var(--dsw-alias-bg-layer-2)',
              color: status.includes('失败') ? 'var(--dsh-alias-red)' : 'var(--dsh-alias-text)',
              border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '4px',
              fontSize: '12px', padding: '6px', resize: 'vertical', fontFamily: 'monospace',
            },
          }),
          // ASR 滑动开关（检测器：跑着=开，停了/没启动=关；点一下手动开/关）
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('span', { style: { fontSize: '13px', color: 'var(--dsh-alias-text)' } }, T.asrLabel),
            h('div', {
              onClick: toggleAsr,
              role: 'switch',
              'aria-checked': asrRunning,
              style: {
                width: '40px', height: '22px', borderRadius: '11px', flexShrink: 0,
                background: asrRunning ? 'var(--dsh-alias-green)' : 'var(--dsw-alias-bg-layer-2)',
                border: asrRunning ? 'none' : '1px solid var(--dsw-alias-border-l2)',
                position: 'relative', cursor: 'pointer', transition: 'background 0.2s',
              },
            },
              h('div', {
                style: {
                  width: '16px', height: '16px', borderRadius: '50%', background: '#fff',
                  position: 'absolute', top: '2px', left: asrRunning ? '20px' : '3px',
                  transition: 'left 0.2s', boxShadow: '0 1px 3px rgba(0,0,0,0.3)',
                },
              }),
            ),
            h('span', { style: { fontSize: '12px', color: 'var(--dsh-alias-text-muted)' } }, asrRunning ? T.asrOn : T.asrOff),
          ),
        ),
        // 音色测试大框：TTS 标签 + 两按钮横排 + 提示词在下
        h('div', { style: sectionBox },
          h('span', { style: sectionTitle }, T.ttsTestLabel),
          h('div', { style: { display: 'flex', flexDirection: 'row', gap: '8px' } },
            h('button', {
              onClick: () => testTts('edge'),
              disabled: ttsTesting !== null,
              style: ttsBtnStyle(ttsTesting !== null && ttsTesting !== 'edge'),
            }, ttsTesting === 'edge' ? T.ttsEdgeBusy : T.ttsEdgeBtn),
            h('button', {
              onClick: () => testTts('matcha'),
              disabled: ttsTesting !== null,
              style: ttsBtnStyle(ttsTesting !== null && ttsTesting !== 'matcha'),
            }, ttsTesting === 'matcha' ? T.ttsMatchaBusy : T.ttsMatchaBtn),
          ),
          h('span', { style: { fontSize: '12px', color: 'var(--dsh-alias-text-muted)', lineHeight: '1.4' } }, T.ttsHint),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'llm-talk-settings', order: 60, label: () => 'LLM Talk 环境',
        }, SettingsPanel))

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'llm-talk-voice-toggle', order: 25,
        }, ComposerVoiceMode))
      },
    }
  },
})
