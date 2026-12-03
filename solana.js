/**
 * SolanaMemoAnchor — Zero-dependency Solana Ed25519 identity derivation,
 * dual-signed Legacy Memo transaction serialization, and JSON-RPC transport.
 *
 * Uses only Web Crypto API (Ed25519 + HMAC-SHA256) and standard fetch().
 * Eliminates @solana/web3.js, bn.js, borsh, ws, and nodejs_compat entirely.
 */

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Uint8Array(128).fill(255);
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  BASE58_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;
}

// ASN.1 DER prefix for Ed25519 PKCS#8 private key wrapping a 32-byte raw seed
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20
]);

export const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

export function base58Encode(bytes) {
  if (!bytes || bytes.length === 0) return '';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;

  const size = Math.ceil((bytes.length - zeros) * 138 / 100) + 1;
  const b58 = new Uint8Array(size);
  let length = 0;

  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    let j = 0;
    for (let k = size - 1; (carry !== 0 || j < length) && k >= 0; k--, j++) {
      carry += 256 * b58[k];
      b58[k] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    length = j;
  }

  let idx = size - length;
  while (idx < size && b58[idx] === 0) idx++;

  let out = '1'.repeat(zeros);
  for (; idx < size; idx++) out += BASE58_ALPHABET[b58[idx]];
  return out;
}

export function base58Decode(str) {
  if (!str) return new Uint8Array(0);
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;

  const size = Math.ceil((str.length - zeros) * 733 / 1000) + 1;
  const b256 = new Uint8Array(size);
  let length = 0;

  for (let i = zeros; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 128 || BASE58_MAP[code] === 255) {
      throw new Error('Invalid Base58 character');
    }
    let carry = BASE58_MAP[code];
    let j = 0;
    for (let k = size - 1; (carry !== 0 || j < length) && k >= 0; k--, j++) {
      carry += 58 * b256[k];
      b256[k] = carry % 256;
      carry = Math.floor(carry / 256);
    }
    length = j;
  }

  let idx = size - length;
  while (idx < size && b256[idx] === 0) idx++;

  const out = new Uint8Array(zeros + (size - idx));
  for (let i = zeros; idx < size; i++, idx++) out[i] = b256[idx];
  return out;
}

function base64UrlToBytes(b64u) {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function encodeCompactU16(val) {
  const out = [];
  let rem = val;
  while (true) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(elem);
      break;
    }
    out.push(elem | 0x80);
  }
  return new Uint8Array(out);
}

function encodeU64LE(val) {
  const buf = new Uint8Array(8);
  let v = BigInt(val);
  for (let i = 0; i < 8; i++) {
    buf[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return buf;
}

/**
 * Imports a 32-byte Ed25519 seed via Web Crypto PKCS#8 and extracts the
 * matching 32-byte public key via JWK export (matches Solana Keypair.fromSeed).
 */
export async function keypairFromSeed(seed32) {
  if (seed32.length !== 32) {
    throw new Error('Ed25519 seed must be 32 bytes');
  }
  const pkcs8 = concatBytes(ED25519_PKCS8_PREFIX, seed32);
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'Ed25519' },
    true,
    ['sign']
  );
  const jwk = await crypto.subtle.exportKey('jwk', privateKey);
  const publicKeyBytes = base64UrlToBytes(jwk.x);
  return {
    pda: base58Encode(publicKeyBytes),
    publicKeyBytes,
    privateKey
  };
}

/**
 * Deterministically derives the recipient's Solana identity from
 * HMAC-SHA256(masterSecret, "SOL_DELIVERY_V1:<email>:<salt>").
 */
export async function deriveIdentity(masterSecret, email, salt) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(masterSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    enc.encode(`SOL_DELIVERY_V1:${email}:${salt}`)
  );
  return keypairFromSeed(new Uint8Array(mac).slice(0, 32));
}

/**
 * Loads a Solana treasury keypair from either a Base58 64-byte secret key
 * or a JSON byte array string (e.g. "[12,34,...]").
 */
export async function loadTreasuryKey(secretStr) {
  const trimmed = secretStr.trim();
  const raw = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? new Uint8Array(JSON.parse(trimmed))
    : base58Decode(trimmed);
  if (raw.length !== 64 && raw.length !== 32) {
    throw new Error('Invalid treasury secret key length');
  }
  return keypairFromSeed(raw.slice(0, 32));
}

/**
 * Builds and dual-signs a Solana Legacy Transaction containing:
 *   1. ComputeBudgetProgram.setComputeUnitPrice(priorityMicroLamports)
 *   2. MemoProgram("SRD-V1:<contentHash>|<pda>") signed by recipient identity
 */
export async function buildSignedMemoTransaction({
  treasury,
  user,
  contentHash,
  recentBlockhash,
  priorityMicroLamports = 20000
}) {
  const sameSigner = treasury.pda === user.pda;
  const computeBudgetBytes = base58Decode(COMPUTE_BUDGET_PROGRAM_ID);
  const memoProgramBytes = base58Decode(MEMO_PROGRAM_ID);
  const blockhashBytes = base58Decode(recentBlockhash);

  if (blockhashBytes.length !== 32) {
    throw new Error('Invalid recentBlockhash length');
  }

  // Account keys ordered per Solana Legacy Message spec:
  // [writable signers, readonly signers, writable non-signers, readonly non-signers]
  const accountKeys = sameSigner
    ? [treasury.publicKeyBytes, computeBudgetBytes, memoProgramBytes]
    : [treasury.publicKeyBytes, user.publicKeyBytes, computeBudgetBytes, memoProgramBytes];

  const header = new Uint8Array([
    sameSigner ? 1 : 2, // numRequiredSignatures
    sameSigner ? 0 : 1, // numReadonlySignedAccounts
    2                   // numReadonlyUnsignedAccounts
  ]);

  const userIndex = sameSigner ? 0 : 1;
  const computeBudgetIndex = sameSigner ? 1 : 2;
  const memoProgramIndex = sameSigner ? 2 : 3;

  // Instruction 1: ComputeBudget SetComputeUnitPrice (discriminator 0x03 + u64 LE)
  const priorityData = concatBytes(new Uint8Array([0x03]), encodeU64LE(priorityMicroLamports));
  const ix1 = concatBytes(
    new Uint8Array([computeBudgetIndex]),
    encodeCompactU16(0), // no accounts
    encodeCompactU16(priorityData.length),
    priorityData
  );

  // Instruction 2: Memo ("SRD-V1:<contentHash>|<pda>") with user as signer
  const memoBytes = new TextEncoder().encode(`SRD-V1:${contentHash}|${user.pda}`);
  const ix2 = concatBytes(
    new Uint8Array([memoProgramIndex]),
    encodeCompactU16(1),
    new Uint8Array([userIndex]),
    encodeCompactU16(memoBytes.length),
    memoBytes
  );

  const message = concatBytes(
    header,
    encodeCompactU16(accountKeys.length),
    ...accountKeys,
    blockhashBytes,
    encodeCompactU16(2), // 2 instructions
    ix1,
    ix2
  );

  const treasurySig = new Uint8Array(
    await crypto.subtle.sign('Ed25519', treasury.privateKey, message)
  );
  const signatures = [treasurySig];
  if (!sameSigner) {
    const userSig = new Uint8Array(
      await crypto.subtle.sign('Ed25519', user.privateKey, message)
    );
    signatures.push(userSig);
  }

  const wireTx = concatBytes(
    encodeCompactU16(signatures.length),
    ...signatures,
    message
  );

  return {
    wireTx,
    base64Tx: bytesToBase64(wireTx),
    signature: base58Encode(treasurySig),
    message
  };
}

async function rpcCall(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12000)
  });
  if (!res.ok) {
    throw new Error(`RPC HTTP ${res.status}`);
  }
  const json = await res.json();
  if (json.error) {
    const err = new Error(json.error.message || 'Solana RPC Error');
    err.logs = json.error.data?.logs || [];
    throw err;
  }
  return json.result;
}

export async function broadcastMemo({
  rpcUrl,
  treasury,
  user,
  contentHash,
  priorityMicroLamports = 20000
}) {
  const latest = await rpcCall(rpcUrl, 'getLatestBlockhash', [{ commitment: 'finalized' }]);
  const blockhash = latest?.value?.blockhash;
  if (!blockhash) throw new Error('Failed to fetch latest blockhash');

  const signed = await buildSignedMemoTransaction({
    treasury,
    user,
    contentHash,
    recentBlockhash: blockhash,
    priorityMicroLamports
  });

  const txSig = await rpcCall(rpcUrl, 'sendTransaction', [
    signed.base64Tx,
    { encoding: 'base64', skipPreflight: false, maxRetries: 3 }
  ]);

  return { signature: txSig || signed.signature };
}

/**
 * Checks a single transaction signature on Solana RPC.
 * Returns 'confirmed' | 'failed' | 'pending'.
 */
export async function checkSignatureStatus(rpcUrl, signature) {
  const result = await rpcCall(rpcUrl, 'getSignatureStatuses', [
    [signature],
    { searchTransactionHistory: true }
  ]);
  const info = result?.value?.[0];
  if (!info) return 'pending';
  if (info.err) return 'failed';
  if (info.confirmationStatus === 'confirmed' || info.confirmationStatus === 'finalized') {
    return 'confirmed';
  }
  return 'pending';
}
