import { randomUUID } from 'node:crypto';
import { numberToHex } from 'viem';
import { ARC_CHAIN_ID, arcPublicClient, arcRpcUnavailable, getArcReceipt } from './arc-rpc.js';
import { confirmTrackedStep, operationError, readStep, updateOperation } from './chain-operations.js';
import { estimateSelfPaidGas, sendAs } from './escrow-service.js';

const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const controlsWallet = (actor, address) => [actor.turnkey_address, actor.owner_wallet].some(wallet => sameAddress(wallet, address));

export function matchesFundingRequest(tx, request) {
  return tx && sameAddress(tx.from, request.from) && sameAddress(tx.to, request.to)
    && tx.input?.toLowerCase() === request.data.toLowerCase() && tx.value === BigInt(request.value)
    && (request.nonce == null || tx.nonce === request.nonce)
    && (tx.chainId == null || Number(tx.chainId) === ARC_CHAIN_ID);
}

export function walletRequestExpired(request) {
  return Boolean(request?.expiresAt && Date.parse(request.expiresAt) <= Date.now());
}

async function operationResult(db, id) {
  return (await db.query('SELECT result FROM chain_operations WHERE id=$1', [id])).rows[0].result;
}

async function clearWalletRequest(db, id) {
  await db.query(`UPDATE chain_operations SET result=result-'walletRequest'-'walletSubmission'-'walletBroadcastHash',
    updated_at=now() WHERE id=$1`, [id]);
}

export async function walletResponseRecorded(db, operation, actor, { transactionRequestId, suppliedHash, authorizeManaged }) {
  if (!suppliedHash && authorizeManaged !== true) return false;
  const { rows: [recorded] } = await db.query(`
    SELECT hash,signer,wallet_request_id FROM chain_operation_transactions
    WHERE operation_id=$1 AND status<>'superseded' AND (hash=$2 OR wallet_request_id=$3)
    ORDER BY (hash=$2) DESC NULLS LAST LIMIT 1`,
  [operation.id, suppliedHash, transactionRequestId]);
  if (!recorded) return false;
  if (!controlsWallet(actor, recorded.signer)) {
    throw operationError('This escrow step belongs to a different wallet.', 'wallet_authorization_owner', 403);
  }
  if ((suppliedHash && suppliedHash !== recorded.hash) ||
      (transactionRequestId && transactionRequestId !== recorded.wallet_request_id)) {
    throw operationError('The wallet result differs from the recorded transaction.', 'wallet_request_mismatch');
  }
  return true;
}

export async function queueWalletResponse(db, {
  operation, walletRequest, actor, transactionRequestId, suppliedHash, authorizeManaged, walletRejected,
}) {
  if (!controlsWallet(actor, walletRequest.from)) {
    throw operationError('This escrow step must be authorized by the requested wallet.', 'wallet_authorization_owner', 403);
  }
  if (transactionRequestId !== walletRequest.id) {
    throw operationError('The transaction request ID differs from the current escrow step.', 'wallet_request_mismatch');
  }
  const modes = Number(Boolean(suppliedHash)) + Number(authorizeManaged===true) + Number(walletRejected===true);
  if (modes !== 1) throw operationError('Submit one wallet action for the prepared step.', 'wallet_action_invalid', 400);
  if (authorizeManaged === true && !sameAddress(actor.turnkey_address,walletRequest.from)) {
    throw operationError('Approve this request in the connected wallet and submit its transaction hash.', 'wallet_external_required');
  }
  const prior = operation.result.walletSubmission;
  const mode = suppliedHash ? 'external' : 'managed';
  if (prior) {
    if (!walletRejected && prior.requestId===walletRequest.id && prior.mode===mode && (prior.hash||null)===suppliedHash) return operation;
    throw operationError('A submission is already being reconciled for this wallet request.', 'wallet_submission_pending');
  }
  if (authorizeManaged === true && walletRequestExpired(walletRequest)) {
    throw operationError('This wallet request expired. Check funding status for the current request.', 'wallet_request_expired');
  }
  if (walletRejected === true) {
    await clearWalletRequest(db,operation.id);
    await db.query(`INSERT INTO escrow_events(id,bounty_id,event_type,actor_wallet,actor_type,details,tx_hash,created_at)
      VALUES($1,$2,'funding_failed',$3,'agent','Wallet authorization rejected','',now()::text)`,
    [randomUUID(),operation.subject_id,walletRequest.from]);
    return updateOperation(db,operation.id,{
      status:'failed',step:walletRequest.step,code:'wallet_rejected',error:'The wallet rejected the transaction request.',
    });
  }
  return updateOperation(db,operation.id,{ status:'created',step:walletRequest.step,result:{
    walletSubmission:{ requestId:walletRequest.id, mode, hash:suppliedHash, submittedAt:new Date().toISOString() },
  } });
}

function pause() {
  return operationError('Wallet authorization is required for the prepared transaction.', 'wallet_authorization_required', 202);
}

export function walletFundingExecutor(db, operation, { amount, fee, expiresAt }) {
  return async ({ signer, transaction, step, repeatApproval = false }) => {
    const tracking = await readStep(db, operation.id, step);
    if (tracking?.status === 'confirmed' && !repeatApproval) {
      const receipt = await getArcReceipt(tracking.hash);
      if (!receipt) throw operationError('Escrow transaction is awaiting a receipt.', 'arc_transaction_pending', 202);
      if (receipt.status !== 'success') throw Object.assign(operationError('The escrow transaction reverted.', 'arc_transaction_reverted'), { reverted:true });
      return { txHash: tracking.hash, receipt };
    }
    if (tracking && ['prepared','broadcast'].includes(tracking.status)) {
      const receipt = await getArcReceipt(tracking.hash);
      if (!receipt) throw operationError('Escrow transaction is awaiting a receipt.', 'arc_transaction_pending', 202);
      return confirmTrackedStep(db, { id:operation.id, step, primary:step==='fund' }, tracking, receipt);
    }
    if (Date.now() >= expiresAt*1000) throw operationError('The signed funding deadline has passed.', 'escrow_expired');
    const result = await operationResult(db, operation.id);
    const existing = result.walletRequest;
    if (existing?.id && !walletRequestExpired(existing) && existing.step === step && sameAddress(existing.from, signer) &&
        sameAddress(existing.to, transaction.to) && existing.data === transaction.data) {
      await updateOperation(db, operation.id, { status:'intent_recorded', step, result:{ walletError:null } });
      throw pause();
    }
    const requiredUsdc = step === 'fund' ? amount : step === 'depositFee' ? fee : 0n;
    let nonce;
    if (step === 'createJob' || tracking?.status === 'superseded') {
      const [latest,pending] = await Promise.all([
        arcPublicClient.getTransactionCount({ address:signer, blockTag:'latest' }),
        arcPublicClient.getTransactionCount({ address:signer, blockTag:'pending' }),
      ]);
      const reserved = tracking?.status === 'superseded' ? tracking.nonce : existing?.nonce;
      if (reserved != null && latest <= reserved && pending !== latest) {
        throw operationError('Waiting for the original wallet transaction to settle before preparing a new request.', 'legacy_transaction_pending', 202);
      }
      nonce = pending;
    }
    const plan = await estimateSelfPaidGas(signer, transaction, { requiredUsdc, step });
    const walletRequest = {
      id: randomUUID(), step, chainId: ARC_CHAIN_ID, from:signer, to:transaction.to,
      data:transaction.data, value:numberToHex(transaction.value ?? 0n),
      gas:numberToHex(plan.gasLimit), gasPrice:numberToHex(plan.bufferedGasPrice), requiredUsdcUnits:String(requiredUsdc),
      expiresAt:new Date(Math.min(expiresAt*1000,Date.now()+15*60_000)).toISOString(),
      ...(nonce != null ? { nonce } : {}),
    };
    await updateOperation(db, operation.id, { status:'intent_recorded', step, result:{ walletRequest,walletError:null } });
    throw pause();
  };
}

export async function applyWalletSubmission(db, operation, { creatorWallet, authorize }) {
  const { walletRequest: request, walletSubmission: submission } = operation.result;
  if (!request || !submission || request.id !== submission.requestId) return;
  const primary = request.step === 'fund';
  const transaction = { to:request.to, data:request.data, value:BigInt(request.value) };
  if (submission.mode === 'managed') {
    try {
      await sendAs(request.from, transaction, request.step, {
        track:{ db, id:operation.id, step:request.step, primary, walletRequestId:request.id, nonce:request.nonce },
        authorize: sameAddress(request.from,creatorWallet) ? authorize : undefined,
        selfPaid:true,
        requiredUsdc:BigInt(request.requiredUsdcUnits || 0),
      });
    } catch (error) {
      if (error.reverted || error.stage === 'gas_estimation_failed' ||
          ['wallet_gas_insufficient','wallet_usdc_insufficient','wallet_nonce_changed'].includes(error.code)) {
        await clearWalletRequest(db,operation.id);
      } else if (!arcRpcUnavailable(error) && (await readStep(db, operation.id, request.step))?.wallet_request_id !== request.id) {
        await db.query("UPDATE chain_operations SET result=result-'walletSubmission' WHERE id=$1",[operation.id]);
      }
      throw error;
    }
    await clearWalletRequest(db, operation.id);
    return;
  }
  const tx = await arcPublicClient.getTransaction({ hash:submission.hash }).catch(error => {
    if (error.name === 'TransactionNotFoundError') return null;
    throw error;
  });
  if (!tx) {
    if (Date.now() - Date.parse(submission.submittedAt) > 10 * 60_000) {
      await db.query("UPDATE chain_operations SET result=result-'walletSubmission' WHERE id=$1",[operation.id]);
      await updateOperation(db, operation.id, { status:'intent_recorded', step:request.step, error:'The wallet transaction was not found on Arc Testnet.', code:'wallet_tx_not_found' });
      throw pause();
    }
    throw operationError('Waiting for the wallet transaction to be visible on Arc.', 'arc_transaction_pending', 202);
  }
  if (!matchesFundingRequest(tx, request)) {
    await db.query("UPDATE chain_operations SET result=result-'walletSubmission' WHERE id=$1",[operation.id]);
    await updateOperation(db, operation.id, { status:'intent_recorded', step:request.step, error:'This transaction does not match the approved escrow request.', code:'wallet_tx_mismatch' });
    throw pause();
  }
  const recorded = (await db.query('SELECT operation_id,step FROM chain_operation_transactions WHERE hash=$1',[submission.hash])).rows[0];
  if (recorded && (recorded.operation_id !== operation.id || recorded.step !== request.step)) {
    await db.query("UPDATE chain_operations SET result=result-'walletSubmission' WHERE id=$1",[operation.id]);
    await updateOperation(db, operation.id, { status:'intent_recorded', step:request.step, error:'This wallet transaction belongs to another escrow operation.', code:'wallet_tx_replayed' });
    throw pause();
  }
  await updateOperation(db, operation.id, {
    status:'broadcast',step:request.step,txHash:primary ? submission.hash : undefined,
    broadcastAt:primary ? new Date() : undefined,result:{walletBroadcastHash:submission.hash},
  });
  const receipt = await getArcReceipt(submission.hash);
  if (!receipt) throw operationError('Wallet transaction broadcast. Waiting for its Arc receipt.', 'arc_transaction_pending', 202);
  const status = receipt.status === 'success' ? 'confirmed' : 'reverted';
  const inserted = await db.query(`INSERT INTO chain_operation_transactions
    (operation_id,step,signer,hash,nonce,status,broadcast_at,confirmed_at,wallet_request_id)
    VALUES($1,$2,$3,$4,$5,$6,now(),now(),$7) ON CONFLICT(hash) DO UPDATE
    SET status=excluded.status,confirmed_at=excluded.confirmed_at,broadcast_at=excluded.broadcast_at,wallet_request_id=excluded.wallet_request_id
    WHERE chain_operation_transactions.status='superseded' AND chain_operation_transactions.operation_id=excluded.operation_id
      AND chain_operation_transactions.step=excluded.step`,
  [operation.id, request.step, request.from.toLowerCase(), submission.hash, tx.nonce, status, request.id]);
  if (!inserted.rowCount && !await walletResponseRecorded(db, operation, { owner_wallet:request.from }, {
    transactionRequestId:request.id, suppliedHash:submission.hash,
  })) {
    await clearWalletRequest(db, operation.id);
    await updateOperation(db, operation.id, {
      status:'intent_recorded', step:request.step, result:{ walletRequest:request },
      error:'This wallet transaction belongs to another escrow operation.', code:'wallet_tx_replayed',
    });
    throw pause();
  }
  await clearWalletRequest(db, operation.id);
  if (status === 'reverted') throw Object.assign(operationError('The wallet transaction reverted on Arc Testnet.', 'arc_transaction_reverted'), { reverted:true });
}
