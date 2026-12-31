const fs = require('fs');
const path = require('path');

const wasmJsPath = path.join(__dirname, '..', 'src', 'cinejoy', 'wasm.js');
const serverJsPath = path.join(__dirname, '..', 'resolver', 'server.js');
const vercelApiPath = path.join(__dirname, '..', 'resolver', 'api', 'index.js');

const wasmContent = fs.readFileSync(wasmJsPath, 'utf8');
const match = wasmContent.match(/const CRUSH_WASM_RAW_B64 = "([^"]+)";/);

if (!match) {
    console.error("Could not find CRUSH_WASM_RAW_B64 in wasm.js");
    process.exit(1);
}

const b64Wasm = match[1];

const serverCode = `/**
 * Cinejoy Stream Resolver - Node.js Server & Vercel Serverless Function
 * 
 * Runs on standard Node.js (AWS Lambda, Vercel, Render, Koyeb, or Local PC).
 * - Full native WebAssembly & WebCrypto support.
 * - Non-datacenter/residential or AWS IP (NOT blocked by api.wing.st).
 * - Multi-Resolution: 4K (2160p), 1080p, 720p, 360p, Auto (Adaptive).
 * - Zero external dependencies (uses built-in http/https/crypto modules).
 */

const http = require('http');
const urlParser = require('url');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');

const CRUSH_WASM_RAW_B64 = "${b64Wasm}";

const IW = 44;
const Y = 32;
const RW = 1;
const VW = 65;
const WW = Y + RW + VW; // 98
const CW = 12; // IV length
const NW = 16; // Tag length
const HW = "lumen-gate-v2";

const GATEWAY_URL = "https://api.wing.st/g";
const SERVERS_URL = "https://api.wing.st/servers";

function base64ToBytes(b64) {
    let clean = String(b64).replace(/-/g, '+').replace(/_/g, '/');
    while (clean.length % 4 !== 0) clean += '=';
    return Buffer.from(clean, 'base64');
}

let cachedWasm = null;
async function getWasmInstance() {
    if (cachedWasm) return cachedWasm;
    const wasmBytes = base64ToBytes(CRUSH_WASM_RAW_B64);
    const result = await WebAssembly.instantiate(wasmBytes, {});
    cachedWasm = result.instance || result;
    return cachedWasm;
}

async function sealWithWasm(path, payloadJson) {
    const instance = await getWasmInstance();
    const { alloc, dealloc, seal_request, memory } = instance.exports;

    const fullJson = JSON.stringify({
        path: path,
        payload: payloadJson ? (typeof payloadJson === 'string' ? JSON.parse(payloadJson) : payloadJson) : null
    });

    const n = Buffer.from(fullJson, 'utf8');
    const m = Buffer.alloc(IW);
    require('crypto').randomFillSync(m);
    const p = n.length + 512;

    const s = alloc(n.length);
    const a = alloc(m.length);
    const r = alloc(p);

    try {
        const mem = new Uint8Array(memory.buffer);
        mem.set(n, s);
        mem.set(m, a);

        const t = seal_request(s, n.length, a, m.length, r, p);
        if (t <= WW || t > p) throw new Error("WASM seal failed with code: " + t);

        const out = new Uint8Array(memory.buffer, r, t);
        const responseKey = Buffer.from(out.slice(0, Y));
        const keyId = out[Y];
        const ephemeralPublic = Buffer.from(out.slice(Y + RW, WW));
        const body = Buffer.from(out.slice(WW, t));

        return { responseKey, keyId, ephemeralPublic, body };
    } finally {
        try { dealloc(s, n.length); } catch (e) {}
        try { dealloc(a, m.length); } catch (e) {}
        try { dealloc(r, p); } catch (e) {}
    }
}

function makeAad(keyId, ephemeralPublic) {
    const k = Buffer.from(HW, 'utf8');
    const ephem = Buffer.isBuffer(ephemeralPublic) ? ephemeralPublic : Buffer.from(ephemeralPublic);
    const e = Buffer.alloc(k.length + 3 + ephem.length);
    k.copy(e, 0);
    e[k.length] = 0;
    e[k.length + 1] = 2;
    e[k.length + 2] = Number(keyId);
    ephem.copy(e, k.length + 3);
    return e;
}

function decryptAESGCM(encBytes, responseKey, keyId, ephemeralPublic) {
    const iv = encBytes.subarray(0, CW);
    const ciphertextWithTag = encBytes.subarray(CW);
    const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - NW);
    const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - NW);
    const aad = makeAad(keyId, ephemeralPublic);

    const crypto = require('crypto');
    const decipher = crypto.createDecipheriv('aes-256-gcm', responseKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
}

function parseHlsVariants(masterText, baseUrl) {
    const lines = masterText.split("\\n");
    const variants = [];
    let currentInf = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith("#EXT-X-STREAM-INF:")) {
            const resMatch = line.match(/RESOLUTION=(\\d+)x(\\d+)/i);
            const bwMatch = line.match(/BANDWIDTH=(\\d+)/i);
            currentInf = {
                width: resMatch ? parseInt(resMatch[1], 10) : 0,
                height: resMatch ? parseInt(resMatch[2], 10) : 0,
                bandwidth: bwMatch ? parseInt(bwMatch[1], 10) : 0
            };
        } else if (line && !line.startsWith("#") && currentInf) {
            let streamUrl = line;
            if (!streamUrl.startsWith("http")) {
                streamUrl = new URL(streamUrl, baseUrl).toString();
            }
            variants.push({
                ...currentInf,
                url: streamUrl
            });
            currentInf = null;
        }
    }
    return variants;
}

function getQualityBadge(height) {
    if (height >= 2160) return "4K";
    if (height >= 1440) return "1440p";
    if (height >= 1080) return "1080p";
    if (height >= 720) return "720p";
    if (height >= 480) return "480p";
    if (height >= 360) return "360p";
    return height ? \`\${height}p\` : "Auto";
}

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "*"
};

// ===== Kisskh Subtitle Decrypt Proxy Helpers =====
const PLAIN_SUBTITLE_EXTENSIONS = new Set(['srt', 'vtt', 'ass', 'ssa', 'sub']);
const KISSKH_SUBTITLE_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Referer": "https://kisskh.co/",
    "Origin": "https://kisskh.co",
    "Accept": "application/json, text/plain, */*"
};
const KISSKH_KEY_PAIRS = {
    txt: { name: 'txt', key: Buffer.from('8056483646328763', 'utf8'), iv: Buffer.from('6852612370185273', 'utf8') },
    txt1: { name: 'txt1', key: Buffer.from('AmSmZVcH93UQUezi', 'utf8'), iv: Buffer.from('ReBKWW8cqdjPEnF6', 'utf8') },
    other: { name: 'other', key: Buffer.from('sWODXX04QRTkHdlZ', 'utf8'), iv: Buffer.from('8pwhapJeC4hrS9hO', 'utf8') }
};
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const SUB_BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;
const SUB_MAX_BYTES = 5 * 1024 * 1024;
const SUB_CACHE_MAX_ENTRIES = 100;
const SUB_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const SUB_CACHE_TTL_MS = 60 * 60 * 1000;
const SUB_REGISTRY_MAX_ENTRIES = 500;
const SUB_MAX_REDIRECTS = 3;

const subtitleCache = new Map();
let subtitleCacheBytes = 0;
const registeredSubtitles = new Map();

function subCacheGet(key) {
    const entry = subtitleCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > SUB_CACHE_TTL_MS) {
        subtitleCacheBytes -= entry.bytes;
        subtitleCache.delete(key);
        return null;
    }
    subtitleCache.delete(key);
    subtitleCache.set(key, entry);
    return entry;
}

function subCacheSet(key, body, contentType) {
    const bytes = Buffer.byteLength(body, 'utf8');
    if (bytes > SUB_CACHE_MAX_BYTES) return;
    if (subtitleCache.has(key)) {
        subtitleCacheBytes -= subtitleCache.get(key).bytes;
        subtitleCache.delete(key);
    }
    while (subtitleCache.size > 0 && (subtitleCache.size >= SUB_CACHE_MAX_ENTRIES || subtitleCacheBytes + bytes > SUB_CACHE_MAX_BYTES)) {
        const oldestKey = subtitleCache.keys().next().value;
        subtitleCacheBytes -= subtitleCache.get(oldestKey).bytes;
        subtitleCache.delete(oldestKey);
    }
    subtitleCache.set(key, { body, contentType, bytes, ts: Date.now() });
    subtitleCacheBytes += bytes;
}

function registerSubtitleUrl(normalizedUrl) {
    const id = crypto.createHash('sha256').update(normalizedUrl).digest('hex').slice(0, 24);
    if (registeredSubtitles.has(id)) {
        registeredSubtitles.delete(id);
    } else if (registeredSubtitles.size >= SUB_REGISTRY_MAX_ENTRIES) {
        const oldestKey = registeredSubtitles.keys().next().value;
        registeredSubtitles.delete(oldestKey);
    }
    registeredSubtitles.set(id, { url: normalizedUrl, ts: Date.now() });
    return id;
}

function normalizeSubtitleUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('//')) return \`https:\${trimmed}\`;
    return trimmed;
}

function getSubtitleExtension(rawUrl) {
    const normalized = normalizeSubtitleUrl(rawUrl);
    if (!normalized) return '';
    const withoutQuery = normalized.split('#')[0].split('?')[0];
    let subPath = withoutQuery;
    const schemeIdx = withoutQuery.indexOf('://');
    if (schemeIdx !== -1) {
        const pathStart = withoutQuery.indexOf('/', schemeIdx + 3);
        if (pathStart === -1) return '';
        subPath = withoutQuery.slice(pathStart);
    }
    const lastSlash = subPath.lastIndexOf('/');
    const lastSegment = lastSlash === -1 ? subPath : subPath.slice(lastSlash + 1);
    if (!lastSegment) return '';
    const lastDot = lastSegment.lastIndexOf('.');
    if (lastDot <= 0 || lastDot === lastSegment.length - 1) return '';
    return lastSegment.slice(lastDot + 1).toLowerCase();
}

function isEncryptedSubtitleUrl(rawUrl) {
    const ext = getSubtitleExtension(rawUrl);
    return ext !== '' && !PLAIN_SUBTITLE_EXTENSIONS.has(ext);
}

function getKeyOrderForExtension(ext) {
    const cleanExt = String(ext || '').toLowerCase();
    if (cleanExt === 'txt') return [KISSKH_KEY_PAIRS.txt, KISSKH_KEY_PAIRS.txt1, KISSKH_KEY_PAIRS.other];
    if (cleanExt === 'txt1') return [KISSKH_KEY_PAIRS.txt1, KISSKH_KEY_PAIRS.txt, KISSKH_KEY_PAIRS.other];
    return [KISSKH_KEY_PAIRS.other, KISSKH_KEY_PAIRS.txt1, KISSKH_KEY_PAIRS.txt];
}

function isReadableSubtitleText(text) {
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

function isSubtitleStructureLine(line) {
    const trimmed = String(line).trim();
    if (!trimmed) return true;
    if (trimmed === 'WEBVTT' || trimmed.startsWith('WEBVTT ') || trimmed.startsWith('WEBVTT\\t')) return true;
    if (trimmed === 'NOTE' || trimmed.startsWith('NOTE ') || trimmed.startsWith('NOTE\\t')) return true;
    if (trimmed.includes('-->')) return true;
    if (/^\\d+$/.test(trimmed)) return true;
    return false;
}

function decodeBase64CipherStrict(str) {
    if (typeof str !== 'string') return null;
    if (str.length < 24 || str.length % 4 !== 0) return null;
    if (!SUB_BASE64_REGEX.test(str)) return null;
    const buf = Buffer.from(str, 'base64');
    if (buf.length === 0 || buf.length % 16 !== 0) return null;
    return buf;
}

function decryptKisskhSubtitleLine(line, keyOrder) {
    if (isSubtitleStructureLine(line)) return line;
    const candidate = String(line).trim();
    const cipherBuf = decodeBase64CipherStrict(candidate);
    if (!cipherBuf) return line;

    for (let i = 0; i < keyOrder.length; i++) {
        const pair = keyOrder[i];
        try {
            const decipher = crypto.createDecipheriv('aes-128-cbc', pair.key, pair.iv);
            decipher.setAutoPadding(true);
            const plainBuf = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
            const decoded = STRICT_UTF8_DECODER.decode(plainBuf);
            if (isReadableSubtitleText(decoded)) {
                return decoded;
            }
        } catch (err) {
            // Try next key pair
        }
    }
    return line;
}

function decryptKisskhSubtitleContent(rawText, ext) {
    const withoutBom = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
    const lines = withoutBom.split(/\\r?\\n/);
    const keyOrder = getKeyOrderForExtension(ext);
    const out = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
        out[i] = decryptKisskhSubtitleLine(lines[i], keyOrder);
    }
    return out.join('\\n');
}

function getSubtitleContentType(content) {
    return typeof content === 'string' && content.startsWith('WEBVTT')
        ? 'text/vtt; charset=utf-8'
        : 'application/x-subrip; charset=utf-8';
}

function isPrivateOrReservedIp(ip) {
    const version = net.isIP(ip);
    if (version === 4) {
        const parts = ip.split('.').map(Number);
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
        if (a >= 224) return true; // Multicast & reserved
        return false;
    }
    if (version === 6) {
        const lower = ip.toLowerCase();
        if (lower === '::' || lower === '::1') return true;
        if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) return true;
        if (lower.startsWith('ff')) return true;
        const v4MappedDotted = lower.match(/^::ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/);
        if (v4MappedDotted) return isPrivateOrReservedIp(v4MappedDotted[1]);
        const v4MappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
        if (v4MappedHex) {
            const hi = parseInt(v4MappedHex[1], 16);
            const lo = parseInt(v4MappedHex[2], 16);
            const dotted = \`\${(hi >> 8) & 255}.\${hi & 255}.\${(lo >> 8) & 255}.\${lo & 255}\`;
            return isPrivateOrReservedIp(dotted);
        }
        return false;
    }
    return true;
}

function isHostnameAllowedByEnv(hostname) {
    const raw = (process.env.SUBTITLE_ALLOWED_HOSTS || '').trim();
    if (!raw) return true;
    const lowerHost = hostname.toLowerCase();
    const allowlist = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    return allowlist.some(entry => lowerHost === entry || lowerHost.endsWith('.' + entry));
}

async function assertSafeSubtitleUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch (e) {
        throw new Error('Invalid subtitle URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Unsupported URL protocol');
    }
    if (parsed.username || parsed.password) {
        throw new Error('Credentials in URL are not allowed');
    }
    const hostname = parsed.hostname.replace(/^\\[|\\]$/g, '').toLowerCase();
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
        throw new Error('Blocked host');
    }
    if (!isHostnameAllowedByEnv(hostname)) {
        throw new Error('Host not in SUBTITLE_ALLOWED_HOSTS');
    }
    if (net.isIP(hostname)) {
        if (isPrivateOrReservedIp(hostname)) throw new Error('Blocked private IP');
        return parsed.toString();
    }
    const addresses = await dns.lookup(hostname, { all: true });
    if (!Array.isArray(addresses) || addresses.length === 0) {
        throw new Error('Unable to resolve subtitle host');
    }
    for (const addr of addresses) {
        if (isPrivateOrReservedIp(addr.address)) {
            throw new Error('Blocked resolved private IP');
        }
    }
    return parsed.toString();
}

async function fetchSubtitleWithGuard(initialUrl) {
    let currentUrl = await assertSafeSubtitleUrl(initialUrl);
    for (let hop = 0; hop <= SUB_MAX_REDIRECTS; hop++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const upstream = await fetch(currentUrl, {
                method: 'GET',
                headers: KISSKH_SUBTITLE_HEADERS,
                redirect: 'manual',
                signal: controller.signal
            });
            if (upstream.status >= 300 && upstream.status < 400) {
                const loc = upstream.headers.get('location');
                if (!loc || hop === SUB_MAX_REDIRECTS) {
                    throw new Error('Too many redirects');
                }
                const nextUrl = new URL(loc, currentUrl).toString();
                currentUrl = await assertSafeSubtitleUrl(nextUrl);
                continue;
            }
            if (!upstream.ok) {
                throw new Error(\`Upstream HTTP \${upstream.status}\`);
            }
            const arrayBuf = await upstream.arrayBuffer();
            if (arrayBuf.byteLength === 0) {
                throw new Error('Empty subtitle response');
            }
            if (arrayBuf.byteLength > SUB_MAX_BYTES) {
                throw new Error('Subtitle exceeds maximum size');
            }
            return { text: Buffer.from(arrayBuf).toString('utf8'), finalUrl: currentUrl };
        } finally {
            clearTimeout(timer);
        }
    }
    throw new Error('Redirect limit exceeded');
}

function readJsonBody(req, maxBytes = 64 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', chunk => {
            total += chunk.length;
            if (total > maxBytes) {
                req.destroy();
                reject(new Error('Request body too large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf8');
                resolve(raw ? JSON.parse(raw) : {});
            } catch (e) {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

function looksLikeHtmlError(text) {
    const head = String(text || '').replace(/^\\uFEFF/, '').trimStart().slice(0, 64).toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html');
}

async function handleRequest(req, res) {
    const hostHeader = String(req.headers.host || 'localhost');
    const isLoopbackHost = /^(localhost|127\\.0\\.0\\.1|\\[::1\\])(?::\\d+)?$/i.test(hostHeader);
    const proto = req.headers['x-forwarded-proto'] || (req.socket && req.socket.encrypted ? 'https' : (isLoopbackHost ? 'http' : 'https'));
    const parsedUrl = new URL(req.url, \`\${proto}://\${hostHeader}\`);
    const pathname = parsedUrl.pathname;
    const origin = parsedUrl.origin;

    // CORS preflight
    if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
    }

    // Health
    if (pathname === '/' || pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({
            status: "ok",
            service: "Cinejoy Stream Resolver (Node.js)",
            version: "2.3.0",
            engine: "Native WebAssembly + Crypto",
            endpoints: {
                stream: "/api/stream?tmdb={tmdb_id}&type=movie|series&server=lisbon",
                playlist: "/api/playlist?url={url}&height={height}",
                subtitle: "/api/subtitle.srt?url={encoded_subtitle_url}",
                subtitle_register: "POST /api/subtitle/register",
                diagnostics: "/diag"
            }
        }, null, 2));
        return;
    }

    // Diagnostics
    if (pathname === '/diag') {
        const diag = {
            timestamp: new Date().toISOString(),
            platform: process.platform,
            node_version: process.version,
            wasm_test: null,
            wing_servers_test: null,
            wing_post_test: null
        };

        try {
            const inst = await getWasmInstance();
            diag.wasm_test = { ok: true, exports: Object.keys(inst.exports) };
        } catch (e) {
            diag.wasm_test = { ok: false, error: e.message };
        }

        try {
            const srvRes = await fetch(SERVERS_URL, {
                headers: {
                    "Origin": "https://cinejoy.pk",
                    "Referer": "https://cinejoy.pk/",
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                }
            });
            diag.wing_servers_test = { status: srvRes.status, ok: srvRes.ok };
        } catch (e) {
            diag.wing_servers_test = { ok: false, error: e.message };
        }

        try {
            const sealed = await sealWithWasm('/lisbon/movie', { tmdb: '550' });
            const postRes = await fetch(GATEWAY_URL, {
                method: 'POST',
                body: sealed.body,
                headers: {
                    "Content-Type": "application/octet-stream",
                    "Origin": "https://cinejoy.pk",
                    "Referer": "https://cinejoy.pk/",
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                }
            });
            diag.wing_post_test = { status: postRes.status, ok: postRes.ok };
            if (postRes.ok) {
                const buf = Buffer.from(await postRes.arrayBuffer());
                const dec = decryptAESGCM(buf, sealed.responseKey, sealed.keyId, sealed.ephemeralPublic);
                diag.decrypt_test = { ok: true, preview: dec.slice(0, 150) };
            }
        } catch (e) {
            diag.wing_post_test = { ok: false, error: e.message };
        }

        res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify(diag, null, 2));
        return;
    }

    // Playlist
    if (pathname === '/api/playlist') {
        const masterUrl = parsedUrl.searchParams.get("url");
        const targetHeight = parsedUrl.searchParams.get("height");

        if (!masterUrl) {
            res.writeHead(400, CORS_HEADERS);
            res.end("Missing 'url' query parameter");
            return;
        }

        try {
            const m3u8Res = await fetch(masterUrl, {
                headers: {
                    "Origin": "https://cinejoy.pk",
                    "Referer": "https://cinejoy.pk/",
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
                }
            });

            if (!m3u8Res.ok) {
                res.writeHead(m3u8Res.status, CORS_HEADERS);
                res.end(\`Upstream HTTP \${m3u8Res.status}\`);
                return;
            }

            const text = await m3u8Res.text();
            const lines = text.split("\\n");
            const filteredLines = [];
            let skippingStream = false;

            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                if (line.startsWith("#EXT-X-STREAM-INF:")) {
                    const resMatch = line.match(/RESOLUTION=(\\d+)x(\\d+)/i);
                    const height = resMatch ? resMatch[2] : "";

                    if (!targetHeight || height === String(targetHeight)) {
                        filteredLines.push(lines[i]);
                        skippingStream = false;
                    } else {
                        skippingStream = true;
                    }
                } else if (skippingStream) {
                    if (!line.startsWith("#")) skippingStream = false;
                } else {
                    if (line && !line.startsWith("#")) {
                        const absUrl = line.startsWith("http") ? line : new URL(line, masterUrl).toString();
                        filteredLines.push(absUrl);
                    } else {
                        if (line.startsWith("#EXT-X-MEDIA:TYPE=AUDIO") && line.includes('URI="')) {
                            const uriMatch = line.match(/URI="([^"]+)"/);
                            if (uriMatch && !uriMatch[1].startsWith("http")) {
                                const absAudio = new URL(uriMatch[1], masterUrl).toString();
                                filteredLines.push(line.replace(uriMatch[1], absAudio));
                                continue;
                            }
                        }
                        if (!line.startsWith("# ") || (!line.includes("p") && !line.includes("4K"))) {
                            filteredLines.push(lines[i]);
                        }
                    }
                }
            }

            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
                'Cache-Control': 'public, max-age=3600',
                ...CORS_HEADERS
            });
            res.end(filteredLines.join("\\n"));
            return;
        } catch (e) {
            res.writeHead(500, CORS_HEADERS);
            res.end("Playlist error: " + e.message);
            return;
        }
    }

    // Kisskh Subtitle Register (stateful allowlist mode)
    if (pathname === '/api/subtitle/register' && req.method === 'POST') {
        try {
            const body = await readJsonBody(req);
            const list = Array.isArray(body.urls) ? body.urls : [];
            if (list.length === 0 || list.length > 50) {
                res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
                res.end(JSON.stringify({ error: "Provide 1-50 URLs in 'urls' array" }));
                return;
            }
            const items = [];
            for (const raw of list) {
                const normalized = normalizeSubtitleUrl(typeof raw === 'string' ? raw : '');
                if (!normalized) continue;
                await assertSafeSubtitleUrl(normalized);
                const id = registerSubtitleUrl(normalized);
                items.push({ id, url: \`\${origin}/api/subtitle.srt?id=\${id}\` });
            }
            res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
            res.end(JSON.stringify({ items }));
            return;
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
            res.end(JSON.stringify({ error: err.message }));
            return;
        }
    }

    // Kisskh Subtitle Decrypt Proxy (/api/subtitle.srt)
    if (pathname === '/api/subtitle.srt' && (req.method === 'GET' || req.method === 'HEAD')) {
        const regId = parsedUrl.searchParams.get('id');
        const rawUrlParam = parsedUrl.searchParams.get('url');
        let targetUrl = '';

        if (regId) {
            const entry = registeredSubtitles.get(regId);
            if (!entry) {
                res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS });
                res.end('Subtitle ID not registered');
                return;
            }
            targetUrl = entry.url;
        } else if (rawUrlParam) {
            if (process.env.SUBTITLE_PROXY_REQUIRE_REGISTERED === '1') {
                res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS });
                res.end('Only registered subtitle IDs are allowed');
                return;
            }
            targetUrl = normalizeSubtitleUrl(rawUrlParam);
        } else {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS });
            res.end("Missing 'url' or 'id' query parameter");
            return;
        }

        try {
            const safeUrl = await assertSafeSubtitleUrl(targetUrl);
            const cached = subCacheGet(safeUrl);
            if (cached) {
                res.writeHead(200, {
                    'Content-Type': cached.contentType,
                    'Cache-Control': 'public, max-age=3600',
                    'X-Subtitle-Cache': 'HIT',
                    ...CORS_HEADERS
                });
                res.end(req.method === 'HEAD' ? undefined : cached.body);
                return;
            }

            const { text, finalUrl } = await fetchSubtitleWithGuard(safeUrl);
            if (looksLikeHtmlError(text)) {
                res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS });
                res.end('Upstream returned HTML instead of subtitle');
                return;
            }

            const ext = getSubtitleExtension(safeUrl) || getSubtitleExtension(finalUrl);
            const isEncrypted = isEncryptedSubtitleUrl(safeUrl);
            const output = isEncrypted
                ? decryptKisskhSubtitleContent(text, ext)
                : (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

            const contentType = getSubtitleContentType(output);
            subCacheSet(safeUrl, output, contentType);

            res.writeHead(200, {
                'Content-Type': contentType,
                'Cache-Control': 'public, max-age=3600',
                'X-Subtitle-Cache': 'MISS',
                ...CORS_HEADERS
            });
            res.end(req.method === 'HEAD' ? undefined : output);
            return;
        } catch (err) {
            const msg = err && err.message ? err.message : 'Subtitle proxy error';
            const isBlocked = /Invalid|Unsupported|Credentials|Blocked|allowlist|SUBTITLE_ALLOWED_HOSTS/i.test(msg);
            res.writeHead(isBlocked ? 403 : 502, { 'Content-Type': 'text/plain; charset=utf-8', ...CORS_HEADERS });
            res.end(msg);
            return;
        }
    }

    // Stream
    if (pathname === '/api/stream') {
        const tmdb = parsedUrl.searchParams.get("tmdb");
        const rawType = (parsedUrl.searchParams.get("type") || "movie").toLowerCase();
        const isTv = rawType === "tv" || rawType === "series";
        const server = (parsedUrl.searchParams.get("server") || "lisbon").toLowerCase();
        const season = parsedUrl.searchParams.get("season") || "1";
        const episode = parsedUrl.searchParams.get("episode") || "1";
        const imdb = parsedUrl.searchParams.get("imdb") || "";
        const title = parsedUrl.searchParams.get("title") || "";
        const year = parsedUrl.searchParams.get("year") || "";

        if (!tmdb) {
            res.writeHead(400, { 'Content-Type': 'application/json', ...CORS_HEADERS });
            res.end(JSON.stringify({ error: "Missing 'tmdb' query parameter" }));
            return;
        }

        const pathStr = \`/\${server}/\${isTv ? "series" : "movie"}\`;
        const payloadObj = isTv
            ? {
                tmdb: String(tmdb),
                season: String(season),
                episode: String(episode),
                ...(imdb ? { imdb } : {}),
                ...(title ? { title } : {}),
                ...(year ? { year: String(year) } : {})
              }
            : {
                tmdb: String(tmdb),
                ...(imdb ? { imdb } : {}),
                ...(title ? { title } : {}),
                ...(year ? { year: String(year) } : {})
              };

        try {
            const sealed = await sealWithWasm(pathStr, payloadObj);

            const postRes = await fetch(GATEWAY_URL, {
                method: "POST",
                body: sealed.body,
                headers: {
                    "Content-Type": "application/octet-stream",
                    "Origin": "https://cinejoy.pk",
                    "Referer": "https://cinejoy.pk/",
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                }
            });

            if (!postRes.ok) {
                res.writeHead(postRes.status, { 'Content-Type': 'application/json', ...CORS_HEADERS });
                res.end(JSON.stringify({
                    error: "Gateway returned non-200",
                    status: postRes.status,
                    preview: (await postRes.text()).slice(0, 200)
                }));
                return;
            }

            const encBuf = Buffer.from(await postRes.arrayBuffer());
            const decryptedText = decryptAESGCM(encBuf, sealed.responseKey, sealed.keyId, sealed.ephemeralPublic);
            const rawJson = JSON.parse(decryptedText);

            const serverDisplayName = server.charAt(0).toUpperCase() + server.slice(1);
            const streamHeaders = {
                "Origin": "https://cinejoy.pk",
                "Referer": "https://cinejoy.pk/",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
            };

            const streams = [];
            const streamList = rawJson.data?.stream || [];

            for (const item of streamList) {
                const captions = item.captions || [];
                const subtitles = captions.map(c => ({
                    url: c.url,
                    language: (c.language || c.id || "en").toLowerCase(),
                    name: c.language || c.id || "Subtitle",
                    headers: streamHeaders
                })).filter(s => !!s.url);

                if (item.type === "hls" && item.playlist) {
                    try {
                        const m3u8Res = await fetch(item.playlist, { headers: { ...streamHeaders } });
                        if (m3u8Res.ok) {
                            const m3u8Text = await m3u8Res.text();
                            const variants = parseHlsVariants(m3u8Text, item.playlist);
                            for (const v of variants) {
                                const badge = getQualityBadge(v.height);
                                const qualityLabel = badge === "4K" ? "4K (2160p)" : \`\${v.height}p\`;
                                streams.push({
                                    name: \`Cinejoy - \${serverDisplayName} - \${qualityLabel}\`,
                                    title: \`Cinejoy - \${serverDisplayName} - \${qualityLabel}\`,
                                    url: \`\${origin}/api/playlist?url=\${encodeURIComponent(item.playlist)}&height=\${v.height}\`,
                                    quality: badge,
                                    headers: streamHeaders,
                                    subtitles
                                });
                            }
                        }
                    } catch (mErr) {}

                    streams.push({
                        name: \`Cinejoy - \${serverDisplayName} - Auto (Adaptive)\`,
                        title: \`Cinejoy - \${serverDisplayName} - Auto (Adaptive)\`,
                        url: item.playlist,
                        quality: "Auto",
                        headers: streamHeaders,
                        subtitles
                    });
                } else if (item.type === "file" && item.qualities) {
                    for (const qKey of Object.keys(item.qualities)) {
                        const fileObj = item.qualities[qKey];
                        if (fileObj?.url) {
                            streams.push({
                                name: \`Cinejoy - \${serverDisplayName} - \${qKey}\`,
                                title: \`Cinejoy - \${serverDisplayName} - \${qKey}\`,
                                url: fileObj.url,
                                quality: getQualityBadge(parseInt(qKey, 10)) || qKey,
                                headers: streamHeaders,
                                subtitles
                            });
                        }
                    }
                }
            }

            res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
            res.end(JSON.stringify({
                status: 200,
                server: serverDisplayName,
                count: streams.length,
                streams,
                data: rawJson.data
            }, null, 2));
            return;
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json', ...CORS_HEADERS });
            res.end(JSON.stringify({ error: err.message }));
            return;
        }
    }

    res.writeHead(404, CORS_HEADERS);
    res.end("Not Found");
}

// Export for Vercel Serverless Function
module.exports = handleRequest;

// Start HTTP server if run directly (node server.js)
if (require.main === module) {
    const PORT = process.env.PORT || 3000;
    const server = http.createServer(handleRequest);
    server.listen(PORT, () => {
        console.log(\`Cinejoy Resolver Server running at http://localhost:\${PORT}\`);
        console.log(\`Test URL: http://localhost:\${PORT}/api/stream?tmdb=550&type=movie\`);
    });
}
`;

fs.mkdirSync(path.dirname(vercelApiPath), { recursive: true });
fs.writeFileSync(serverJsPath, serverCode, 'utf8');
fs.writeFileSync(vercelApiPath, serverCode, 'utf8');

console.log("Successfully generated resolver/server.js and resolver/api/index.js");
