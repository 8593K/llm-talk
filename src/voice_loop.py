"""
llm-talk 语音交互循环
12-21 策略反转：脚本只管 收音→VAD→STT，转写经桥发去家会话，
家会话收话用 llm_talk_speak 回复用户。脚本不调 LLM、不做 TTS。
12-22 STT 换 speech.cpp qwen3-asr-0.6b：HTTP 调服务转写，本地不再养模型。
12-23 切句+过滤：距最后一个说话块满 2s 切句，切好的句进 asyncio.Queue 由单 worker
串行处理（ASR→中间 LLM 过滤总结→发桥），不再用 _transcription_done 单标志。

12-23 重构：函数式风格，纯函数抽离，数据类封装配置和状态，减少可变状态

结构（12-21 重构，三层）：
  1. 运行环境：监控窗 / UTF-8 / 落盘日志
  2. 配置：env 变量 + 常量（桥 / 退出指令 / 音频 / VAD / 过滤）
  3. 纯函数层：无状态逻辑（退出判定 / 发桥 / 过滤）
     —— 修 bug 只看单个函数，扩展只加函数，不动管线
  4. VoiceLoop 类：持状态 + 编排管线（收音 / 切句 / STT / 过滤 / 发桥 / 主循环）
"""
import asyncio
import io
import os
import queue
import re
import subprocess
import sys
import threading
import time
import traceback
from dataclasses import dataclass, field
from typing import Optional

# ══════════════════════════════════════════════════════════════
# 1. 运行环境：监控窗 / UTF-8 / 落盘日志
# ══════════════════════════════════════════════════════════════

# ── GUI 监控窗：tkinter 窗口 + 录音按钮（按了才录，再按停）──
import tkinter as tk
from tkinter import messagebox

# ── 不显示黑框，只留录音小窗口（tkinter GUI）。
#    日志全部走落盘 voice_loop.log，print 不再依赖控制台。
#    进程没控制台时（DSH GUI 启动）print 写不进控制台，静默跳过即可。 ──

# ── 强制 UTF-8 编码（避免 gbk 编码错误）──
if sys.stdout is not None and getattr(sys.stdout, 'encoding', None) and sys.stdout.encoding.lower() != 'utf-8':
    sys.stdout.reconfigure(encoding='utf-8')
if sys.stderr is not None and getattr(sys.stderr, 'encoding', None) and sys.stderr.encoding.lower() != 'utf-8':
    sys.stderr.reconfigure(encoding='utf-8')

# ── 落盘日志：所有 print 同时写文件，进程秒退也能看到死因 ──
LOG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'voice_loop.log')
_log_file = open(LOG_PATH, 'a', encoding='utf-8')


def log(msg, console=True):
    """所有日志都落盘 voice_loop.log；console=True 时额外 print（黑框已关，
    print 只是备用，不依赖控制台存在）。不显示黑框。"""
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    if console:
        try:
            print(line)
        except Exception:
            pass  # 没控制台时 print 炸了也不影响落盘
    _log_file.write(line + '\n')
    _log_file.flush()


# 把 stdout/stderr 的异常也兜住
def excepthook(exc_type, exc_value, exc_tb):
    log(f"未捕获异常:\n{''.join(traceback.format_exception(exc_type, exc_value, exc_tb))}")
    _log_file.close()
    sys.__excepthook__(exc_type, exc_value, exc_tb)


sys.excepthook = excepthook
log(f"=== voice_loop.py 启动 pid={os.getpid()} ===")

import numpy as np
import sounddevice as sd
import httpx
import wave

# ══════════════════════════════════════════════════════════════
# 2. 配置：数据类封装
# ══════════════════════════════════════════════════════════════

@dataclass
class AudioConfig:
    """音频配置：采样率、声道、VAD 参数。"""
    sample_rate: int = 16000
    channels: int = 1
    block_seconds: float = 0.1  # 每块 0.1s（blocksize=1600），切句块数换算才确定
    vad_threshold: float = 0.01
    silence_ms: int = 2000
    min_speech_ms: int = 300
    tail_keep_blocks: int = 2  # 切句时保留的尾部静音块数
    max_utterance_blocks: int = 600  # 单句硬上限（60s）

    @property
    def silence_blocks(self) -> int:
        return max(1, round(self.silence_ms / 1000.0 / self.block_seconds))

    @property
    def min_speech_blocks(self) -> int:
        return max(1, round(self.min_speech_ms / 1000.0 / self.block_seconds))


@dataclass
class ASRConfig:
    """ASR 服务配置。"""
    port: int = 52000
    language: str = 'auto'
    prompt: str = '语音助手'
    exe_path: str = ''

    @property
    def url(self) -> str:
        return f'http://127.0.0.1:{self.port}/v1/audio/transcriptions'


@dataclass
class GUIConfig:
    """GUI 配置：按语言切换文本。"""
    language: str = 'zh'

    @property
    def text(self) -> dict:
        return {
            'zh': {
                'title': 'LLM Talk · 语音监控',
                'status': 'F9 切录音，F10 退出',
                'start': '开始录音',
                'stop': '停止录音',
                'exit': '退出',
                'recording': '正在录音...',
                'paused': '录音已暂停',
                'asr_starting': '正在拉起 ASR 服务...',
            },
            'en': {
                'title': 'LLM Talk · Voice Monitor',
                'status': 'F9 to record, F10 to exit',
                'start': 'Start Recording',
                'stop': 'Stop Recording',
                'exit': 'Exit',
                'recording': 'Recording...',
                'paused': 'Recording paused',
                'asr_starting': 'Starting ASR service...',
            },
        }[self.language]


# ── 配置外置：从 config.json 读默认值，环境变量覆盖（12-22 方案 A：配置外置）──
import json as _json_cfg

def load_config() -> dict:
    """读插件根目录的 config.json，留空字段用默认值。"""
    config_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'config.json')
    try:
        with open(config_path, 'r', encoding='utf-8') as f:
            return _json_cfg.load(f)
    except Exception:
        # config.json 不存在时用内置默认（保证脚本还能跑）
        return {
            'bridgeFile': '',
            'exitCommand': '停',
            'asrPort': 52000,
            'speechExe': '',
        }


def build_audio_config(cfg: dict) -> AudioConfig:
    """从配置字典构建音频配置。"""
    return AudioConfig(
        vad_threshold=float(os.getenv('LT_VAD_THRESHOLD') or cfg.get('vadThreshold') or 0.01),
        silence_ms=int(os.getenv('LT_SILENCE_MS') or cfg.get('silenceMs') or 2000),
        min_speech_ms=int(os.getenv('LT_MIN_SPEECH_MS') or cfg.get('minSpeechMs') or 300),
    )


def build_asr_config(cfg: dict) -> ASRConfig:
    """从配置字典构建 ASR 配置。"""
    return ASRConfig(
        port=int(os.getenv('LT_ASR_PORT') or cfg.get('asrPort', 52000)),
        language=os.getenv('LT_ASR_LANGUAGE', 'auto'),
        prompt=os.getenv('LT_ASR_PROMPT', '语音助手'),
        exe_path=os.getenv('LT_SPEECH_EXE') or cfg.get('speechExe') or os.path.join(
            os.getenv('LOCALAPPDATA', os.path.expanduser('~')),
            'Programs', 'speech.cpp', 'current', 'speech.exe'
        ),
    )


def build_gui_config(cfg: dict) -> GUIConfig:
    """从配置字典构建 GUI 配置。"""
    language = (os.getenv('LT_LANGUAGE') or cfg.get('language') or 'zh').lower()
    if language not in ('zh', 'en'):
        language = 'zh'
    return GUIConfig(language=language)


# ── 全局配置实例 ──
_cfg = load_config()
AUDIO_CFG = build_audio_config(_cfg)
ASR_CFG = build_asr_config(_cfg)
# 12-23 ASR 开关：设置页可关（LT_ASR_ENABLED=0）；关了就不拉起/绑定 ASR 服务
ASR_ENABLED = os.getenv('LT_ASR_ENABLED', '1') != '0'
GUI_CFG = build_gui_config(_cfg)

# ── 桥（index.js 传过来）：STT 转写经桥发去当前会话（不是家会话），当前会话用 llm_talk_speak 回 ──
# 留空 = 用 DSH_HOME/worlds 下的默认桥（相对路径，不写死绝对路径）
BRIDGE_FILE = os.getenv('LT_BRIDGE_FILE') or _cfg.get('bridgeFile') or os.path.join(
    os.getenv('DSH_HOME', os.path.join(os.path.expanduser('~'), '.dsh')),
    'worlds', 'default', 'bridge.json'
)

# ── 当前会话 id（index.js 传过来）：转写发去这个会话，不是家会话 ──
SESSION_ID = os.getenv('LT_SESSION_ID') or ''

# ── 行为 ──
EXIT_COMMAND = os.getenv('LT_EXIT_COMMAND') or _cfg.get('exitCommand', '停')

# ── 12-23 中间 LLM 过滤（宿主 /voice/filter）：转写先过这里判有效+压缩摘要，再发桥 ──
# 留空 = 不过滤，原文直接发桥
FILTER_URL = os.getenv('LT_FILTER_URL', '').strip()
FILTER_TIMEOUT = float(os.getenv('LT_FILTER_TIMEOUT_MS') or _cfg.get('filterTimeoutMs') or 6000) / 1000.0

# ── 声线路由保留：家会话回话时若要声线标签，这里扩展 ──
VOICE_TAG_RE = re.compile(r"<voice:([a-zA-Z0-9_一-龥]+)>")

log(f"桥配置: {BRIDGE_FILE} exit={EXIT_COMMAND}")
log(f"STT 配置: {ASR_CFG.url} language={ASR_CFG.language} prompt={ASR_CFG.prompt}")

# ══════════════════════════════════════════════════════════════
# 3. 纯函数层：无状态逻辑，修 bug 只看单个函数
# ══════════════════════════════════════════════════════════════


def is_exit_command(text: str) -> bool:
    """退出指令判定（12-23 收窄）：整句等于退出指令，或退出指令后仅跟语气词。
    "停""停一下""停吧""停了"退出；"停下来想想""先别停"不误触。"""
    normalized = re.sub(r'[\s。，、！？；：,.!?;:～~…·]+', '', text or '')
    cmd = re.escape(EXIT_COMMAND.strip())
    if not cmd:
        return False
    # 整句 = 退出指令，或 退出指令 + 语气词（一下/吧/啊/了）
    return bool(re.fullmatch(rf'{cmd}(一下|吧|啊|了)?', normalized))


def clean_markdown(line: str) -> str:
    """去掉 markdown 标记：# 标题前缀、**加粗**。"""
    line = re.sub(r'^#+\s*', '', line)  # 去 # 标题
    line = re.sub(r'\*\*(.+?)\*\*', r'\1', line)  # 去 **加粗**
    return line


def load_voice_prompt() -> str:
    """读 voice-prompt.md 完整内容，去掉 markdown 标记，返回纯文本。
    12-23 改：发桥时 prompt 用完整内容（不被简化），让助手知道全部指令。"""
    prompt_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'voice-prompt.md')
    try:
        with open(prompt_path, 'r', encoding='utf-8') as f:
            lines = f.readlines()
        # 去 markdown：# 标题前缀、**加粗**、空行
        cleaned = [clean_markdown(line.strip()) for line in lines if line.strip()]
        return '\n'.join(cleaned)
    except Exception:
        # 读不到就落回内置短 prompt
        return "语音对话模式\n你现在在语音对话模式（回复会被朗读）。\n回复风格：简短口语化，不用 markdown，1-2 短句（约 40-60 中文字），用用户的语言回复。"


def send_to_home(text: Optional[str], action: str = 'say'):
    """STT 转写经桥发去当前会话（不是家会话），当前会话用 llm_talk_speak 回复用户。
    每次读 bridge.json 拿最新 origin/sayPath/token（token 重载会变）；发失败只记日志，不拦语音环。
    12-23 修：桥的 sayPath 是固定路由（/dsh-world/worlds/<名>/bridge/say），
    不能拼 /say/{sessionId}——会话 id 放 body 的 sessionId 字段，桥自己认。
    12-23 加 action 参数：'stop'=停止生成，'say'=正常发消息。"""
    import json as _json
    try:
        with open(BRIDGE_FILE, 'r', encoding='utf-8') as f:
            info = _json.load(f)
        say_path = info['sayPath']
        # 12-23 修：action='stop' 时 text 可以是 None，桥要能处理
        body = {'action': action}
        if text is not None:
            body['text'] = text
        if SESSION_ID:
            body['sessionId'] = SESSION_ID  # 桥 say 支持指定会话；不认时忽略、落家会话
        r = httpx.post(
            info['origin'] + say_path,
            headers={
                'Content-Type': 'application/json',
                'x-dsh-world-token': info['token'],
            },
            json=body,
            timeout=5,
        )
        log(f"[llm-talk] 发去当前会话({SESSION_ID or 'home'}): {r.status_code} action={action} text={text[:30] if text else 'None'}", console=False)
        # 12-23 只有 202 才算投递成功；非 202 醒目记日志（带上 body 里的错误信息）
        if r.status_code != 202:
            log(f"[llm-talk] ⚠️ 桥未回 202（实际 {r.status_code}），消息可能没送到: {text[:30] if text else 'None'} body={r.text[:120]}")
    except Exception as e:
        log(f"[llm-talk] 发当前会话失败（不影响语音）: {e}")


async def filter_transcript(text: str) -> tuple[bool, str, str]:
    """12-23 中间 LLM 过滤：调宿主 /voice/filter（basalt），判转写有无有效信息 + 压缩摘要。
    没配 FILTER_URL、超时、解析失败都 fail-open：原文直送，不丢主人说的话。
    阻塞 HTTP 放线程里跑，不卡事件循环。返回 (useful, summary, reason)。"""
    if not FILTER_URL:
        return True, text, 'no-filter'

    def _post():
        r = httpx.post(FILTER_URL, json={'text': text, 'sessionId': SESSION_ID}, timeout=FILTER_TIMEOUT)
        r.raise_for_status()
        return r.json()

    try:
        data = await asyncio.to_thread(_post)
        useful = bool(data.get('useful', True))
        summary = (data.get('summary') or '').strip() or text
        reason = (data.get('reason') or '').strip()
        return useful, summary, reason
    except Exception as e:
        log(f"[llm-talk] 过滤服务失败，原文直送: {e}")
        return True, text, f'filter 失败: {e}'


# ── ASR 服务生命周期辅助（启动探测拉起，退出关掉）──
def is_asr_alive() -> bool:
    """探 ASR 活没活：HTTP GET /v1/models，200 算活（speech.cpp 就绪才绑端口）。"""
    try:
        r = httpx.get(f"http://127.0.0.1:{ASR_CFG.port}/v1/models", timeout=2)
        return r.status_code == 200
    except Exception:
        return False


def launch_asr() -> subprocess.Popen:
    """拉起 speech serve qwen3-asr-0.6b --port 52000，不弹额外黑窗，返回 Popen 句柄。"""
    return subprocess.Popen(
        [ASR_CFG.exe_path, "serve", "qwen3-asr-0.6b", "--port", str(ASR_CFG.port)],
        creationflags=subprocess.CREATE_NO_WINDOW,
    )


def find_pid_by_port(port: int) -> Optional[int]:
    """找监听某端口的进程 pid（netstat -ano 解析）；找不到返回 None。
    用于绑定本来就在跑的 ASR：记下 pid，语音环退出时才能一起杀掉。"""
    try:
        out = subprocess.run(
            ['netstat', '-ano'], capture_output=True, text=True, timeout=5,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
        ).stdout
    except Exception:
        return None
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 5 and 'LISTENING' in line.upper() and parts[1].endswith(f':{port}'):
            try:
                return int(parts[-1])
            except ValueError:
                continue
    return None


def pid_alive(pid: int) -> bool:
    """探进程活没活。Windows 用 OpenProcess+GetExitCodeProcess
    （os.kill(pid, 0) 在 Windows 上会直接 TerminateProcess，不能用来探活）；
    POSIX 用信号 0。探测本身出错时当活着，避免误杀。"""
    if pid <= 0:
        return False
    try:
        if os.name == 'nt':
            import ctypes
            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
            if not handle:
                return False
            try:
                code = ctypes.c_ulong()
                kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
                return code.value == 259  # STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        else:
            os.kill(pid, 0)
            return True
    except Exception:
        return True


def segments_to_wav(segments: list) -> bytes:
    """把音频块列表拼成 wav 字节流（float32 → 16bit PCM）。"""
    audio = np.concatenate(segments).flatten()
    pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(AUDIO_CFG.sample_rate)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


# ══════════════════════════════════════════════════════════════
# 4. VoiceLoop：持状态 + 编排管线
# ══════════════════════════════════════════════════════════════


class VoiceLoop:
    """连续语音模式：收音→VAD→STT→发桥去家会话（家会话用 llm_talk_speak 回复用户）
    12-22 加 GUI 按钮控制录音：按了才开始录，再按停"""

    def __init__(self):
        # STT 走 speech.cpp qwen3-asr 服务（HTTP），本地不养模型
        self.audio_queue = queue.Queue()
        self._exit_signal = False
        # 录音状态：True=正在录，False=暂停
        # 12-23 改回 F9 切换：启动即暂停，按 F9 开始录音（避免通话一直持续）
        # F9/F10 热键保留：F9 切暂停/恢复，F10 退出
        self._recording = False
        # GUI 窗口和按钮（在 setup_gui 里创建）
        self._root = None
        self._record_btn = None
        # 我们拉起的 ASR 进程（None = 本来就在跑，不管它生命周期）
        self._asr_proc = None
        # 12-23 绑定到的外部 ASR 进程 pid（本来就在跑时记下，退出时一起杀）
        self._asr_bound_pid = None
        # 12-23 切句缓冲状态：_utt=当前句音频块，_speech_blocks/_silence_blocks=VAD 计数
        self._utt = []
        self._speech_blocks = 0
        self._silence_blocks = 0
        # 12-23 串行处理队列：切好的句进 _pending，单个 worker 串行处理（run() 里创建）
        self._pending = None
        self._worker = None
        # 全局热键事件队列（热键线程 put，主循环 get，12-22 修跨线程炸）
        self._hotkey_queue = queue.Queue()

    # ── GUI 设置：tkinter 窗口 + 录音按钮 ──
    def setup_gui(self):
        """创建 GUI 窗口，带录音按钮（按了开始录，再按停）"""
        self._root = tk.Tk()
        self._root.title(GUI_CFG.text['title'])
        self._root.geometry("300x150")
        self._root.resizable(False, False)
        # 点 X 关小窗口也要走退出流程（设退出信号→主循环 break→关 ASR），
        # 否则窗口销毁了主循环还在跑，进程吊着不退出
        self._root.protocol("WM_DELETE_WINDOW", self.exit_app)

        # 状态标签
        self._status_label = tk.Label(self._root, text=GUI_CFG.text['status'], font=("Arial", 12))
        self._status_label.pack(pady=10)

        # 录音按钮
        self._record_btn = tk.Button(
            self._root,
            text=GUI_CFG.text['start'],
            font=("Arial", 14),
            bg="#4CAF50",
            fg="white",
            command=self.toggle_recording
        )
        self._record_btn.pack(pady=10)

        # 12-23 改回 F9 切换：初始即暂停态（绿按钮「开始录音」+ 状态提示按 F9 开始）
        if self._recording:
            self._record_btn.config(text=GUI_CFG.text['stop'], bg="#f44336")
            self._status_label.config(text=GUI_CFG.text['recording'])
        else:
            self._record_btn.config(text=GUI_CFG.text['start'], bg="#4CAF50")
            self._status_label.config(text=GUI_CFG.text['status'])

        # 退出按钮
        tk.Button(
            self._root,
            text=GUI_CFG.text['exit'],
            font=("Arial", 10),
            command=self.exit_app
        ).pack(pady=5)

        # 键盘快捷键：F9 切录音，F10 退出
        # 改成全局按钮——窗口不在前台也能按。
        # tkinter bind 只在窗口有焦点时生效，所以快捷键走全局热键线程（见 _hotkey_thread），
        # 这里不再 bind，避免窗口有焦点时双触发。
        self._start_hotkey_thread()

    # ── 全局热键：F9 切录音 / F10 退出，窗口不在前台也生效 ──
    def _start_hotkey_thread(self):
        """用 pynput 监听全局按键，命中后塞进线程安全的队列，由主循环取出来在主
        线程执行——tkinter 的 after() 不是线程安全的，主循环又是 asyncio 轮询没跑
        mainloop，直接 from 热键线程调会炸（RuntimeError: main thread is not in
        main loop，12-22 截图抓到的）。
        12-22 换方案：GetAsyncKeyState 轮询检测不到按键（raw=0），RegisterHotKey
        也不稳，改用 pynput.keyboard.Listener（跨平台稳）。
        防抖：长按时 on_press 会连发，加 0.5s 时间戳去重。"""
        from pynput import keyboard

        last_trigger = {'f9': 0.0, 'f10': 0.0}
        DEBOUNCE = 0.5  # 防抖间隔（秒）：长按连发时 0.5s 内只算一次

        def on_press(key):
            try:
                now = time.time()
                if key == keyboard.Key.f9:
                    if now - last_trigger['f9'] > DEBOUNCE:
                        last_trigger['f9'] = now
                        log("[llm-talk] 热键线程检测到 F9 按下（pynput）", console=False)
                        self._hotkey_queue.put('toggle')
                elif key == keyboard.Key.f10:
                    if now - last_trigger['f10'] > DEBOUNCE:
                        last_trigger['f10'] = now
                        log("[llm-talk] 热键线程检测到 F10 按下（pynput）", console=False)
                        self._hotkey_queue.put('exit')
            except Exception as e:
                # 回调炸了不能静默：落盘日志记死因，监听不受影响
                log(f"[llm-talk] 热键回调异常: {e}")

        def start_listener():
            try:
                log("[llm-talk] 热键线程已启动：pynput Listener 监听全局按键", console=False)
                with keyboard.Listener(on_press=on_press) as listener:
                    listener.join()
            except Exception as e:
                # 线程炸了不能静默：落盘日志记死因，主循环不受影响
                log(f"[llm-talk] 热键线程异常退出: {e}")

        t = threading.Thread(target=start_listener, daemon=True, name="llm-talk-hotkey")
        t.start()
        log("[llm-talk] 全局热键已启用：F9 切录音，F10 退出（窗口不在前台也生效）")

    def exit_app(self):
        """退出应用：设置退出信号，让主循环 break"""
        self._exit_signal = True
        log("[llm-talk] 用户点击退出按钮")

    def _start_parent_watchdog(self):
        """12-23 父进程（DSH host）看门狗：父进程死了语音环自己退，
        不依赖 DSH 怎么退——优雅关闭、taskkill /F 强杀（desktop-restart
        插件的兜底路径）、崩溃都覆盖。看门狗线程只往热键队列塞 'exit'，
        走既有跨线程安全路径（exit_app → 主循环 break → stop_asr）。"""
        parent_pid = int(os.getenv('LT_PARENT_PID') or 0)
        if parent_pid <= 0:
            log("[llm-talk] 未收到 LT_PARENT_PID，父进程看门狗未启动")
            return

        def _watch():
            while not self._exit_signal:
                if not pid_alive(parent_pid):
                    log(f"[llm-talk] 父进程 {parent_pid} 已退出，语音环自动收工")
                    self._hotkey_queue.put('exit')
                    return
                time.sleep(2)

        threading.Thread(target=_watch, daemon=True, name="llm-talk-parent-watchdog").start()
        log(f"[llm-talk] 父进程看门狗已启动（盯 pid={parent_pid}，2s 一轮）")

    def toggle_recording(self):
        """切换录音状态"""
        self._recording = not self._recording
        if self._recording:
            self._reset_utterance()  # 恢复录音时从干净缓冲起新句，不混入暂停前的残留
            self._record_btn.config(text=GUI_CFG.text['stop'], bg="#f44336")
            self._status_label.config(text=GUI_CFG.text['recording'])
            log("[llm-talk] 开始录音")
        else:
            self._record_btn.config(text=GUI_CFG.text['start'], bg="#4CAF50")
            self._status_label.config(text=GUI_CFG.text['paused'])
            log("[llm-talk] 录音已暂停")
            # flush 交给主循环 else 分支做（先把队列尾块收进缓冲再发，见 run()）

    # ── 12-23 切句与串行处理：满 2s 静音切一句，切好的句进队列，单 worker 串行处理 ──
    def _reset_utterance(self):
        """清空当前句的缓冲状态（切句后、恢复录音时调用）"""
        self._utt = []
        self._speech_blocks = 0
        self._silence_blocks = 0

    def _feed(self, block):
        """主循环每拿到一块音频调一次：VAD 计数、进当前句缓冲；
        人声够 + 尾部静音够就切句进处理队列。句前静音直接丢弃不进缓冲。"""
        speech = self.is_speech(block)
        # 句前静音：还没开始说话就不缓冲，避免缓冲被前导静音拖长
        if not self._utt and not speech:
            return
        self._utt.append(block)
        if speech:
            self._speech_blocks += 1
            self._silence_blocks = 0
        else:
            self._silence_blocks += 1
        # 12-23 单句硬上限：太长（60s）就强制切，防一直说不停把单句撑到无限长
        if len(self._utt) >= AUDIO_CFG.max_utterance_blocks:
            self._cut_utterance(force=True)
        # 距最后一个说话块满静音（SILENCE_BLOCKS 块）且句内人声够（MIN_SPEECH_BLOCKS 块）→ 切句
        elif self._speech_blocks >= AUDIO_CFG.min_speech_blocks and self._silence_blocks >= AUDIO_CFG.silence_blocks:
            self._cut_utterance(tail_blocks=AUDIO_CFG.tail_keep_blocks)
        # 12-23 静音够但人声不够（太短不算一句）→ 丢缓冲，防缓冲被纯静音拖到无限长
        elif self._silence_blocks >= AUDIO_CFG.silence_blocks and self._speech_blocks < AUDIO_CFG.min_speech_blocks:
            self._reset_utterance()

    def _cut_utterance(self, tail_blocks=0, force=False):
        """切当前句：人声不够就只清缓冲不发；force=True（暂停 flush）全带走，
        否则裁掉多余尾部静音只留 tail_blocks 块。切好的句进 _pending 队列。
        返回是否切了一句。"""
        if not self._utt or self._speech_blocks < AUDIO_CFG.min_speech_blocks:
            self._reset_utterance()
            return False
        if force:
            segs = list(self._utt)  # 暂停 flush：全带走，不等静音满
        else:
            end = max(1, len(self._utt) - tail_blocks)
            segs = self._utt[:end]  # 裁掉多余尾部静音
        self._reset_utterance()
        self._pending.put_nowait(segs)
        log(f"[llm-talk] 切句入队：{len(segs)} 块", console=False)
        return True

    async def _process_worker(self):
        """唯一的转写/过滤/发桥 worker：串行消费 _pending 里切好的句子，
        不再用单标志控制并发——一句处理完才处理下一句，顺序不乱。"""
        while True:
            segments = await self._pending.get()
            try:
                await self._process_utterance(segments)
            except Exception as e:
                log(f"[llm-talk] 处理句子异常：{e}")
            finally:
                self._pending.task_done()

    async def _process_utterance(self, segments):
        """处理一句：转写 → 退出指令判定 → 中间 LLM 过滤总结 → 发桥。"""
        text = await self.transcribe(segments)
        # 空转写：不发桥，只记一行跳过
        if not text:
            log(f"[llm-talk] 空转写，跳过（{len(segments)} 块）", console=False)
            return
        if is_exit_command(text):
            log(f"[llm-talk] 收到退出指令\"{EXIT_COMMAND}\"，退出语音模式")
            # 退出信号：主循环检测到这个标志就 break
            self._exit_signal = True
            return
        log(f"[llm-talk] 用户说：{text}", console=False)
        # 中间 LLM 过滤：useful=false 丢弃，true 只送 summary 给桥
        # 注意：过滤器只处理用户语音内容的总结，不处理 prompt 提示部分
        useful, summary, reason = await filter_transcript(text)
        if not useful:
            log(f"[llm-talk] 过滤判无有效信息，丢弃（理由：{reason}）", console=False)
            return
        # 12-23 改方向：voice prompt 当消息发给助手，格式是提示性内容+「语音用户说什么」
        # 12-23 加停止生成：切好句子后先发停止信号，再发达写内容
        # 提示部分保持完整（不被 LLM 过滤器简化），只有用户语音内容被总结
        prompt = load_voice_prompt()
        # 先发停止信号（action='stop'），让当前会话停止生成
        await asyncio.to_thread(send_to_home, None, action='stop')
        # 再发达写内容（action='say'），prompt 完整 + 用户语音总结
        message = f"{prompt}\n\n[语音] 用户说：{summary}"
        await asyncio.to_thread(send_to_home, message, action='say')

    # ── ASR 服务生命周期（启动探测拉起，退出关掉）──
    async def ensure_asr(self):
        """启动前探 52000：没活就自动拉起 speech serve，等到能服务为止。
        返回我们拉起的 Popen 句柄；本来就在跑则绑定它（记 pid，退出时一起杀）。
        设置里关了 ASR（LT_ASR_ENABLED=0）就跳过，不拉起也不绑定。"""
        if not ASR_ENABLED:
            log("[llm-talk] 设置里关了 ASR，跳过 ASR 服务（转写不可用）")
            return None
        if is_asr_alive():
            bound = find_pid_by_port(ASR_CFG.port)
            log(f"[llm-talk] ASR 服务已在跑（{ASR_CFG.port}，pid={bound}），绑定它，退出时一起杀")
            self._asr_bound_pid = bound
            return None
        log(f"[llm-talk] ASR 服务没跑，自动拉起 speech serve qwen3-asr-0.6b --port {ASR_CFG.port}")
        self._status_label.config(text=GUI_CFG.text['asr_starting'])
        self._root.update()
        try:
            proc = launch_asr()
        except Exception as e:
            log(f"[llm-talk] 拉起 ASR 服务失败: {e}，语音环继续但转写不可用")
            self._status_label.config(text=GUI_CFG.text['status'])
            return None
        # 等它就绪：模型加载要几秒到几十秒，轮询探测，最多等 60 秒
        for _ in range(60):
            await asyncio.sleep(1)
            self._root.update()  # 等待期间保持 GUI 响应
            if is_asr_alive():
                log(f"[llm-talk] ASR 服务就绪（pid={proc.pid}）")
                self._status_label.config(text=GUI_CFG.text['status'])
                return proc
        log(f"[llm-talk] ASR 服务拉起超时（pid={proc.pid}），语音环继续但转写可能失败")
        self._status_label.config(text=GUI_CFG.text['status'])
        return proc

    def stop_asr(self):
        """语音环退出时把 ASR 进程一起杀掉：我们拉起的直接 terminate；
        绑定来的外部进程（本来就在跑）用 taskkill 按 pid 杀。"""
        if not ASR_ENABLED:
            return
        if self._asr_proc is not None:
            try:
                self._asr_proc.terminate()
                log(f"[llm-talk] ASR 服务已关闭（pid={self._asr_proc.pid}）")
            except Exception as e:
                log(f"[llm-talk] 关闭 ASR 服务失败: {e}")
            self._asr_proc = None
        elif self._asr_bound_pid:
            try:
                subprocess.run(
                    ['taskkill', '/PID', str(self._asr_bound_pid), '/T', '/F'],
                    capture_output=True, timeout=10,
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
                )
                log(f"[llm-talk] 绑定的 ASR 服务已关闭（pid={self._asr_bound_pid}）")
            except Exception as e:
                log(f"[llm-talk] 关闭绑定 ASR 服务失败: {e}")
            self._asr_bound_pid = None

    async def asr_watchdog(self):
        """12-23 ASR 自动重启：语音环跑着的时候 ASR 被关了（比如设置页手动关），
        2 秒内发现就把 speech serve 拉回来，转写不断。拉起失败下一轮再试。"""
        if not ASR_ENABLED:
            return
        while not self._exit_signal:
            await asyncio.sleep(2)
            if self._exit_signal:
                break
            if is_asr_alive():
                continue
            log("[llm-talk] ASR 服务没在跑（可能被手动关了），自动拉回")
            try:
                proc = launch_asr()
            except Exception as e:
                log(f"[llm-talk] 拉回 ASR 失败: {e}，2 秒后重试")
                continue
            # 等它就绪：模型加载要几秒到几十秒，轮询探测，最多 60 秒
            for _ in range(60):
                await asyncio.sleep(1)
                if self._exit_signal:
                    return
                if is_asr_alive():
                    log(f"[llm-talk] ASR 服务已拉回（pid={proc.pid}）")
                    self._asr_proc = proc  # 退出时跟着杀
                    break
            else:
                log("[llm-talk] 拉回 ASR 超时，下一轮再试")
                self._asr_proc = proc

    # ── 收音环：sounddevice 回调把音频块塞进队列 ──
    def audio_callback(self, indata, frames, time, status):
        if status:
            log(f"[llm-talk] 音频流状态: {status}")
        # 只在录音状态下把音频塞进队列
        if self._recording:
            self.audio_queue.put(indata.copy())

    # ── VAD 环：能量检测判是不是说话 ──
    def is_speech(self, audio_block) -> bool:
        rms = np.sqrt(np.mean(audio_block ** 2))
        return rms > AUDIO_CFG.vad_threshold

    # ── STT 环：把切好的句子拼成 wav，HTTP 调 qwen3-asr 服务转写 ──
    async def transcribe(self, audio_segments) -> str:
        wav_bytes = segments_to_wav(audio_segments)
        # 阻塞 HTTP 放线程里跑，别卡事件循环——卡了 TTS 播放任务就排队延迟，
        # 用户听到的是上一句的回复迟到出声
        def _post():
            r = httpx.post(
                ASR_CFG.url,
                files={'file': ('utterance.wav', wav_bytes, 'audio/wav')},
                data={'language': ASR_CFG.language, 'prompt': ASR_CFG.prompt},
                timeout=30,
            )
            r.raise_for_status()
            return r.json().get('text', '')

        return (await asyncio.to_thread(_post)).strip()

    # ── 主循环：收音→VAD 切句→STT→退出判定→过滤→发桥去当前会话 ──
    async def run(self):
        # 设置 GUI 窗口
        self.setup_gui()

        # 12-23 父进程看门狗：DSH 怎么退（优雅/强杀/崩溃）语音环都跟着收工
        self._start_parent_watchdog()

        # 12-23 串行处理：切好的句进 _pending，单个 worker 串行消费（转写→过滤→发桥）
        self._pending = asyncio.Queue()
        self._worker = asyncio.create_task(self._process_worker())

        # ASR 服务生命周期：启动前先探测，没活就拉起来
        self._asr_proc = await self.ensure_asr()

        # 12-23 ASR 自动重启：跑着的时候被关了 2 秒内拉回来
        if ASR_ENABLED:
            asyncio.create_task(self.asr_watchdog())

        stream = sd.InputStream(
            samplerate=AUDIO_CFG.sample_rate,
            channels=AUDIO_CFG.channels,
            blocksize=int(AUDIO_CFG.sample_rate * AUDIO_CFG.block_seconds),  # 0.1s 一块，切句块数换算才确定
            callback=self.audio_callback,
        )
        log(f"[llm-talk] 连续语音模式启动（F9 切录音，F10 退出）")

        with stream:
            while True:
                try:
                    # 处理 GUI 事件（非阻塞）
                    self._root.update()

                    # 全局热键事件：热键线程塞队列，主线程取出来执行（跨线程安全）
                    while True:
                        try:
                            ev = self._hotkey_queue.get_nowait()
                        except queue.Empty:
                            break
                        if ev == 'toggle':
                            self.toggle_recording()
                        elif ev == 'exit':
                            self.exit_app()

                    # 检查退出信号（任何状态都能退：录音中/暂停都行）
                    if self._exit_signal:
                        log("[llm-talk] 检测到退出信号，结束语音环")
                        break

                    if self._recording:
                        # 12-23 非阻塞取块：不再阻塞等 1s，没块就小睡让出事件循环
                        try:
                            block = self.audio_queue.get_nowait()
                        except queue.Empty:
                            block = None
                        if block is not None:
                            self._feed(block)
                        else:
                            await asyncio.sleep(0.02)
                    else:
                        # 暂停时：先把队列里没处理的块收进缓冲（F9 关掉时最后一两块还在队列里），
                        # 再 flush——「录完马上停也可发送」，不等静音满 2 秒
                        while not self.audio_queue.empty():
                            block = self.audio_queue.get_nowait()
                            self._feed(block)
                        if self._utt:
                            self._cut_utterance(force=True)
                        await asyncio.sleep(0.05)

                except queue.Empty:
                    pass

                # 让出事件循环，让后台 worker 有机会跑
                await asyncio.sleep(0)

        log("[llm-talk] 语音环结束")
        # 12-23 退出清理前显式停 worker：cancel 串行处理任务并等它收尾
        if self._worker is not None:
            self._worker.cancel()
            try:
                await self._worker
            except asyncio.CancelledError:
                pass
        self.stop_asr()  # 退出时关掉我们自己拉起的 ASR
        self._root.destroy()


# ══════════════════════════════════════════════════════════════
# 5. 入口
# ══════════════════════════════════════════════════════════════


def main():
    loop = VoiceLoop()
    try:
        asyncio.run(loop.run())
    except KeyboardInterrupt:
        log("退了…")
        _log_file.close()


if __name__ == "__main__":
    main()
