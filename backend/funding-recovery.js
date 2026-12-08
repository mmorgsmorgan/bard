import { decodeEventLog, parseAbi, parseAbiItem } from 'viem';
import { arcPublicClient, getArcReceipt } from './arc-rpc.js';
import { AGENTIC_COMMERCE_ADDRESS, BARD_JOB_HOOK_ADDRESS, USDC_ADDRESS, getJob } from './erc8183-client.js';
import { indexedTransactions } from './arc-history.js';
import { confirmTrackedStep, operationError } from './chain-operations.js';
import { jobIdFromReceipt } from './escrow-service.js';

const counterAbi = parseAbi(['function jobCounter() view returns (uint256)']);
const fundedEvent = parseAbiItem('event JobFunded(uint256 indexed jobId, address indexed client, uint256 amount)');
const transferEvent = parseAbiItem('event Transfer(address indexed from,address indexed to,uint256 value)');
const sameAddress = (a, b) => a?.toLowerCase() === b?.toLowerCase();

export function hasLegacyFunding(bounty, operation) {
  return operation ? operation.request.fundingFlow !== 'wallet'
    : Boolean(bounty.onchain_job_id || bounty.escrow_status === 'funding');
}

export async function reconcileLegacyFundingSteps(db, operation) {
  const { rows } = await db.query(`
    SELECT id,step,signer,hash,nonce,status,prepared_at,broadcast_at
    FROM chain_operation_transactions
    WHERE operation_id=$1 AND wallet_request_id IS NULL AND status IN ('prepared','broadcast')
    ORDER BY id`, [operation.id]);
  for (const row of rows) {
    const receipt = await getArcReceipt(row.hash);
    if (receipt) {
      if (!sameAddress(receipt.from, row.signer)) throw operationError('The saved transaction signer does not match Arc.', 'legacy_signer_mismatch');
      try {
        await confirmTrackedStep(db, { id:operation.id, step:row.step, primary:row.step==='fund' }, row, receipt);
      } catch (error) {
        if (!error.reverted) throw error;
      }
      continue;
    }
    const [seen, latest, pending] = await Promise.all([
      arcPublicClient.getTransaction({ hash:row.hash }).catch(error => {
        if (error.name === 'TransactionNotFoundError') return null;
        throw error;
      }),
      arcPublicClient.getTransactionCount({ address:row.signer, blockTag:'latest' }),
      arcPublicClient.getTransactionCount({ address:row.signer, blockTag:'pending' }),
    ]);
    const matured = Date.now() - new Date(row.broadcast_at || row.prepared_at).getTime() >= 120_000;
    if (seen?.blockNumber != null || (latest <= row.nonce && (seen || pending !== row.nonce || latest !== row.nonce || !matured))) {
      throw operationError('Waiting for the earlier escrow transaction to settle on Arc.', 'legacy_transaction_pending', 202);
    }
    // An unsigned replacement uses the original nonce while it is still available.
    // Even if the earlier transaction resurfaces, only one can execute.
    await db.query("UPDATE chain_operation_transactions SET status='superseded',signed_transaction=NULL WHERE id=$1", [row.id]);
  }
}

export async function recoverLegacyJob({ creator, evaluator, terms, oldTimestamp, suppliedId }) {
  const matches = async id => {
    const job = await getJob(id);
    return sameAddress(job.client, creator) && sameAddress(job.evaluator, evaluator)
      && sameAddress(job.hook, BARD_JOB_HOOK_ADDRESS)
      && job.description === terms.message.taskSpecHash && BigInt(job.expiredAt) === BigInt(terms.message.expiresAt);
  };
  if (suppliedId) {
    if (await matches(suppliedId)) return suppliedId;
    throw operationError('The supplied escrow job does not match the signed bounty.', 'legacy_job_mismatch');
  }
  const [count, latest, pending] = await Promise.all([
    arcPublicClient.readContract({ address: AGENTIC_COMMERCE_ADDRESS, abi: counterAbi, functionName: 'jobCounter' }),
    arcPublicClient.getTransactionCount({ address: creator, blockTag: 'latest' }),
    arcPublicClient.getTransactionCount({ address: creator, blockTag: 'pending' }),
  ]);
  if (count > 250n) {
    const candidates = await indexedTransactions(creator, { limit:100 });
    const matching = [];
    for (const item of candidates) {
      if (!sameAddress(item.from?.hash,creator) || !sameAddress(item.to?.hash,AGENTIC_COMMERCE_ADDRESS)) continue;
      const receipt = await getArcReceipt(item.hash);
      if (receipt?.status !== 'success') continue;
      const id = await jobIdFromReceipt(receipt).catch(() => null);
      if (id !== null && await matches(id)) matching.push(String(id));
    }
    if (matching.length === 1) return matching[0];
    throw operationError('A verified on-chain job ID is needed to recover this earlier funding record.', 'legacy_recovery_required');
  }
  const found = [];
  for (let start = 1n; start <= count; start += 8n) {
    const ids = Array.from({ length: Number(count - start + 1n < 8n ? count - start + 1n : 8n) }, (_, i) => start + BigInt(i));
    const matching = await Promise.all(ids.map(matches));
    found.push(...ids.filter((_, i) => matching[i]));
  }
  if (found.length === 1) return String(found[0]);
  if (found.length > 1) throw operationError('Multiple on-chain jobs match the signed bounty. Provide the correct job ID.', 'legacy_recovery_required');
  if (!Number.isFinite(Date.parse(oldTimestamp)) || Date.now() - Date.parse(oldTimestamp) < 120_000 || pending !== latest) {
    throw operationError('The legacy creator wallet may still have a pending transaction. Check again for its on-chain job.', 'legacy_recovery_required');
  }
  return null;
}

export async function verifyLegacyFunding({ jobId, amount, wallet, hash }) {
  const verify = async candidate => {
    const receipt = await getArcReceipt(candidate);
    if (receipt?.status !== 'success' || !sameAddress(receipt.to, AGENTIC_COMMERCE_ADDRESS) || !sameAddress(receipt.from, wallet)) return false;
    const funded = receipt.logs.some(log => {
      if (!sameAddress(log.address, AGENTIC_COMMERCE_ADDRESS)) return false;
      try {
        const { args } = decodeEventLog({ abi: [fundedEvent], topics: log.topics, data: log.data });
        return args.jobId === BigInt(jobId) && sameAddress(args.client, wallet) && args.amount === amount;
      } catch { return false; }
    });
    if (!funded) return false;
    const deposited = receipt.logs.reduce((total, log) => {
      if (!sameAddress(log.address, USDC_ADDRESS)) return total;
      try {
        const { args } = decodeEventLog({ abi:[transferEvent], topics:log.topics, data:log.data });
        return sameAddress(args.from,wallet) && sameAddress(args.to,AGENTIC_COMMERCE_ADDRESS) ? total+args.value : total;
      } catch { return total; }
    }, 0n);
    return deposited === amount;
  };
  if (hash) {
    if (await verify(hash)) return hash;
    throw operationError('The supplied hash does not establish funding of this escrow job.', 'legacy_funding_receipt_unverified');
  }
  const latest = await arcPublicClient.getBlockNumber();
  const recent = await arcPublicClient.getLogs({
    address: AGENTIC_COMMERCE_ADDRESS, event: fundedEvent, args: { jobId: BigInt(jobId), client: wallet },
    fromBlock: latest > 1999n ? latest - 1999n : 0n, toBlock: latest,
  }).catch(() => []);
  for (const entry of recent) {
    if (await verify(entry.transactionHash)) return entry.transactionHash;
  }
  for (const item of await indexedTransactions(wallet, { limit: 100 })) {
    if (sameAddress(item.to?.hash, AGENTIC_COMMERCE_ADDRESS) && await verify(item.hash)) return item.hash;
  }
  throw operationError('Escrow is funded on-chain. Provide its original funding receipt to finish reconciliation.', 'legacy_funding_receipt_unverified');
}
