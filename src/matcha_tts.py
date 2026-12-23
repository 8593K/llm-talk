#!/usr/bin/env python3
r"""
Matcha-TTS 本地合成（llm-talk 插件）

用 sherpa-onnx + matcha-icefall-zh-baker 把文本合成成 WAV，字节写 stdout。
index.js 的 synthMatcha 直接拿 stdout 字节走播放链路（MediaPlayer 按内容识别格式）。

用法:
  python matcha_tts.py "要合成的文本"
  python matcha_tts.py "文本" --model-dir D:\path\to\models\matcha --speed 1.0

模型目录默认: src/../models/matcha/
需要文件: model-steps-3.onnx, vocos-22khz-univ.onnx, lexicon.txt, tokens.txt
可选文件（有就用来做文本正则）: phone.fst, date.fst, number.fst
"""
import argparse
import io
import os
import sys
import wave

import numpy as np
import sherpa_onnx

DEFAULT_MODEL_DIR = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), '..', 'models', 'matcha'
)


def synthesize(text, model_dir, speed=1.0, num_threads=4):
    """合成文本，返回 WAV 字节（16-bit PCM 单声道）。"""
    acoustic_model = os.path.join(model_dir, 'model-steps-3.onnx')
    vocoder = os.path.join(model_dir, 'vocos-22khz-univ.onnx')
    lexicon = os.path.join(model_dir, 'lexicon.txt')
    tokens = os.path.join(model_dir, 'tokens.txt')

    for p in (acoustic_model, vocoder, lexicon, tokens):
        if not os.path.isfile(p):
            raise FileNotFoundError(f'模型文件缺失: {p}')

    # rule fsts 可选：有就带上（数字/日期/电话读法更自然）
    fst_files = [
        os.path.join(model_dir, f)
        for f in ('phone.fst', 'date.fst', 'number.fst')
    ]
    rule_fsts = ','.join(f for f in fst_files if os.path.isfile(f))

    tts_config = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(
            matcha=sherpa_onnx.OfflineTtsMatchaModelConfig(
                acoustic_model=acoustic_model,
                vocoder=vocoder,
                lexicon=lexicon,
                tokens=tokens,
            ),
            provider='cpu',
            num_threads=num_threads,
        ),
        rule_fsts=rule_fsts,
        max_num_sentences=1,
    )
    if not tts_config.validate():
        raise ValueError('sherpa-onnx 配置校验失败，请检查模型文件')

    tts = sherpa_onnx.OfflineTts(tts_config)
    gen_config = sherpa_onnx.GenerationConfig()
    gen_config.speed = speed
    gen_config.silence_scale = 0.2
    audio = tts.generate(text, gen_config)

    if len(audio.samples) == 0:
        raise RuntimeError('合成结果为空，请检查文本和模型')

    # float32 → int16 PCM
    pcm = (
        np.clip(np.asarray(audio.samples, dtype=np.float32), -1.0, 1.0) * 32767
    ).astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(audio.sample_rate)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


def main():
    parser = argparse.ArgumentParser(description='Matcha-TTS 本地合成（llm-talk）')
    parser.add_argument('text', help='要合成的文本')
    parser.add_argument('--model-dir', default=DEFAULT_MODEL_DIR, help='模型目录')
    parser.add_argument('--speed', type=float, default=1.0, help='语速（大=快）')
    parser.add_argument('--num-threads', type=int, default=4, help='推理线程数')
    args = parser.parse_args()

    sys.stdout.buffer.write(
        synthesize(args.text, args.model_dir, args.speed, args.num_threads)
    )


if __name__ == '__main__':
    main()