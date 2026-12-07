/**
 * Automated verification suite for mail-to (v2):
 *  1. Base58 encode/decode + Solana program IDs
 *  2. Web Crypto Ed25519 derivation + Solana Legacy Transaction wire format & dual-sig verification
 *  3. DeliveryStore D1 state machine (upload token, OTP non-locking, CAS concurrency, read-repair)
 *  4. Paper-Ink UI HTML & inline JS syntax validation
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  base58Encode,
  base58Decode,
  deriveIdentity,
  loadTreasuryKey,
  buildSignedMemoTransaction,
  COMPUTE_BUDGET_PROGRAM_ID,
  MEMO_PROGRAM_ID
} from './solana.js';
import { DeliveryStore } from './store.js';
import { renderHtmlPage } from './ui.js';

// --- 1. Base58 & Program IDs ---
{
  const cbBytes = base58Decode(COMPUTE_BUDGET_PROGRAM_ID);
  assert.equal(cbBytes.length, 32, 'ComputeBudget program ID must be 32 bytes');
  assert.equal(base58Encode(cbBytes), COMPUTE_BUDGET_PROGRAM_ID);

  const memoBytes = base58Decode(MEMO_PROGRAM_ID);
  assert.equal(memoBytes.length, 32, 'Memo program ID must be 32 bytes');
  assert.equal(base58Encode(memoBytes), MEMO_PROGRAM_ID);

  const zeroPrefixed = new Uint8Array([0, 0, 1, 2, 3, 255]);
  assert.deepEqual(base58Decode(base58Encode(zeroPrefixed)), zeroPrefixed);
  console.log('✓ [1/4] Base58 & Solana Program IDs verified');
}

// --- 2. Ed25519 Derivation + Dual-Signed Solana Legacy Memo Transaction ---
{
  const masterSecret = 'test-master-secret-2026';
  const user1 = await deriveIdentity(masterSecret, 'alice@example.com', 'salt-abc-123');
  const user2 = await deriveIdentity(masterSecret, 'alice@example.com', 'salt-abc-123');
  assert.equal(user1.pda, user2.pda, 'Identity derivation must be deterministic');
  assert.equal(user1.publicKeyBytes.length, 32);

  // Test treasury loading from both JSON byte array and Base58
  const seed = new Uint8Array(32).fill(7);
  const fakeSecret64 = new Uint8Array(64);
  fakeSecret64.set(seed, 0);
  const t1 = await loadTreasuryKey(JSON.stringify(Array.from(fakeSecret64)));
  const t2 = await loadTreasuryKey(base58Encode(fakeSecret64));
  assert.equal(t1.pda, t2.pda, 'JSON and Base58 treasury loaders must match');

  const contentHash = 'a'.repeat(64);
  const recentBlockhash = base58Encode(new Uint8Array(32).fill(42));
  const tx = await buildSignedMemoTransaction({
    treasury: t1,
    user: user1,
    contentHash,
    recentBlockhash,
    priorityMicroLamports: 20000
  });

  // Verify wire layout: [sigCount=2][sig0:64][sig1:64][message]
  assert.equal(tx.wireTx[0], 2, 'Should have 2 signatures');
  const sig0 = tx.wireTx.slice(1, 65);
  const sig1 = tx.wireTx.slice(65, 129);
  const msg = tx.wireTx.slice(129);
  assert.deepEqual(msg, tx.message);
  assert.equal(tx.signature, base58Encode(sig0));

  // Verify header: [2 required signers, 1 readonly signed, 2 readonly unsigned]
  assert.deepEqual(Array.from(msg.slice(0, 3)), [2, 1, 2]);
  assert.equal(msg[3], 4, 'Should have 4 account keys');

  // Cryptographically verify BOTH Ed25519 signatures against message
  const treasuryPub = await crypto.subtle.importKey('raw', t1.publicKeyBytes, { name: 'Ed25519' }, false, ['verify']);
  const userPub = await crypto.subtle.importKey('raw', user1.publicKeyBytes, { name: 'Ed25519' }, false, ['verify']);
  assert.equal(await crypto.subtle.verify('Ed25519', treasuryPub, sig0, msg), true, 'Treasury signature invalid');
  assert.equal(await crypto.subtle.verify('Ed25519', userPub, sig1, msg), true, 'User signature invalid');

  // Verify Memo payload is embedded verbatim in message
  const expectedMemo = `SRD-V1:${contentHash}|${user1.pda}`;
  const msgStr = new TextDecoder().decode(msg);
  assert.ok(msgStr.includes(expectedMemo), 'Memo payload missing from serialized message');

  console.log(`✓ [2/4] Dual-signed Solana Memo Tx verified (${tx.wireTx.length} bytes, PDA: ${user1.pda.slice(0, 12)}…)`);
}

// --- 3. DeliveryStore State Machine (Mock D1) ---
function createMockD1() {
  const rows = new Map();
  return {
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      return {
        bind(...args) {
          return {
            async run() {
              if (normalized.startsWith('CREATE TABLE')) return { meta: { changes: 0 } };
              if (normalized.startsWith('INSERT INTO deliveries')) {
                const [pda, recipient_email, content_hash, otp_hash, created_at, updated_at, uploaded_at] = args;
                rows.set(pda, {
                  pda, recipient_email, content_hash, otp_hash, upload_token: null,
                  status: 'pending', attempts: 0, tx_signature: null,
                  created_at, updated_at, uploaded_at, read_at: null, signed_at: null
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith('DELETE FROM deliveries')) {
                const [pda, status] = args;
                const r = rows.get(pda);
                if (r && r.status === status) {
                  rows.delete(pda);
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              if (normalized.includes('SET read_at = ?')) {
                const [read_at, updated_at, pda] = args;
                const r = rows.get(pda);
                if (r && r.read_at === null) {
                  r.read_at = read_at; r.updated_at = updated_at;
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              if (normalized.includes('SET attempts = attempts + 1')) {
                const [updated_at, pda] = args;
                const r = rows.get(pda);
                if (r && r.status === 'pending') {
                  r.attempts += 1; r.updated_at = updated_at;
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              if (normalized.includes("SET status = 'broadcasting'")) {
                const [updated_at, pda] = args;
                const r = rows.get(pda);
                if (r && r.status === 'pending') {
                  r.status = 'broadcasting'; r.updated_at = updated_at;
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              if (normalized.includes("SET status = 'confirming'")) {
                const [tx_signature, signed_at, updated_at, pda] = args;
                const r = rows.get(pda);
                if (r && r.status === 'broadcasting') {
                  r.status = 'confirming'; r.tx_signature = tx_signature; r.signed_at = signed_at; r.updated_at = updated_at;
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              if (normalized.includes("SET status = 'claimed'")) {
                const [updated_at, pda] = args;
                const r = rows.get(pda);
                if (r && (r.status === 'confirming' || r.status === 'broadcasting')) {
                  r.status = 'claimed'; r.updated_at = updated_at;
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              if (normalized.includes("SET status = 'pending', tx_signature = NULL")) {
                const [updated_at, pda] = args;
                const r = rows.get(pda);
                if (r && (r.status === 'broadcasting' || r.status === 'confirming')) {
                  r.status = 'pending'; r.tx_signature = null; r.signed_at = null; r.updated_at = updated_at;
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              throw new Error('Unhandled SQL: ' + normalized);
            },
            async first() {
              if (normalized.startsWith('SELECT * FROM deliveries WHERE pda = ?')) {
                const r = rows.get(args[0]);
                return r ? { ...r } : null;
              }
              throw new Error('Unhandled first SQL: ' + normalized);
            }
          };
        },
        async run() { return { meta: { changes: 0 } }; }
      };
    }
  };
}

{
  const store = new DeliveryStore(createMockD1());
  const pda = 'DemoPda111111111111111111111111111111111111';
  await store.createPendingDelivery({
    pda, recipientEmail: 'bob@example.com', contentHash: 'b'.repeat(64),
    otpHash: 'good-otp-hash', now: 1000
  });
  assert.equal((await store.getByPda(pda)).status, 'pending');

  // First read stamps read_at idempotently
  await store.recordFirstRead(pda, 1010);
  await store.recordFirstRead(pda, 9999);
  assert.equal((await store.getByPda(pda)).read_at, 1010);

  // Wrong OTP MUST NOT lock status (fixes legacy 409 lockup bug)
  const bad = await store.verifyAndAcquireBroadcast({
    pda, inputOtpHash: 'wrong-hash', expectedPda: pda, now: 1020
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_OTP');
  assert.equal(bad.remainingAttempts, 4);
  assert.equal((await store.getByPda(pda)).status, 'pending');

  // Wrong OTP via /api/download MUST share the same attempt budget
  const dlBad = await store.verifyDownloadOtp(pda, 'wrong-hash', 1022);
  assert.equal(dlBad.ok, false);
  assert.equal(dlBad.code, 'INVALID_OTP');
  assert.equal(dlBad.remainingAttempts, 3);
  const dlOk = await store.verifyDownloadOtp(pda, 'good-otp-hash', 1023);
  assert.equal(dlOk.ok, true);

  // Correct OTP acquires CAS lock; concurrent second call gets 409
  const lock1 = await store.verifyAndAcquireBroadcast({
    pda, inputOtpHash: 'good-otp-hash', expectedPda: pda, now: 1030
  });
  assert.equal(lock1.ok, true);
  const lock2 = await store.verifyAndAcquireBroadcast({
    pda, inputOtpHash: 'good-otp-hash', expectedPda: pda, now: 1031
  });
  assert.equal(lock2.ok, false);
  assert.equal(lock2.code, 'TX_PROCESSING');

  // Rollback on broadcast failure returns cleanly to pending
  await store.rollbackToPending(pda, 1035);
  assert.equal((await store.getByPda(pda)).status, 'pending');

  // Re-acquire -> confirming -> read-repair promotes to claimed
  const lock3 = await store.verifyAndAcquireBroadcast({
    pda, inputOtpHash: 'good-otp-hash', expectedPda: pda, now: 1040
  });
  assert.equal(lock3.ok, true);
  await store.markConfirming(pda, '5FakeTxSignature', 1045);

  const stillPending = await store.getWithReadRepair(pda, async () => 'pending', 1050);
  assert.equal(stillPending.status, 'confirming');

  const promoted = await store.getWithReadRepair(pda, async () => 'confirmed', 1060);
  assert.equal(promoted.status, 'claimed');
  assert.equal(promoted.tx_signature, '5FakeTxSignature');

  // Public DTO never leaks otp_hash or upload_token
  const dto = DeliveryStore.toPublicView(promoted);
  assert.equal('otp_hash' in dto, false);
  assert.equal('upload_token' in dto, false);

  console.log('✓ [3/4] DeliveryStore CAS & Read-Repair state machine verified');
}

// --- 4. Paper-Ink UI HTML & Inline Script Syntax Validation ---
{
  const html = renderHtmlPage({ turnstileSiteKey: '0x4AAAAAA_test' });
  assert.ok(html.includes('#f8f4ea'), 'Missing archival paper background #f8f4ea');
  assert.ok(html.includes('#9b1c1c'), 'Missing vermilion seal red #9b1c1c');
  assert.ok(html.includes('Cinzel'), 'Missing Cinzel Roman serif font');
  assert.ok(html.includes('Noto Serif SC'), 'Missing Noto Serif SC font');
  assert.ok(!html.includes('fonts.googleapis.com') && !html.includes('fonts.gstatic.com'), 'Must NOT load blocked external Google Fonts');
  assert.ok(html.includes('size: "flexible"') && html.includes('expired-callback') && html.includes('errCaptcha'), 'Missing mobile Turnstile hardening');
  assert.ok(html.includes('<html lang="zh-CN">'), 'Default language must be zh-CN');
  assert.ok(html.includes('jpegBytesToPdfBlob'), 'Missing native PDF 1.4 generator');
  assert.ok(html.includes('downloadOfflineHtmlProof'), 'Missing offline HTML verifier generator');

  // Extract inline <script> and compile with Node vm.Script to guarantee zero syntax errors
  const match = html.match(/<script>\n([\s\S]*?)\n\s*<\/script>/);
  assert.ok(match, 'Inline script block not found');
  new vm.Script(match[1]);
  console.log(`✓ [4/4] Paper-Ink UI & inline JS syntax verified (${(html.length / 1024).toFixed(1)} KB HTML)`);
}

console.log('\nALL TESTS PASSED!');
