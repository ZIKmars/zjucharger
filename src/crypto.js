/**
 * Web Crypto 安全模块（兼容 Cloudflare Workers 与 Node.js 20+）
 * - openId 使用 AES-256-GCM 加密存储（每次独立 12 字节随机 IV）
 * - 用户独立口令使用 PBKDF2-SHA256 哈希
 * - 登录态使用 HMAC-SHA256 签名 Cookie
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

function toBase64Url(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function timingSafeEqualBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function assertMasterKey(masterKey) {
  if (!masterKey || String(masterKey).trim().length < 16) {
    throw new Error(
      '服务端未配置有效的 MASTER_KEY（至少 16 位字符）。请运行 npx wrangler secret put MASTER_KEY 配置密钥。'
    );
  }
  return String(masterKey).trim();
}

async function deriveAesKey(masterKey) {
  const keyStr = assertMasterKey(masterKey);
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`aes-openid:${keyStr}`));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function deriveHmacKey(masterKey) {
  const keyStr = assertMasterKey(masterKey);
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`hmac-session:${keyStr}`));
  return crypto.subtle.importKey('raw', digest, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export async function encryptSecret(plaintext, masterKey) {
  const key = await deriveAesKey(masterKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(String(plaintext)));
  return `${toBase64Url(iv)}.${toBase64Url(cipher)}`;
}

export async function decryptSecret(payload, masterKey) {
  const parts = String(payload || '').split('.');
  if (parts.length !== 2) throw new Error('加密凭证格式无效');
  const key = await deriveAesKey(masterKey);
  const iv = fromBase64Url(parts[0]);
  const cipher = fromBase64Url(parts[1]);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return dec.decode(plain);
}

export async function hashPin(pin, iterations = 100000) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    256
  );
  return `pbkdf2$${iterations}$${toBase64Url(salt)}$${toBase64Url(bits)}`;
}

export async function verifyPin(pin, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 1000 || iterations > 500000) return false;
  const salt = fromBase64Url(parts[2]);
  const expected = fromBase64Url(parts[3]);
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    256
  );
  return timingSafeEqualBytes(new Uint8Array(bits), expected);
}

export async function signSession(uid, masterKey, ttlSeconds = 30 * 86400) {
  const payloadObj = {
    uid: String(uid),
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const payloadB64 = toBase64Url(enc.encode(JSON.stringify(payloadObj)));
  const key = await deriveHmacKey(masterKey);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadB64));
  return `${payloadB64}.${toBase64Url(sig)}`;
}

export async function verifySession(token, masterKey) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  try {
    const key = await deriveHmacKey(masterKey);
    const expectedSig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(parts[0])));
    const actualSig = fromBase64Url(parts[1]);
    if (!timingSafeEqualBytes(expectedSig, actualSig)) return null;
    const payload = JSON.parse(dec.decode(fromBase64Url(parts[0])));
    if (!payload?.uid || typeof payload.exp !== 'number') return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload.uid;
  } catch {
    return null;
  }
}

export function randomUid() {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return 'u_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function maskSecret(s) {
  const v = String(s || '');
  if (v.length <= 10) return '***';
  return `${v.slice(0, 5)}…${v.slice(-4)}`;
}
