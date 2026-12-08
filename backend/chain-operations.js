import { randomUUID } from 'node:crypto';
import { keccak256 } from 'viem';
import { ARC_CHAIN_ID, arcPublicClient, getArcReceipt } from './arc-rpc.js';

export const chainOperationSchema = `
CREATE TABLE IF NOT EXISTS chain_operations (
  id UUID PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('funding','identity','faucet')),
  subject_id TEXT NOT NULL, agent_id TEXT NOT NULL, request_key TEXT NOT NULL,
  request JSONB NOT NULL DEFAULT '{}', result JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN (
    'created','intent_recorded','processing','gas_estimation_failed','not_broadcast',
    'broadcast','pending','confirmed','failed','reconciliation_required')),
  tx_hash TEXT, job_id TEXT, step TEXT, error TEXT, error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(), broadcast_at TIMESTAMPTZ, confirmed_at TIMESTAMPTZ,
  UNIQUE (kind, subject_id, request_key)
);
CREATE INDEX IF NOT EXISTS chain_operations_due ON chain_operations (available_at)
  WHERE status IN ('created','processing','broadcast','pending');
CREATE TABLE IF NOT EXISTS chain_operation_transactions (
  id BIGSERIAL PRIMARY KEY, operation_id UUID NOT NULL REFERENCES chain_operations(id),
  step TEXT NOT NULL, signer TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, nonce INTEGER NOT NULL,
  signed_transaction TEXT, status TEXT NOT NULL CHECK (status IN ('prepared','broadcast','confirmed','reverted','superseded')),
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT now(), broadcast_at TIMESTAMPTZ, confirmed_at TIMESTAMPTZ,
  CHECK (status NOT IN ('prepared','broadcast') OR signed_transaction IS NOT NULL)
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='chain_operation_transactions'::regclass
       AND conname='chain_operation_transactions_status_check' AND pg_get_constraintdef(oid) NOT LIKE '%superseded%') THEN
    ALTER TABLE chain_operation_transactions DROP CONSTRAINT chain_operation_transactions_status_check;
    ALTER TABLE chain_operation_transactions ADD CONSTRAINT chain_operation_transactions_status_check
      CHECK (status IN ('prepared','broadcast','confirmed','reverted','superseded'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS chain_operation_step ON chain_operation_transactions (operation_id, step, id DESC);
ALTER TABLE chain_operation_transactions ADD COLUMN IF NOT EXISTS wallet_request_id UUID;
CREATE UNIQUE INDEX IF NOT EXISTS chain_wallet_request ON chain_operation_transactions (wallet_request_id)
  WHERE wallet_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS chain_one_unresolved_tx_per_signer
  ON chain_operation_transactions (signer) WHERE status IN ('prepared','broadcast');
CREATE UNIQUE INDEX IF NOT EXISTS chain_faucet_confirmed_hash ON chain_operations (tx_hash)
  WHERE kind = 'faucet' AND tx_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS chain_identity_hash ON chain_operations (tx_hash)
  WHERE kind = 'identity' AND tx_hash IS NOT NULL;
`;

export function operationError(message, code, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

export async function getOperation(db, kind, subjectId, requestKey = 'default', { lock = false } = {}) {
  return (await db.query(
    `SELECT * FROM chain_operations WHERE kind=$1 AND subject_id=$2 AND request_key=$3${lock ? ' FOR UPDATE' : ''}`,
    [kind, subjectId, requestKey],
  )).rows[0];
}

export async function createOperation(db, { kind, subjectId, agentId, requestKey = 'default', request = {}, status = 'created', jobId = null }) {
  const { rows } = await db.query(`
    INSERT INTO chain_operations(id,kind,subject_id,agent_id,request_key,request,status,job_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (kind,subject_id,request_key) DO NOTHING RETURNING *`,
  [randomUUID(), kind, subjectId, agentId, requestKey, request, status, jobId]);
  return rows[0] ?? await getOperation(db, kind, subjectId, requestKey);
}

export async function updateOperation(db, id, {
  status, step, txHash, jobId, error = null, code = null, result = {},
  nextMs = 0, broadcastAt = null, confirmedAt = null,
}) {
  return (await db.query(`
    UPDATE chain_operations SET status=$2, step=COALESCE($3,step), tx_hash=COALESCE($4,tx_hash),
      job_id=COALESCE($5,job_id), error=$6, error_code=$7, result=result || $8::jsonb,
      available_at=now()+$9::integer*interval '1 millisecond', updated_at=now(),
      broadcast_at=COALESCE(broadcast_at,$10), confirmed_at=COALESCE(confirmed_at,$11)
    WHERE id=$1 RETURNING *`,
  [id, status, step, txHash, jobId, error, code, result, nextMs, broadcastAt, confirmedAt])).rows[0];
}

export function operationStatus(op) {
  return {
    operationId: op.id,
    status: op.status,
    success: op.status === 'confirmed',
    txHash: op.tx_hash,
    step: op.step,
    error: op.error ?? undefined,
    code: op.error_code ?? undefined,
    createdAt: op.created_at,
    broadcastAt: op.broadcast_at,
    confirmedAt: op.confirmed_at,
  };
}

export async function readStep(db, id, step) {
  return (await db.query(`
    SELECT * FROM chain_operation_transactions WHERE operation_id=$1 AND step=$2 ORDER BY id DESC LIMIT 1`,
  [id, step])).rows[0];
}

export async function assertSignerAvailable(db, address) {
  const { rowCount } = await db.query(`
    SELECT 1 FROM chain_operation_transactions WHERE signer=$1 AND status IN ('prepared','broadcast')`,
  [address.toLowerCase()]);
  if (rowCount) throw operationError('This wallet has an unresolved transaction. Retry after it is reconciled.', 'arc_wallet_pending');
}

export async function prepareTrackedStep(db, track, account, tx, plan) {
  const nextNonce = await arcPublicClient.getTransactionCount({ address: account.address, blockTag: 'pending' });
  const nonce = track.nonce ?? nextNonce;
  if (nonce !== nextNonce) throw operationError('The wallet nonce changed. Recheck escrow status before authorizing.', 'wallet_nonce_changed');
  const raw = await account.signTransaction({
    chainId: ARC_CHAIN_ID, type: 'legacy', nonce, to: tx.to, data: tx.data, value: tx.value,
    gas: plan.gasLimit, gasPrice: plan.bufferedGasPrice,
  });
  return (await db.query(`
    INSERT INTO chain_operation_transactions(operation_id,step,signer,hash,nonce,signed_transaction,status,wallet_request_id)
    VALUES($1,$2,$3,$4,$5,$6,'prepared',$7) RETURNING *`,
  [track.id, track.step, account.address.toLowerCase(), keccak256(raw), nonce, raw, track.walletRequestId])).rows[0];
}

export function pendingTransaction(step) {
  return operationError(
    step.status === 'broadcast' ? 'Transaction broadcast. Waiting for its receipt.' : 'Submission outcome is pending. The saved signed transaction will be reconciled.',
    'arc_transaction_pending', 202,
  );
}

async function acknowledge(db, track, step) {
  const now = new Date();
  const { rows: [updated] } = await db.query(`
    UPDATE chain_operation_transactions SET status='broadcast',broadcast_at=COALESCE(broadcast_at,$2)
    WHERE id=$1 AND status IN ('prepared','broadcast') RETURNING *`, [step.id, now]);
  if (updated) await updateOperation(db, track.id, {
    status: 'broadcast', step: track.step,
    txHash: track.primary ? step.hash : undefined, broadcastAt: track.primary ? updated.broadcast_at : null,
  });
  return updated ?? step;
}

export async function confirmTrackedStep(db, track, step, receipt) {
  if (!receipt) return null;
  if (step.status === 'prepared') await acknowledge(db, track, step);
  const reverted = receipt.status !== 'success';
  await db.query(`
    UPDATE chain_operation_transactions SET status=$2,signed_transaction=NULL,confirmed_at=COALESCE(confirmed_at,now())
    WHERE id=$1`, [step.id, reverted ? 'reverted' : 'confirmed']);
  if (reverted) {
    const error = operationError('The transaction reverted on Arc Testnet.', 'arc_transaction_reverted');
    error.reverted = true;
    throw error;
  }
  return { txHash: step.hash, receipt };
}

export async function broadcastTrackedStep(db, track, step) {
  try {
    const hash = await arcPublicClient.sendRawTransaction({ serializedTransaction: step.signed_transaction });
    if (hash.toLowerCase() !== step.hash) throw new Error('Arc returned a different transaction hash.');
  } catch {
    // The response can be lost even though the node accepted the bytes. Reuse
    // those exact bytes on restart and never sign a replacement automatically.
    return await confirmTrackedStep(db, track, step, await getArcReceipt(step.hash)) ?? Promise.reject(pendingTransaction(step));
  }
  const broadcast = await acknowledge(db, track, step);
  const receipt = await arcPublicClient.waitForTransactionReceipt({
    hash: step.hash, timeout: 5000, checkReplacement: false,
  }).catch(() => null);
  return await confirmTrackedStep(db, track, broadcast, receipt) ?? Promise.reject(pendingTransaction(broadcast));
}

export async function operationTransactions(db, id) {
  const { rows } = await db.query(`
    SELECT DISTINCT ON (step) step,hash,status,broadcast_at FROM chain_operation_transactions
    WHERE operation_id=$1 AND status<>'superseded' ORDER BY step,id DESC`, [id]);
  return rows;
}
