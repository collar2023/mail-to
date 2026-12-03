/**
 * DeliveryStore — Single-source-of-truth D1 state machine for Global Digital Delivery.
 *
 * Lifecycle (4 states):
 *   pending -> broadcasting -> confirming -> claimed
 *
 * Design invariants ("Define Errors Out of Existence"):
 *   - Deliveries are created directly in 'pending' inside a single atomic
 *     POST /api/deliver request (no orphan 'preparing' rows, sender never sees OTP/salt).
 *   - OTP verification NEVER mutates status before succeeding and shares a single
 *     MAX_OTP_ATTEMPTS budget across both /api/download and /api/claim.
 *   - Confirmations use read-repair on status queries instead of DO waitUntil loops.
 */

const MAX_OTP_ATTEMPTS = 5;
const BROADCAST_STALE_MS = 30_000;
const CONFIRM_EXPIRE_MS = 120_000;

export class DeliveryStore {
  constructor(db) {
    this.db = db;
    this._schemaReady = false;
  }

  async ensureSchema() {
    if (this._schemaReady) return;
    await this.db.prepare(`
      CREATE TABLE IF NOT EXISTS deliveries (
        pda             TEXT PRIMARY KEY,
        recipient_email TEXT NOT NULL,
        content_hash    TEXT NOT NULL,
        otp_hash        TEXT NOT NULL,
        upload_token    TEXT,
        status          TEXT NOT NULL,
        attempts        INTEGER NOT NULL DEFAULT 0,
        tx_signature    TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        uploaded_at     INTEGER,
        read_at         INTEGER,
        signed_at       INTEGER
      )
    `).run();
    this._schemaReady = true;
  }

  async createPendingDelivery({ pda, recipientEmail, contentHash, otpHash, now = Date.now() }) {
    await this.ensureSchema();
    await this.db.prepare(`
      INSERT INTO deliveries (
        pda, recipient_email, content_hash, otp_hash,
        status, attempts, created_at, updated_at, uploaded_at
      ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)
    `).bind(pda, recipientEmail, contentHash, otpHash, now, now, now).run();
  }

  async deleteDelivery(pda) {
    await this.ensureSchema();
    await this.db.prepare('DELETE FROM deliveries WHERE pda = ? AND status = ?')
      .bind(pda, 'pending').run();
  }

  async getByPda(pda) {
    await this.ensureSchema();
    return this.db.prepare('SELECT * FROM deliveries WHERE pda = ?').bind(pda).first();
  }

  /**
   * Idempotently stamps read_at on first authorized decryption/download.
   */
  async recordFirstRead(pda, now = Date.now()) {
    await this.ensureSchema();
    await this.db.prepare(`
      UPDATE deliveries
      SET read_at = ?, updated_at = ?
      WHERE pda = ? AND read_at IS NULL
    `).bind(now, now, pda).run();
  }

  /**
   * Verifies OTP for payload download, sharing the same MAX_OTP_ATTEMPTS budget
   * as /api/claim to prevent brute-forcing 6-digit OTPs via /api/download.
   */
  async verifyDownloadOtp(pda, inputOtpHash, now = Date.now()) {
    await this.ensureSchema();
    const row = await this.getByPda(pda);
    if (!row) return { ok: false, code: 'NOT_FOUND', httpStatus: 404 };
    if (row.status === 'claimed') return { ok: true, row };
    if (row.attempts >= MAX_OTP_ATTEMPTS) {
      return { ok: false, code: 'MAX_ATTEMPTS_EXCEEDED', httpStatus: 403 };
    }
    if (inputOtpHash !== row.otp_hash) {
      await this.db.prepare(`
        UPDATE deliveries
        SET attempts = attempts + 1, updated_at = ?
        WHERE pda = ? AND status = 'pending'
      `).bind(now, pda).run();
      return {
        ok: false,
        code: 'INVALID_OTP',
        httpStatus: 403,
        remainingAttempts: Math.max(0, MAX_OTP_ATTEMPTS - (row.attempts + 1))
      };
    }
    await this.recordFirstRead(pda, now);
    return { ok: true, row };
  }

  /**
   * Verifies OTP and identity BEFORE mutating status, then atomically acquires
   * the 'broadcasting' lock via SQL CAS.
   */
  async verifyAndAcquireBroadcast({ pda, inputOtpHash, expectedPda, now = Date.now() }) {
    await this.ensureSchema();
    const row = await this.getByPda(pda);
    if (!row) return { ok: false, code: 'INVALID_PDA', httpStatus: 404 };

    if (row.status === 'claimed') {
      return { ok: false, code: 'ALREADY_CLAIMED', httpStatus: 200, row };
    }
    if (row.status === 'confirming' || row.status === 'broadcasting') {
      if (row.status === 'broadcasting' && now - row.updated_at > BROADCAST_STALE_MS) {
        await this.rollbackToPending(pda, now);
      } else {
        return { ok: false, code: 'TX_PROCESSING', httpStatus: 409, row };
      }
    }
    if (row.status !== 'pending' && row.status !== 'broadcasting') {
      return { ok: false, code: 'INVALID_STATUS', httpStatus: 403 };
    }
    if (row.attempts >= MAX_OTP_ATTEMPTS) {
      return { ok: false, code: 'MAX_ATTEMPTS_EXCEEDED', httpStatus: 403 };
    }

    if (inputOtpHash !== row.otp_hash) {
      await this.db.prepare(`
        UPDATE deliveries
        SET attempts = attempts + 1, updated_at = ?
        WHERE pda = ? AND status = 'pending'
      `).bind(now, pda).run();
      return {
        ok: false,
        code: 'INVALID_OTP',
        httpStatus: 403,
        remainingAttempts: Math.max(0, MAX_OTP_ATTEMPTS - (row.attempts + 1))
      };
    }

    if (expectedPda !== pda) {
      return { ok: false, code: 'KEY_MISMATCH_SECURITY_ALERT', httpStatus: 403 };
    }

    const lockRes = await this.db.prepare(`
      UPDATE deliveries
      SET status = 'broadcasting', updated_at = ?
      WHERE pda = ? AND status = 'pending'
    `).bind(now, pda).run();

    if ((lockRes.meta?.changes || 0) !== 1) {
      return { ok: false, code: 'TX_PROCESSING', httpStatus: 409 };
    }

    return { ok: true, row };
  }

  async markConfirming(pda, txSignature, now = Date.now()) {
    await this.ensureSchema();
    await this.db.prepare(`
      UPDATE deliveries
      SET status = 'confirming', tx_signature = ?, signed_at = ?, updated_at = ?
      WHERE pda = ? AND status = 'broadcasting'
    `).bind(txSignature, now, now, pda).run();
  }

  async markClaimed(pda, now = Date.now()) {
    await this.ensureSchema();
    await this.db.prepare(`
      UPDATE deliveries
      SET status = 'claimed', updated_at = ?
      WHERE pda = ? AND status IN ('confirming', 'broadcasting')
    `).bind(now, pda).run();
  }

  async rollbackToPending(pda, now = Date.now()) {
    await this.ensureSchema();
    await this.db.prepare(`
      UPDATE deliveries
      SET status = 'pending', tx_signature = NULL, signed_at = NULL, updated_at = ?
      WHERE pda = ? AND status IN ('broadcasting', 'confirming')
    `).bind(now, pda).run();
  }

  /**
   * Read-repair status query:
   *  - If status === 'confirming', queries checkTxFn(tx_signature) and promotes
   *    to 'claimed' on confirmation, or rolls back to 'pending' on failure/expiry.
   *  - If status === 'broadcasting' is stale (>30s), heals back to 'pending'.
   */
  async getWithReadRepair(pda, checkTxFn, now = Date.now()) {
    const row = await this.getByPda(pda);
    if (!row) return null;

    if (row.status === 'broadcasting' && now - row.updated_at > BROADCAST_STALE_MS) {
      await this.rollbackToPending(pda, now);
      return this.getByPda(pda);
    }

    if (row.status === 'confirming' && row.tx_signature && typeof checkTxFn === 'function') {
      try {
        const txState = await checkTxFn(row.tx_signature);
        if (txState === 'confirmed') {
          await this.markClaimed(pda, now);
          return this.getByPda(pda);
        }
        if (txState === 'failed' || (now - row.updated_at > CONFIRM_EXPIRE_MS)) {
          await this.rollbackToPending(pda, now);
          return this.getByPda(pda);
        }
      } catch (e) {
        console.error('[ReadRepair] RPC check failed:', e.message);
      }
    }

    return row;
  }

  /**
   * Projects a public-safe DTO (never exposes otp_hash or upload_token).
   */
  static toPublicView(row) {
    if (!row) return null;
    return {
      pda: row.pda,
      recipient_email: row.recipient_email,
      content_hash: row.content_hash,
      status: row.status,
      tx_signature: row.tx_signature || null,
      created_at: row.created_at,
      uploaded_at: row.uploaded_at || null,
      read_at: row.read_at || null,
      signed_at: row.signed_at || null
    };
  }
}
