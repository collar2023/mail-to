/**
 * mail-to (v2) — Zero-Dependency Global Digital Delivery Worker.
 *
 * Security & Trust Invariants:
 *   - Single atomic POST /api/deliver: OTP and salt are generated exclusively
 *     server-side and delivered ONLY to the recipient's inbox. The sender never
 *     receives OTP or salt and cannot forge a recipient's claim.
 *   - Client-side AES-256-GCM encryption; server never persists plaintext or key.
 *   - Dual-signed Solana Mainnet Memo (recipient derived Ed25519 + treasury feePayer).
 */

import {
  base58Encode,
  deriveIdentity,
  loadTreasuryKey,
  broadcastMemo,
  checkSignatureStatus
} from './solana.js';
import { DeliveryStore } from './store.js';
import { renderHtmlPage } from './ui.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, X-Auth-OTP, X-Recipient-Email, X-Content-Hash, X-Aes-Key, X-Turnstile-Token'
};

const MAX_PAYLOAD_BYTES = 26 * 1024 * 1024; // 25 MB file + AES-GCM/metadata overhead
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const AES_KEY_B64U_RE = /^[A-Za-z0-9_-]{42,44}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function json(data, status = 200) {
  return Response.json(data, { status, headers: CORS_HEADERS });
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomBase58(byteLen = 32) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return base58Encode(bytes);
}

function generateOtp() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const num = new DataView(bytes.buffer).getUint32(0);
  return (num % 1_000_000).toString().padStart(6, '0');
}

async function verifyTurnstile(token, secret, ip) {
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) return false;
  const outcome = await res.json();
  return Boolean(outcome.success);
}

async function sendDeliveryEmail(env, { email, pda, salt, otp, contentHash, aesKey, origin }) {
  let link = `${origin}/?pda=${encodeURIComponent(pda)}#salt=${encodeURIComponent(salt)}`;
  if (aesKey) link += `&key=${encodeURIComponent(aesKey)}`;

  const subject = '【全球数字送达】您有一份加密内容待签收';
  const html = [
    '<div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;padding:24px;background:#faf7f0;color:#121212;border:2px solid #121212;">',
    '  <h2 style="margin:0 0 8px;border-bottom:3px double #121212;padding-bottom:8px;letter-spacing:2px;">全球数字送达通知</h2>',
    '  <p style="font-size:14px;color:#333;">您好，发件人通过加密通道向您送达了一份内容，指定您为唯一收件人。</p>',
    '  <div style="background:#fcfbf7;padding:20px;border:1.5px dashed #121212;text-align:center;margin:18px 0;">',
    '    <div style="font-size:12px;color:#5a5a5a;letter-spacing:2px;">签收验证码 (OTP)</div>',
    `    <div style="margin:10px 0 16px;font-size:34px;font-weight:900;letter-spacing:6px;font-family:monospace;color:#a82e2e;">${otp}</div>`,
    `    <a href="${link}" style="display:inline-block;background:#121212;color:#faf7f0;text-decoration:none;padding:12px 28px;font-weight:700;letter-spacing:1px;">查阅并签收</a>`,
    '  </div>',
    '  <div style="font-size:12px;color:#5a5a5a;font-family:monospace;line-height:1.7;border-top:1px solid #dfdbd3;padding-top:12px;">',
    `    <div><strong>收件身份 (PDA):</strong> ${pda}</div>`,
    `    <div><strong>内容指纹 (SHA-256):</strong> ${contentHash}</div>`,
    '  </div>',
    '  <p style="font-size:11px;color:#777;margin-top:14px;">* 客户端加密传输，平台不存储明文或解密密钥。<br>* 验证码与链接仅发送至您的邮箱，发件人无法代签。</p>',
    '</div>'
  ].join('\n');

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: env.MAIL_FROM || 'Digital Delivery <system@mail.aillm.net>',
      to: email,
      subject,
      html
    }),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Email delivery failed (${res.status}): ${errText}`);
  }
}

// Inert export kept only to satisfy Cloudflare's legacy DO namespace reference (v10); unused in v2.
export class LetterDO {}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if ((request.method === 'GET' || request.method === 'HEAD') && (path === '/' || path === '')) {
      const headers = new Headers({
        'Content-Type': 'text/html; charset=UTF-8',
        'Cache-Control': 'public, max-age=300'
      });
      if (env.SOLANA_TX_PROOF) headers.set('x-project-ownership-proof', env.SOLANA_TX_PROOF);
      if (env.AUTHOR) headers.set('x-project-author', env.AUTHOR);
      return new Response(
        renderHtmlPage({ turnstileSiteKey: env.TURNSTILE_SITE_KEY || '' }),
        { headers }
      );
    }

    if (!path.startsWith('/api/')) {
      return new Response('Not Found', { status: 404 });
    }

    const store = new DeliveryStore(env.DB);
    const rpcUrl = env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';

    try {
      // 0. Public treasury address (read-only, never exposes secret)
      if (path === '/api/treasury' && request.method === 'GET') {
        if (!env.TREASURY_SECRET) return json({ error: 'NO_TREASURY' }, 500);
        const treasury = await loadTreasuryKey(env.TREASURY_SECRET);
        return json({ address: treasury.pda });
      }

      // 1. Atomic delivery: upload encrypted payload + generate OTP/salt server-side + notify recipient
      //    Sender NEVER receives OTP or salt, eliminating self-claiming forgery.
      if (path === '/api/deliver' && request.method === 'POST') {
        const rawEmail = request.headers.get('X-Recipient-Email') || '';
        let cleanEmail = '';
        try {
          cleanEmail = decodeURIComponent(rawEmail).trim();
        } catch {
          return json({ error: 'INVALID_EMAIL', message: '收件人邮箱编码无效' }, 400);
        }
        const cleanHash = (request.headers.get('X-Content-Hash') || '').trim().toLowerCase();
        const aesKey = (request.headers.get('X-Aes-Key') || '').trim();
        const cfToken = (request.headers.get('X-Turnstile-Token') || '').trim();

        if (!cleanEmail || !cleanHash || !aesKey) {
          return json({ error: 'MISSING_FIELDS' }, 400);
        }
        if (cleanEmail.length > 254 || !EMAIL_RE.test(cleanEmail)) {
          return json({ error: 'INVALID_EMAIL', message: '收件人邮箱格式无效' }, 400);
        }
        if (!SHA256_HEX_RE.test(cleanHash)) {
          return json({ error: 'INVALID_CONTENT_HASH', message: '内容指纹必须是 64 位 SHA-256 十六进制字符串' }, 400);
        }
        if (!AES_KEY_B64U_RE.test(aesKey)) {
          return json({ error: 'INVALID_AES_KEY', message: '加密密钥格式无效' }, 400);
        }
        if (env.TURNSTILE_SECRET) {
          if (!cfToken) {
            return json({ error: 'MISSING_CAPTCHA', message: '请完成人机验证' }, 400);
          }
          const ip = request.headers.get('cf-connecting-ip') || 'unknown';
          const ok = await verifyTurnstile(cfToken, env.TURNSTILE_SECRET, ip);
          if (!ok) {
            return json({ error: 'CAPTCHA_FAILED', message: '人机验证失败，请刷新重试' }, 403);
          }
        }
        if (!env.MASTER_SECRET || !env.RESEND_API_KEY) {
          return json({ error: 'SERVER_CONFIG_ERROR' }, 500);
        }

        const contentLength = Number(request.headers.get('Content-Length') || 0);
        if (contentLength > MAX_PAYLOAD_BYTES) {
          return json({ error: 'PAYLOAD_TOO_LARGE', message: '加密内容超过 25 MB 上限' }, 413);
        }
        const payloadBytes = await request.arrayBuffer();
        if (payloadBytes.byteLength === 0 || payloadBytes.byteLength > MAX_PAYLOAD_BYTES) {
          return json({ error: 'INVALID_PAYLOAD_SIZE', message: '密文体积无效' }, 413);
        }

        const salt = randomBase58(32);
        const otp = generateOtp();
        const [otpHash, identity] = await Promise.all([
          sha256Hex(otp),
          deriveIdentity(env.MASTER_SECRET, cleanEmail, salt)
        ]);
        const pda = identity.pda;
        const r2Key = `payload_${pda}.bin`;

        await env.CONTENT_BUCKET.put(r2Key, payloadBytes);
        try {
          await store.createPendingDelivery({
            pda,
            recipientEmail: cleanEmail,
            contentHash: cleanHash,
            otpHash
          });
          const origin = env.PUBLIC_ORIGIN || url.origin;
          await sendDeliveryEmail(env, {
            email: cleanEmail,
            pda,
            salt,
            otp,
            contentHash: cleanHash,
            aesKey,
            origin
          });
        } catch (deliverErr) {
          // Roll back R2 & D1 so failed deliveries leave zero orphan records
          await Promise.allSettled([
            store.deleteDelivery(pda),
            env.CONTENT_BUCKET.delete(r2Key)
          ]);
          throw deliverErr;
        }

        return json({ success: true, pda, content_hash: cleanHash });
      }

      // 2. Claim & anchor dual-signed Solana Memo transaction
      if (path === '/api/claim' && request.method === 'POST') {
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ error: 'INVALID_JSON' }, 400);
        }
        const pda = typeof body?.pda === 'string' ? body.pda.trim() : '';
        const otp = typeof body?.otp === 'string' ? body.otp.trim() : '';
        const salt = typeof body?.salt === 'string' ? body.salt.trim() : '';
        if (!pda || !otp || !salt) {
          return json({ error: 'MISSING_CREDENTIALS' }, 400);
        }
        if (!env.MASTER_SECRET || !env.TREASURY_SECRET) {
          return json({ error: 'SERVER_CONFIG_ERROR' }, 500);
        }

        const existing = await store.getByPda(pda);
        if (!existing) return json({ error: 'INVALID_PDA' }, 404);

        const [inputOtpHash, userIdentity] = await Promise.all([
          sha256Hex(otp),
          deriveIdentity(env.MASTER_SECRET, existing.recipient_email, salt)
        ]);

        const lock = await store.verifyAndAcquireBroadcast({
          pda,
          inputOtpHash,
          expectedPda: userIdentity.pda
        });

        if (!lock.ok) {
          if (lock.code === 'ALREADY_CLAIMED') {
            return json({
              success: true,
              tx: lock.row.tx_signature || 'ALREADY_CLAIMED',
              status: 'claimed'
            });
          }
          return json(
            { error: lock.code, remaining_attempts: lock.remainingAttempts },
            lock.httpStatus
          );
        }

        try {
          const treasury = await loadTreasuryKey(env.TREASURY_SECRET);
          const { signature } = await broadcastMemo({
            rpcUrl,
            treasury,
            user: userIdentity,
            contentHash: lock.row.content_hash
          });
          await store.markConfirming(pda, signature);
          return json({ success: true, tx: signature, status: 'confirming' });
        } catch (txErr) {
          console.error('[claim] broadcast failed:', txErr?.message, JSON.stringify(txErr?.logs || []));
          await store.rollbackToPending(pda);
          return json(
            {
              error: 'TX_BROADCAST_FAILED',
              message: txErr?.message || String(txErr),
              logs: txErr?.logs || []
            },
            400
          );
        }
      }

      // 3. Status check with lazy read-repair against Solana RPC
      if (path === '/api/status' && request.method === 'GET') {
        const pda = url.searchParams.get('pda');
        if (!pda) return json({ error: 'MISSING_PDA' }, 400);

        const row = await store.getWithReadRepair(pda, (sig) =>
          checkSignatureStatus(rpcUrl, sig)
        );
        if (!row) return json({ error: 'NOT_FOUND' }, 404);
        return json(DeliveryStore.toPublicView(row));
      }

      // 4. Download encrypted payload (shares OTP attempt budget + stamps read_at)
      if (path === '/api/download' && request.method === 'GET') {
        const pda = url.searchParams.get('pda');
        const otp = request.headers.get('X-Auth-OTP');
        if (!pda) return json({ error: 'MISSING_PDA' }, 400);

        const record = await store.getByPda(pda);
        if (!record) return json({ error: 'NOT_FOUND' }, 404);

        if (record.status !== 'claimed') {
          if (!otp) return json({ error: 'OTP_REQUIRED' }, 401);
          const inputHash = await sha256Hex(otp);
          const check = await store.verifyDownloadOtp(pda, inputHash);
          if (!check.ok) {
            return json(
              { error: check.code, remaining_attempts: check.remainingAttempts },
              check.httpStatus
            );
          }
        }

        const file = await env.CONTENT_BUCKET.get(`payload_${pda}.bin`);
        if (!file) return json({ error: 'PAYLOAD_NOT_FOUND' }, 404);
        return new Response(file.body, { headers: CORS_HEADERS });
      }

      return json({ error: 'NOT_FOUND' }, 404);
    } catch (err) {
      console.error('[mail-to] unhandled error:', err);
      return json({ error: err.message || 'INTERNAL_ERROR' }, 500);
    }
  },
  // Inert queue handler kept only for legacy mail-to-pdf-gen consumer attachment; unused in v2.
  async queue() {}
};
