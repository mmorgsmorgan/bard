import { decodeEventLog, formatUnits, isAddress } from 'viem';
import { ARC_CHAIN_ID, ARC_EXPLORER, ARC_USDC, arcPublicClient, getArcReceipt } from './arc-rpc.js';
import { indexedTransactions } from './arc-history.js';
import { ERC20_ABI } from './achswap.js';
import { createOperation, operationError, operationStatus, updateOperation } from './chain-operations.js';

const pending = ['created', 'processing', 'pending', 'broadcast', 'reconciliation_required'];
const faucetSenders = new Set((process.env.CIRCLE_ARC_FAUCET_SENDERS ?? '0x83830afa8726721db6a38ed47b0935e30d926e06')
  .split(',').map(address => address.trim().toLowerCase()).filter(address => isAddress(address, { strict: false })));
// Circle acknowledges a request with HTTP 204 and uses multiple senders. Match
// its standard Arc drip against a new, independently verified transfer when
// it does not give us a hash. The receipt remains the source of the amount.
const standardNativeDrip = 20_000_000_000_000_000_000n;

export async function requestFaucetClaim(db, agent, wallet, key) {
  await db.query('BEGIN');
  try {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['faucet:' + wallet]);
    const { rows: [existing] } = await db.query(`
      SELECT * FROM chain_operations WHERE kind='faucet' AND subject_id=$1
        AND (request_key=$2 OR status=ANY($3) OR created_at>now()-interval '1 hour')
      ORDER BY (request_key=$2) DESC,created_at DESC LIMIT 1`, [wallet, key, pending]);
    if (existing && existing.agent_id !== agent.id) throw operationError('This wallet already has a faucet claim.', 'faucet_wallet_claim_exists');
    const claim = existing ?? await createOperation(db, {
      kind: 'faucet', subjectId: wallet, agentId: agent.id, requestKey: key,
    });
    await db.query('COMMIT');
    return claim;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export function describeFaucet(op) {
  return {
    ...operationStatus(op),
    claimId: op.id,
    accepted: op.result.providerAccepted === true,
    chain: 'ARC-TESTNET',
    chainId: ARC_CHAIN_ID,
    token: 'USDC',
    tokenContract: ARC_USDC,
    walletAddress: op.subject_id,
    amountCredited: op.result.amount ?? null,
    attribution: op.result.attribution ?? null,
    explorer: op.tx_hash ? ARC_EXPLORER + '/tx/' + op.tx_hash : null,
  };
}

export function faucetCredit(tx, receipt, wallet, minBlock, knownSenders = faucetSenders) {
  if (receipt?.status !== 'success' || receipt.blockNumber < minBlock ||
      !knownSenders.has(tx?.from?.toLowerCase()) || tx.hash !== receipt.transactionHash) return null;
  if (tx.to?.toLowerCase() === wallet && tx.input === '0x' && tx.value > 0n) return formatUnits(tx.value, 18);
  const credits = receipt.logs.flatMap(log => {
    if (log.address.toLowerCase() !== ARC_USDC.toLowerCase()) return [];
    try {
      const { args } = decodeEventLog({ abi: ERC20_ABI, eventName: 'Transfer', data: log.data, topics: log.topics });
      return args.to.toLowerCase() === wallet ? [args.value] : [];
    } catch { return []; }
  });
  const value = credits.reduce((total, amount) => total + amount, 0n);
  return value > 0n ? formatUnits(value, 6) : null;
}

export function matchAcknowledgedDrip(items, wallet, minBlock) {
  const matching = items.filter(item => item.to?.hash?.toLowerCase() === wallet &&
    item.block_number != null && BigInt(item.block_number) >= minBlock &&
    BigInt(item.block_number) <= minBlock + 2400n && item.value === String(standardNativeDrip) && item.raw_input === '0x');
  return matching.length === 1 ? matching[0].hash : null;
}

export async function processFaucet(db, operation) {
  let details = operation.result;
  if (!details.startBlock) {
    const key = process.env.CIRCLE_API_KEY;
    if (!key) throw operationError('Circle Faucet credentials are unavailable.', 'faucet_not_configured');
    // A start block is written before the provider call. Any restart after
    // this point only looks for a receipt and cannot send a second claim.
    const startBlock = String(await arcPublicClient.getBlockNumber() + 1n);
    await updateOperation(db, operation.id, { status: 'processing', result: { startBlock }, nextMs: 15_000 });
    details = { startBlock };
    try {
      const endpoint = process.env.CIRCLE_FAUCET_URL || 'https://api.circle.com/v1/faucet/drips';
      const response = await fetch(endpoint, {
        method: 'POST', signal: AbortSignal.timeout(6500), redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, 'X-Request-Id': operation.id },
        body: JSON.stringify({ address: operation.subject_id, blockchain: 'ARC-TESTNET', usdc: true, native: false, eurc: false }),
      });
      if (!response.ok && response.status >= 400 && response.status < 500 && response.status !== 408) {
        await updateOperation(db, operation.id, {
          status: 'failed', code: 'circle_faucet_rejected', error: 'Circle Faucet rejected the claim (HTTP ' + response.status + ').',
        });
        return;
      }
      if (response.ok) {
        const body = response.status === 204 ? null : await response.json().catch(() => null);
        const candidate = body?.data?.txHash ?? body?.txHash ?? body?.data?.transactionHash;
        details = { ...details, providerAccepted: true, providerHash: /^0x[0-9a-f]{64}$/i.test(candidate) ? candidate.toLowerCase() : null };
      }
    } catch { /* Circle may have accepted a request whose response was lost. */ }
    await updateOperation(db, operation.id, { status: 'pending', result: details, nextMs: 3000 });
    return;
  }

  const minBlock = BigInt(details.startBlock);
  let candidates;
  let inferredHash;
  try {
    const indexed = await indexedTransactions(operation.subject_id, { limit: 50, minBlock });
    candidates = new Set([details.providerHash, ...indexed.filter(item => faucetSenders.has(item.from?.hash?.toLowerCase())).map(item => item.hash)].filter(Boolean));
    if (!candidates.size && details.providerAccepted) {
      inferredHash = matchAcknowledgedDrip(indexed, operation.subject_id, minBlock);
      if (inferredHash) candidates.add(inferredHash);
    }
  } catch {
    candidates = new Set(details.providerHash ? [details.providerHash] : []);
  }
  for (const hash of candidates) {
    const reused = (await db.query("SELECT 1 FROM chain_operations WHERE kind='faucet' AND id<>$1 AND tx_hash=$2", [operation.id, hash])).rowCount;
    if (reused) continue;
    const receipt = await getArcReceipt(hash);
    const tx = await arcPublicClient.getTransaction({ hash }).catch(error => {
      if (error.name === 'TransactionNotFoundError') return null;
      throw error;
    });
    const inferred = hash === inferredHash;
    const attributedSender = tx && (hash === details.providerHash ||
      (inferred && tx.to?.toLowerCase() === operation.subject_id && tx.input === '0x' && tx.value === standardNativeDrip &&
       receipt && receipt.blockNumber <= minBlock + 2400n));
    const senders = attributedSender ? new Set([tx.from.toLowerCase()]) : faucetSenders;
    const amount = faucetCredit(tx, receipt, operation.subject_id, minBlock, senders);
    if (amount) {
      const block = await arcPublicClient.getBlock({ blockNumber: receipt.blockNumber });
      await updateOperation(db, operation.id, {
        status: 'confirmed', txHash: hash, result: {
          amount, attribution: inferred ? 'circle_acknowledgment_and_matching_arc_transfer'
            : hash === details.providerHash ? 'circle_transaction_hash' : 'verified_faucet_sender',
        },
        broadcastAt: new Date(), confirmedAt: new Date(Number(block.timestamp) * 1000),
      });
      return;
    }
    if (hash === details.providerHash && tx && faucetSenders.has(tx.from?.toLowerCase()) &&
        tx.to?.toLowerCase() === operation.subject_id && tx.value > 0n) {
      if (receipt?.status === 'reverted') {
        await updateOperation(db, operation.id, { status: 'failed', txHash: hash, broadcastAt: new Date(), code: 'faucet_transfer_reverted', error: 'Circle’s transfer reverted on Arc Testnet.' });
        return;
      }
      if (!receipt) {
        await updateOperation(db, operation.id, { status: 'broadcast', txHash: hash, broadcastAt: new Date(), nextMs: 5000 });
        return;
      }
    }
  }
  const age = Date.now() - operation.created_at.getTime();
  await updateOperation(db, operation.id, {
    status: 'pending',
    error: age > 60 * 60_000 ? 'Circle’s transfer has not been independently verified.' : null,
    nextMs: age > 60 * 60_000 ? 60_000 : 5000,
  });
}
