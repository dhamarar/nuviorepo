import CryptoJS from 'crypto-js';
import { SUBTITLE_HEADERS } from './constants.js';
import { normalizeSubtitleUrl } from './utils.js';

export { normalizeSubtitleUrl };

/**
 * Encrypted subtitle decryption and delivery helper for Kisskh.
 *
 * Kisskh runs inside Nuvio's embedded QuickJS plugin sandbox (no Node built-ins,
 * no local HTTP server, no filesystem write access, no timers, and TextDecoder /
 * TextEncoder are empty stubs). Decrypted subtitles are therefore returned as
 * RFC 2397 `data:` URIs with a bounded in-memory LRU cache so they work with
 * both primary and backup/third-party streams without an external proxy.
 */

export const PLAIN_SUBTITLE_EXTENSIONS = new Set(['srt', 'vtt', 'ass', 'ssa', 'sub']);

export const SUBTITLE_KEY_CONFIG = {
    txt: {
        name: 'txt',
        key: '8056483646328763',
        iv: '6852612370185273'
    },
    txt1: {
        name: 'txt1',
        key: 'AmSmZVcH93UQUezi',
        iv: 'ReBKWW8cqdjPEnF6'
    },
    other: {
        name: 'other',
        key: 'sWODXX04QRTkHdlZ',
        iv: '8pwhapJeC4hrS9hO'
    }
};

let parsedKeysCache = null;

function getParsedKeys() {
    if (!parsedKeysCache) {
        parsedKeysCache = {
            txt: {
                name: SUBTITLE_KEY_CONFIG.txt.name,
                key: CryptoJS.enc.Utf8.parse(SUBTITLE_KEY_CONFIG.txt.key),
                iv: CryptoJS.enc.Utf8.parse(SUBTITLE_KEY_CONFIG.txt.iv)
            },
            txt1: {
                name: SUBTITLE_KEY_CONFIG.txt1.name,
                key: CryptoJS.enc.Utf8.parse(SUBTITLE_KEY_CONFIG.txt1.key),
                iv: CryptoJS.enc.Utf8.parse(SUBTITLE_KEY_CONFIG.txt1.iv)
            },
            other: {
                name: SUBTITLE_KEY_CONFIG.other.name,
                key: CryptoJS.enc.Utf8.parse(SUBTITLE_KEY_CONFIG.other.key),
                iv: CryptoJS.enc.Utf8.parse(SUBTITLE_KEY_CONFIG.other.iv)
            }
        };
    }
    return parsedKeysCache;
}

const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_CHARS.length; i++) {
    BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
}

const DEFAULT_CACHE_MAX_ENTRIES = 25;
const DEFAULT_CACHE_MAX_CHARS = 4 * 1024 * 1024;
const FETCH_CONCURRENCY = 4;

class SubtitleLruCache {
    constructor(maxEntries = DEFAULT_CACHE_MAX_ENTRIES, maxChars = DEFAULT_CACHE_MAX_CHARS) {
        this.maxEntries = maxEntries;
        this.maxChars = maxChars;
        this.map = new Map();
        this.totalChars = 0;
    }

    get(key) {
        if (!this.map.has(key)) return undefined;
        const entry = this.map.get(key);
        this.map.delete(key);
        this.map.set(key, entry);
        return entry.value;
    }

    set(key, value) {
        const size = value && typeof value.dataUri === 'string' ? value.dataUri.length : 0;
        if (size > this.maxChars) return;

        if (this.map.has(key)) {
            const old = this.map.get(key);
            this.totalChars -= old.size;
            this.map.delete(key);
        }

        while (
            this.map.size > 0 &&
            (this.map.size >= this.maxEntries || this.totalChars + size > this.maxChars)
        ) {
            const oldestKey = this.map.keys().next().value;
            const oldest = this.map.get(oldestKey);
            this.totalChars -= oldest.size;
            this.map.delete(oldestKey);
        }

        this.map.set(key, { value, size });
        this.totalChars += size;
    }

    clear() {
        this.map.clear();
        this.totalChars = 0;
    }

    get size() {
        return this.map.size;
    }
}

const subtitleCache = new SubtitleLruCache();

export function clearSubtitleCache() {
    subtitleCache.clear();
}

export function getSubtitleCacheSize() {
    return subtitleCache.size;
}

export function getSubtitleExtension(rawUrl) {
    const normalized = normalizeSubtitleUrl(rawUrl);
    if (!normalized) return '';

    const withoutQuery = normalized.split('#')[0].split('?')[0];

    let path = withoutQuery;
    const schemeIdx = withoutQuery.indexOf('://');
    if (schemeIdx !== -1) {
        const pathStart = withoutQuery.indexOf('/', schemeIdx + 3);
        if (pathStart === -1) return '';
        path = withoutQuery.slice(pathStart);
    }

    const lastSlash = path.lastIndexOf('/');
    const lastSegment = lastSlash === -1 ? path : path.slice(lastSlash + 1);
    if (!lastSegment) return '';

    const lastDot = lastSegment.lastIndexOf('.');
    if (lastDot <= 0 || lastDot === lastSegment.length - 1) return '';

    return lastSegment.slice(lastDot + 1).toLowerCase();
}

export function isEncryptedSubtitleUrl(rawUrl) {
    const ext = getSubtitleExtension(rawUrl);
    return ext !== '' && !PLAIN_SUBTITLE_EXTENSIONS.has(ext);
}

export function getKeyOrderForExtension(ext) {
    const keys = getParsedKeys();
    const cleanExt = String(ext || '').toLowerCase();
    if (cleanExt === 'txt') return [keys.txt, keys.txt1, keys.other];
    if (cleanExt === 'txt1') return [keys.txt1, keys.txt, keys.other];
    return [keys.other, keys.txt1, keys.txt];
}

export function decodeBase64Strict(str) {
    if (typeof str !== 'string') return null;
    if (str.length < 24 || str.length % 4 !== 0) return null;
    if (!BASE64_REGEX.test(str)) return null;

    let pad = 0;
    if (str.endsWith('==')) pad = 2;
    else if (str.endsWith('=')) pad = 1;

    const byteLen = (str.length / 4) * 3 - pad;
    if (byteLen <= 0 || byteLen % 16 !== 0) return null;

    const out = new Uint8Array(byteLen);
    let outIdx = 0;
    for (let i = 0; i < str.length; i += 4) {
        const b0 = str.charCodeAt(i);
        const b1 = str.charCodeAt(i + 1);
        const b2 = str.charCodeAt(i + 2);
        const b3 = str.charCodeAt(i + 3);

        const c0 = b0 < 128 ? BASE64_LOOKUP[b0] : -1;
        const c1 = b1 < 128 ? BASE64_LOOKUP[b1] : -1;
        const c2 = b2 === 61 ? 0 : (b2 < 128 ? BASE64_LOOKUP[b2] : -1);
        const c3 = b3 === 61 ? 0 : (b3 < 128 ? BASE64_LOOKUP[b3] : -1);

        if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;

        const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (outIdx < byteLen) out[outIdx++] = (triple >>> 16) & 0xff;
        if (outIdx < byteLen) out[outIdx++] = (triple >>> 8) & 0xff;
        if (outIdx < byteLen) out[outIdx++] = triple & 0xff;
    }

    return out;
}

/**
 * Strict RFC 3629 UTF-8 decoder (independent of TextDecoder, which is a stub
 * in Nuvio's QuickJS sandbox). Returns null on any invalid byte sequence.
 */
export function decodeUtf8Strict(bytes) {
    if (!bytes || typeof bytes.length !== 'number') return null;

    let out = '';
    let i = 0;
    const len = bytes.length;

    while (i < len) {
        const b0 = bytes[i++];

        if (b0 <= 0x7f) {
            out += String.fromCharCode(b0);
        } else if (b0 >= 0xc2 && b0 <= 0xdf) {
            if (i >= len) return null;
            const b1 = bytes[i++];
            if ((b1 & 0xc0) !== 0x80) return null;
            out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
        } else if (b0 >= 0xe0 && b0 <= 0xef) {
            if (i + 1 >= len) return null;
            const b1 = bytes[i++];
            const b2 = bytes[i++];
            if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return null;
            if (b0 === 0xe0 && b1 < 0xa0) return null; // overlong
            if (b0 === 0xed && b1 > 0x9f) return null; // UTF-16 surrogate
            out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
        } else if (b0 >= 0xf0 && b0 <= 0xf4) {
            if (i + 2 >= len) return null;
            const b1 = bytes[i++];
            const b2 = bytes[i++];
            const b3 = bytes[i++];
            if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return null;
            if (b0 === 0xf0 && b1 < 0x90) return null; // overlong
            if (b0 === 0xf4 && b1 > 0x8f) return null; // > U+10FFFF
            const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
            const offset = cp - 0x10000;
            out += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
        } else {
            return null;
        }
    }

    return out;
}

export function utf8EncodeBytes(str) {
    const input = String(str || '');
    const out = [];
    for (let i = 0; i < input.length; i++) {
        let code = input.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
            const next = input.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
                i++;
            }
        }
        if (code < 0x80) {
            out.push(code);
        } else if (code < 0x800) {
            out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code < 0x10000) {
            out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
        } else {
            out.push(
                0xf0 | (code >> 18),
                0x80 | ((code >> 12) & 0x3f),
                0x80 | ((code >> 6) & 0x3f),
                0x80 | (code & 0x3f)
            );
        }
    }
    return new Uint8Array(out);
}

export function bytesToBase64(bytes) {
    let out = '';
    const len = bytes.length;
    for (let i = 0; i < len; i += 3) {
        const b0 = bytes[i];
        const hasB1 = i + 1 < len;
        const hasB2 = i + 2 < len;
        const b1 = hasB1 ? bytes[i + 1] : 0;
        const b2 = hasB2 ? bytes[i + 2] : 0;

        const triple = (b0 << 16) | (b1 << 8) | b2;
        out += BASE64_CHARS[(triple >>> 18) & 0x3f];
        out += BASE64_CHARS[(triple >>> 12) & 0x3f];
        out += hasB1 ? BASE64_CHARS[(triple >>> 6) & 0x3f] : '=';
        out += hasB2 ? BASE64_CHARS[triple & 0x3f] : '=';
    }
    return out;
}

function bytesToWordArray(bytes) {
    const words = [];
    for (let i = 0; i < bytes.length; i++) {
        words[i >>> 2] |= (bytes[i] & 0xff) << (24 - (i % 4) * 8);
    }
    return CryptoJS.lib.WordArray.create(words, bytes.length);
}

function wordArrayToBytes(wordArray) {
    if (!wordArray || typeof wordArray.sigBytes !== 'number' || wordArray.sigBytes <= 0) {
        return null;
    }
    const words = wordArray.words || [];
    const sigBytes = wordArray.sigBytes;
    const out = new Uint8Array(sigBytes);
    for (let i = 0; i < sigBytes; i++) {
        out[i] = (words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
    }
    return out;
}

function unpadPkcs7Strict(bytes) {
    if (!bytes || bytes.length === 0 || bytes.length % 16 !== 0) return null;
    const padLen = bytes[bytes.length - 1];
    if (padLen < 1 || padLen > 16 || padLen > bytes.length) return null;
    for (let i = bytes.length - padLen; i < bytes.length; i++) {
        if (bytes[i] !== padLen) return null;
    }
    return bytes.subarray(0, bytes.length - padLen);
}

export function isReadableText(text) {
    if (typeof text !== 'string' || text.length === 0) return false;

    if (text.length === 1) {
        const code = text.charCodeAt(0);
        return code >= 32 && code !== 0x7f && code !== 0xfffd;
    }

    let validCount = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 0x7f && code !== 0xfffd)) {
            validCount++;
        }
    }
    return (validCount / text.length) > 0.9;
}

export function isStructureLine(line) {
    const trimmed = String(line).trim();
    if (!trimmed) return true;
    if (trimmed === 'WEBVTT' || trimmed.startsWith('WEBVTT ') || trimmed.startsWith('WEBVTT\t')) return true;
    if (trimmed === 'NOTE' || trimmed.startsWith('NOTE ') || trimmed.startsWith('NOTE\t')) return true;
    if (trimmed.includes('-->')) return true;
    if (/^\d+$/.test(trimmed)) return true;
    return false;
}

export function decryptSubtitleLine(line, keyOrder) {
    if (isStructureLine(line)) return line;

    const candidate = String(line).trim();
    const cipherBytes = decodeBase64Strict(candidate);
    if (!cipherBytes) return line;

    const cipherParams = CryptoJS.lib.CipherParams.create({
        ciphertext: bytesToWordArray(cipherBytes)
    });

    for (let i = 0; i < keyOrder.length; i++) {
        const pair = keyOrder[i];
        try {
            const decryptedWords = CryptoJS.AES.decrypt(cipherParams, pair.key, {
                iv: pair.iv,
                mode: CryptoJS.mode.CBC,
                padding: CryptoJS.pad.NoPadding
            });
            const rawBytes = wordArrayToBytes(decryptedWords);
            const unpadded = unpadPkcs7Strict(rawBytes);
            if (!unpadded) continue;

            const decoded = decodeUtf8Strict(unpadded);
            if (decoded !== null && isReadableText(decoded)) {
                return decoded;
            }
        } catch (err) {
            // Try the next key pair
        }
    }

    return line;
}

export function decryptSubtitleContent(rawText, ext) {
    if (typeof rawText !== 'string') return '';
    const withoutBom = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
    const lines = withoutBom.split(/\r?\n/);
    const keyOrder = getKeyOrderForExtension(ext);

    const output = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
        output[i] = decryptSubtitleLine(lines[i], keyOrder);
    }
    return output.join('\n');
}

export function getSubtitleMimeType(content) {
    return typeof content === 'string' && content.startsWith('WEBVTT')
        ? 'text/vtt;charset=utf-8'
        : 'application/x-subrip;charset=utf-8';
}

export function buildSubtitleDataUri(content) {
    const mimeType = getSubtitleMimeType(content);
    const bytes = utf8EncodeBytes(content);
    return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
}

function looksLikeHtmlError(text) {
    const head = String(text || '').replace(/^\uFEFF/, '').trimStart().slice(0, 64).toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html');
}

export async function fetchAndDecryptSubtitle(rawUrl) {
    const normalizedUrl = normalizeSubtitleUrl(rawUrl);
    if (!normalizedUrl) return null;

    const cached = subtitleCache.get(normalizedUrl);
    if (cached) return cached;

    const ext = getSubtitleExtension(normalizedUrl);
    const res = await fetch(normalizedUrl, { headers: SUBTITLE_HEADERS });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }

    const rawText = await res.text();
    if (!rawText || !rawText.trim()) {
        throw new Error('Empty subtitle response');
    }
    if (looksLikeHtmlError(rawText)) {
        throw new Error('Received HTML instead of subtitle');
    }

    const decrypted = decryptSubtitleContent(rawText, ext);
    const mimeType = getSubtitleMimeType(decrypted);
    const dataUri = buildSubtitleDataUri(decrypted);

    const result = { dataUri, mimeType, ext };
    subtitleCache.set(normalizedUrl, result);
    return result;
}

async function mapWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let nextIndex = 0;

    async function runWorker() {
        while (nextIndex < items.length) {
            const idx = nextIndex++;
            results[idx] = await worker(items[idx], idx);
        }
    }

    const workerCount = Math.min(limit, items.length);
    const workers = [];
    for (let i = 0; i < workerCount; i++) {
        workers.push(runWorker());
    }
    await Promise.all(workers);
    return results;
}

export async function processSubtitles(subList) {
    if (!Array.isArray(subList) || subList.length === 0) return [];

    const candidates = [];
    for (let i = 0; i < subList.length; i++) {
        const sItem = subList[i];
        if (!sItem || !sItem.src) continue;
        const url = normalizeSubtitleUrl(sItem.src);
        if (!url) continue;
        candidates.push({
            url,
            language: (sItem.land || 'en').toLowerCase(),
            name: sItem.label || sItem.land || 'Subtitle'
        });
    }

    if (candidates.length === 0) return [];

    return mapWithConcurrency(candidates, FETCH_CONCURRENCY, async (item) => {
        if (!isEncryptedSubtitleUrl(item.url)) {
            return {
                url: item.url,
                language: item.language,
                name: item.name,
                headers: SUBTITLE_HEADERS
            };
        }

        try {
            const decrypted = await fetchAndDecryptSubtitle(item.url);
            if (decrypted && decrypted.dataUri) {
                return {
                    url: decrypted.dataUri,
                    language: item.language,
                    name: item.name
                };
            }
        } catch (err) {
            console.warn(`[Kisskh] Failed to decrypt subtitle (${item.name}): ${err.message}`);
        }

        return {
            url: item.url,
            language: item.language,
            name: item.name,
            headers: SUBTITLE_HEADERS
        };
    });
}
