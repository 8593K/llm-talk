/**
 * edge-tts 协议客户端（精简版）：原生 WebSocket 直连微软 Edge 朗读服务，零 API 成本。
 * 从 dsh-pet-speak 迁移，只留跑起来的核心：
 * WebSocket 直连 + DRM 令牌（Sec-MS-GEC）+ SSML 生成 + MP3 合成。
 *
 * @module llm-talk/edge-tts
 */
import { randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { edgeTokenV2 } from './edge-drm-v2.js';

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const WS_BASE = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const SEC_MS_GEC_VERSION = '2-143.0.3650.75';
const WIN_EPOCH_SECONDS = 11644473600;
const WSS_HEADERS = {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-WebSocket-Version': '13',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
};

/** 本地生成 Sec-MS-GEC v2 令牌（对齐 edge-tts 7.3.1）。 */
export function generateSecMsGec(nowSeconds = Date.now() / 1000) {
    let ticks = Math.floor(nowSeconds) + WIN_EPOCH_SECONDS;
    ticks -= ticks % 300;
    const windowsTicks = ticks * 10000000;
    const raw = String(windowsTicks) + TRUSTED_CLIENT_TOKEN;
    return edgeTokenV2(raw);
}

/** 去除 XML 1.0 非法控制字符（保留 \t \n \r）。 */
function stripIllegalXmlChars(text) {
    return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

/** XML 文本转义。 */
function escapeXml(text) {
    return stripIllegalXmlChars(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/** XML 属性转义（同时转义单双引号）。 */
function escapeXmlAttr(value) {
    return escapeXml(value)
        .replace(/'/g, '&apos;')
        .replace(/"/g, '&quot;');
}

/** 生成 SSML。voice 默认晓伊（zh-CN-XiaoyiNeural）。 */
export function buildSsml(options) {
    const voice = options.voice || 'zh-CN-XiaoyiNeural';
    const lang = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?(?:-[A-Z]{2})?/.exec(voice)?.[0] ?? 'zh-CN';
    return "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='"
        + escapeXmlAttr(lang)
        + "'><voice name='"
        + escapeXmlAttr(voice)
        + "'><prosody pitch='"
        + escapeXmlAttr(options.pitch || '+0Hz')
        + "' rate='"
        + escapeXmlAttr(options.rate || '+0%')
        + "' volume='+0%'>"
        + escapeXml(options.text)
        + '</prosody></voice></speak>';
}

// ---------- 行内停顿 [pause:300ms]：拆段合成 + 静音帧拼接 ----------
// 微软免费 Edge ReadAloud 端点会用 WS 1007 拒绝 <break> 标签，
// 所以停顿不走 SSML，走「文本分段各自合成、段间插静音 MP3 帧、最后拼接」。

/** 把文本按 [pause:xxx] 拆成 text/pause 片段；xxx 支持 300ms / 0.3s 两种写法。 */
export function splitInlinePauses(text) {
    if (typeof text !== 'string' || text === '') return [];
    const re = /\[pause:\s*(\d+(?:\.\d+)?)\s*(ms|s)\s*\]/gi;
    const pieces = [];
    let lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
        if (match.index > lastIndex) {
            const part = text.slice(lastIndex, match.index).trim();
            if (part !== '') pieces.push({ kind: 'text', text: part });
        }
        const ms = match[2].toLowerCase() === 's' ? parseFloat(match[1]) * 1000 : parseFloat(match[1]);
        pieces.push({ kind: 'pause', durationMs: Math.min(10000, ms) });
        lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
        const part = text.slice(lastIndex).trim();
        if (part !== '') pieces.push({ kind: 'text', text: part });
    }
    return pieces;
}

// 24000Hz 单声道 48kbps 静音帧规格（对齐 OUTPUT_FORMAT 的 audio-24khz）：
// 每帧 144 字节、24ms，帧头重复铺满即静音。
const SILENCE_SPEC = { header: [0xff, 0xf3, 0x64, 0xc0], frameSize: 144, frameDurationMs: (576 * 1000) / 24000 };

/** 生成匹配 24kHz 规格的合法静音 MP3。 */
export function createSilenceMp3(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return Buffer.alloc(0);
    const frames = Math.max(1, Math.round(durationMs / SILENCE_SPEC.frameDurationMs));
    const out = Buffer.alloc(frames * SILENCE_SPEC.frameSize);
    for (let i = 0; i < frames; i++) {
        const offset = i * SILENCE_SPEC.frameSize;
        out[offset] = SILENCE_SPEC.header[0];
        out[offset + 1] = SILENCE_SPEC.header[1];
        out[offset + 2] = SILENCE_SPEC.header[2];
        out[offset + 3] = SILENCE_SPEC.header[3];
    }
    return out;
}

/** 剥掉 MP3 开头的 ID3v2 标签（拼接前归一化，避免标签卡在流中间）。 */
function stripId3v2(mp3) {
    if (mp3.length < 10) return mp3;
    if (mp3[0] !== 0x49 || mp3[1] !== 0x44 || mp3[2] !== 0x33) return mp3; // 'ID3'
    if (mp3[3] === 0xff || mp3[4] === 0xff) return mp3;
    if ((mp3[6] & 0x80) !== 0 || (mp3[7] & 0x80) !== 0 || (mp3[8] & 0x80) !== 0 || (mp3[9] & 0x80) !== 0) return mp3;
    const tagSize = ((mp3[6] & 0x7f) << 21) | ((mp3[7] & 0x7f) << 14) | ((mp3[8] & 0x7f) << 7) | (mp3[9] & 0x7f);
    return mp3.subarray(10 + tagSize);
}

/** 拼接多段 MP3（各段先剥 ID3v2 头）。 */
export function concatMp3Buffers(buffers) {
    const nonEmpty = buffers.filter((buf) => buf.length > 0);
    if (nonEmpty.length === 0) return Buffer.alloc(0);
    if (nonEmpty.length === 1) return nonEmpty[0];
    return Buffer.concat(nonEmpty.map(stripId3v2));
}

/** 生成带时间戳与路径的协议消息头。 */
function protocolHeader(path, extra) {
    const lines = ['X-Timestamp:' + new Date().toISOString()];
    for (const [key, value] of Object.entries(extra))
        lines.push(key + ':' + value);
    lines.push('Path:' + path);
    return lines.join('\r\n') + '\r\n\r\n';
}

/** 合成单段文本，返回 MP3 字节（一次 WebSocket 连接）。 */
async function synthOnce(text, options, timeoutMs = 30000) {
    const token = generateSecMsGec();
    const url = WS_BASE
        + '?TrustedClientToken=' + TRUSTED_CLIENT_TOKEN
        + '&ConnectionId=' + randomUUID().replace(/-/g, '')
        + '&Sec-MS-GEC=' + token
        + '&Sec-MS-GEC-Version=' + SEC_MS_GEC_VERSION;
    const headers = { ...WSS_HEADERS, Cookie: 'muid=' + randomBytes(16).toString('hex').toUpperCase() + ';' };

    const ws = new WebSocket(url, { headers });
    const chunks = [];
    let done = false;

    await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { ws.close(); } catch { /* 忽略 */ }
            if (err) reject(err); else resolve();
        };
        const timer = setTimeout(
            () => finish(new Error('语音合成超时（' + timeoutMs + ' 毫秒无完整音频），请重试或检查网络。')),
            timeoutMs
        );

        ws.on('open', () => {
            const config = protocolHeader('speech.config', { 'Content-Type': 'application/json; charset=utf-8' })
                + JSON.stringify({
                    context: {
                        synthesis: {
                            audio: {
                                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                                outputFormat: OUTPUT_FORMAT,
                            },
                        },
                    },
                });
            const ssml = protocolHeader('ssml', { 'Content-Type': 'application/ssml+xml', 'X-RequestId': randomUUID() })
                + buildSsml({ ...options, text });
            ws.send(config);
            ws.send(ssml);
        });

        ws.on('message', (data) => {
            const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
            const startsWithX = buffer.length >= 2 && buffer[0] === 0x58 && buffer[1] === 0x2d; // "X-"
            let header, content;
            if (startsWithX) {
                const sep = buffer.indexOf('\r\n\r\n');
                if (sep < 0) return;
                header = buffer.subarray(0, sep).toString('utf8');
                content = buffer.subarray(sep + 4);
            } else {
                if (buffer.length <= 2) return;
                const headerLength = buffer.readUInt16BE(0);
                if (buffer.length <= 2 + headerLength) return;
                header = buffer.subarray(2, 2 + headerLength).toString('utf8');
                content = buffer.subarray(2 + headerLength);
            }
            if (header.includes('Path:turn.end')) {
                if (chunks.length === 0) {
                    finish(new Error('合成结束但没有收到音频数据（服务端可能拒绝了请求）。'));
                } else if (!done) {
                    done = true;
                    finish();
                }
                return;
            }
            if (/(?:^|\r?\n)Path:audio(?:\r?\n|$)/.test(header)) {
                chunks.push(content);
            }
        });

        ws.on('error', (err) => finish(new Error('edge-tts WebSocket 连接失败：' + (err?.message || String(err)))));
        ws.on('close', (code) => {
            if (!done) {
                finish(new Error('edge-tts 连接在收到完整音频前关闭（未收到 turn.end，WS ' + code + '）。'));
            }
        });
    });

    const audio = Buffer.concat(chunks);
    if (audio.length === 0) throw new Error('合成结果为空。');
    return audio;
}

/**
 * 合成语音，返回 MP3 字节。
 * 文本里的 [pause:300ms] 会拆段：各文本段单独合成，段间插静音 MP3 帧再拼接。
 * @param {{ text: string, voice?: string, rate?: string, pitch?: string }} options
 * @param {number} timeoutMs 超时毫秒，默认 30000
 * @throws 文本为空/超长 / 连接失败 / 超时 / 无音频数据时抛中文错误。
 */
export async function synthesizeSpeech(options, timeoutMs = 30000) {
    const text = (options.text || '').trim();
    if (text === '') throw new Error('要合成的文本为空。');
    if (text.length > 5000) throw new Error('文本过长（超过 5000 字符），请分段合成。');

    const pieces = splitInlinePauses(text);
    if (!pieces.some((p) => p.kind === 'pause')) {
        return synthOnce(text, options, timeoutMs);
    }
    // 有停顿：文本段各自合成，pause 段换成静音帧，最后拼接
    const buffers = [];
    for (const piece of pieces) {
        buffers.push(
            piece.kind === 'text'
                ? await synthOnce(piece.text, options, timeoutMs)
                : createSilenceMp3(piece.durationMs)
        );
    }
    return concatMp3Buffers(buffers);
}