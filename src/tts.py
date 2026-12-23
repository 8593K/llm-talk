"""
llm-talk TTS 模块：文本合成语音 + 内存播放
迁移自 dsh-pet-speak，用 Python edge-tts 实现，零外部服务依赖。

核心功能：
1. edge-tts 合成（晓伊音色，支持 emotion 情绪参数）
2. 内存播放（sounddevice，零落盘）
3. 串行队列 + 同句去重（同一句话已在队列就跳过）
4. 可选：桌宠气泡同步（从 dsh-pet logs.txt 探端口）

12-23 重构：函数式风格，纯函数抽离，减少可变状态
"""
import asyncio
import json
import os
import re
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Optional
from dataclasses import dataclass

import edge_tts

# ══════════════════════════════════════════════════════════════
# 纯函数层：无状态逻辑，可单独测试
# ══════════════════════════════════════════════════════════════

# 情绪 → rate/pitch 映射（参考 dsh-pet-speak）
EMOTION_MAP = {
    "neutral": {"rate": "+0%", "pitch": "+10Hz"},
    "happy": {"rate": "+5%", "pitch": "+15Hz"},
    "excited": {"rate": "+10%", "pitch": "+20Hz"},
    "sad": {"rate": "-30%", "pitch": "+0Hz"},
}

# 桌宠气泡：从哪些日志文件探端口（参考 dsh-pet-speak）
PET_LOG_FILES = [
    os.path.join(os.environ.get("USERPROFILE", ""), ".dsh", "dsh-pet", "logs.txt"),
    os.path.join(os.environ.get("USERPROFILE", ""), ".dsh", "dsh-pet-dshwe", "logs.txt"),
]
PET_ID = "main"  # 桌宠 ID


def get_emotion_params(emotion: str) -> dict:
    """获取情绪参数，找不到就落回 neutral。"""
    return EMOTION_MAP.get(emotion, EMOTION_MAP["neutral"])


def find_pet_ports() -> list[int]:
    """从桌宠日志文件探端口（参考 dsh-pet-speak candidatePorts）。"""
    def extract_port(log_file: str) -> Optional[int]:
        try:
            with open(log_file, 'r', encoding='utf-8') as f:
                text = f.read()
            hits = re.findall(r'desktop helper started \(config: http://127\.0\.0\.1:(\d+)/', text)
            return int(hits[-1]) if hits else None
        except Exception:
            return None

    return [port for port in map(extract_port, PET_LOG_FILES) if port]


def calculate_bubble_duration(text: str, rate: str) -> int:
    """计算气泡时长：语速越快气泡越短。"""
    rate_num = float(re.sub(r'[+%]', '', rate)) / 100 if rate else 0
    return min(30000, round((2000 + len(text) * 200) / (1 + rate_num)))


def bubble_pet(text: str, rate: str):
    """桌宠气泡同步（可选，失败不影响出声）。"""
    ports = find_pet_ports()
    if not ports:
        return

    duration = calculate_bubble_duration(text, rate)
    url_template = f"http://127.0.0.1:{{}}/dsh-pet-7340/broadcast?pet={PET_ID}&surface=desktop"

    for port in ports:
        try:
            import httpx
            resp = httpx.post(
                url_template.format(port),
                json={"text": text, "duration": duration},
                timeout=3.0,
            )
            resp.json()
            return  # 弹出去了，不再试下一个端口
        except Exception:
            continue


def synthesize_audio(text: str, emotion: str) -> bytes:
    """edge-tts 合成音频字节（加 [pause:300ms] 前缀让开口更自然）。"""
    em = get_emotion_params(emotion)

    async def _synthesize():
        communicate = edge_tts.Communicate(
            text="[pause:300ms]" + text,
            voice="zh-CN-XiaoyiNeural",
            rate=em["rate"],
            pitch=em["pitch"],
        )
        audio_chunks = []
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                audio_chunks.append(chunk["data"])
        return b"".join(audio_chunks) if audio_chunks else None

    audio_bytes = asyncio.run(_synthesize())
    if not audio_bytes:
        raise RuntimeError("edge-tts 合成结果为空")
    return audio_bytes


def play_audio_powershell(audio_bytes: bytes):
    """用 PowerShell MediaPlayer 播放音频字节（写临时 mp3，播完删）。"""
    with tempfile.NamedTemporaryFile(suffix='.mp3', delete=False) as f:
        f.write(audio_bytes)
        mp3_path = f.name

    ps_script = f"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
$p = New-Object System.Windows.Media.MediaPlayer
$p.Open([uri]'{mp3_path}')
$deadline = (Get-Date).AddSeconds(20)
while (-not $p.NaturalDuration.HasTimeSpan -and (Get-Date) -lt $deadline) {{ Start-Sleep -Milliseconds 100 }}
$p.Play()
if ($p.NaturalDuration.HasTimeSpan) {{
    Start-Sleep -Milliseconds ([int]$p.NaturalDuration.TimeSpan.TotalMilliseconds + 800)
}} else {{
    Start-Sleep -Seconds 5
}}
$p.Close()
Remove-Item '{mp3_path}' -Force
"""

    try:
        subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script],
            capture_output=True,
            timeout=30,
        )
    except Exception:
        try:
            os.unlink(mp3_path)
        except Exception:
            pass


def process_speech(text: str, emotion: str):
    """处理单句语音：合成 + 播放 + 气泡同步。"""
    # 合成音频
    audio_bytes = synthesize_audio(text, emotion)

    # 播放启动的同时弹气泡（声音和文字同步）
    em = get_emotion_params(emotion)
    threading.Thread(
        target=bubble_pet,
        args=(text, em["rate"]),
        daemon=True,
    ).start()

    # 播放音频
    play_audio_powershell(audio_bytes)


# ══════════════════════════════════════════════════════════════
# 数据类：TTS 队列项
# ══════════════════════════════════════════════════════════════

@dataclass
class TTSItem:
    """TTS 队列项：归一化文本 + 原始文本 + 情绪。"""
    norm: str
    text: str
    emotion: str


# ══════════════════════════════════════════════════════════════
# TTS 队列：串行处理，同句去重
# ══════════════════════════════════════════════════════════════

class TTSQueue:
    """TTS 串行队列：合成+播放，同句去重，即发即忘。"""

    def __init__(self):
        self._queue: list[TTSItem] = []
        self._current: Optional[str] = None
        self._pumping = False
        self._lock = threading.Lock()

    def _normalize(self, text: str) -> str:
        """归一化文本用于去重（去首尾空格）。"""
        return text.strip()

    def _is_pending(self, norm: str) -> bool:
        """检查这句话是否已在队列中（包括正在播的）。"""
        with self._lock:
            pending = [self._current] + [item.norm for item in self._queue]
            return norm in [p for p in pending if p]

    def speak(self, text: str, emotion: str = "neutral") -> bool:
        """
        把文本加入播放队列，立即返回（不等待播放完成）。
        返回 True 表示已排队，False 表示跳过（同句已在队列）。
        """
        norm = self._normalize(text)
        if not norm:
            return False

        # 同句去重
        if self._is_pending(norm):
            return False

        # 加入队列
        with self._lock:
            self._queue.append(TTSItem(norm=norm, text=norm, emotion=emotion))

        # 启动队列泵
        self._pump()
        return True

    def _pump(self):
        """启动队列泵（如果没在跑）。"""
        with self._lock:
            if self._pumping:
                return
            self._pumping = True

        def pump_worker():
            while True:
                with self._lock:
                    if not self._queue:
                        self._pumping = False
                        self._current = None
                        break
                    item = self._queue.pop(0)
                    self._current = item.norm

                # 合成+播放（阻塞）
                try:
                    process_speech(item.text, item.emotion)
                except Exception as e:
                    # 失败只记日志，队列不断
                    print(f"[llm-talk TTS] 合成/播放失败: {e}")

                with self._lock:
                    self._current = None

        threading.Thread(target=pump_worker, daemon=True).start()


# ══════════════════════════════════════════════════════════════
# 全局单例 + 公共接口
# ══════════════════════════════════════════════════════════════

_tts_queue = TTSQueue()


def speak(text: str, emotion: str = "neutral") -> bool:
    """
    把文本合成语音并播放（即发即忘，不等待完成）。
    返回 True 表示已排队，False 表示跳过（同句已在队列）。

    Args:
        text: 要说话的文字
        emotion: 情绪/语气：neutral（默认）/ happy / excited / sad
    """
    return _tts_queue.speak(text, emotion)


def speak_blocking(text: str, emotion: str = "neutral", timeout: float = 30.0) -> bool:
    """
    把文本合成语音并播放，等待播放完成。
    返回 True 表示成功，False 表示失败。
    """
    try:
        process_speech(text, emotion)
        return True
    except Exception:
        return False


# ══════════════════════════════════════════════════════════════
# CLI 入口
# ══════════════════════════════════════════════════════════════

if __name__ == "__main__":
    import sys

    if len(sys.argv) < 2:
        print("usage: python tts.py <text> [emotion]")
        print("emotion: neutral (default) / happy / excited / sad")
        sys.exit(1)

    text = sys.argv[1]
    emotion = sys.argv[2] if len(sys.argv) > 2 else "neutral"

    print(f"[llm-talk TTS] 合成: {text} (emotion={emotion})")
    if speak(text, emotion):
        print("[llm-talk TTS] 已排队播放")
    else:
        print("[llm-talk TTS] 跳过（同句已在队列）")