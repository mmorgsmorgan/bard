import { parseAbi, parseAbiItem } from 'viem';
import { arcPublicClient, getArcReceipt } from './arc-rpc.js';
import { AGENTIC_COMMERCE_ADDRESS, BARD_JOB_HOOK_ADDRESS, getJob } from './erc8183-client.js';
import { indexedTransactions } from './arc-history.js';
import { operationError } from './chain-operations.js';
import { decodeEventLog } from 'viem';

const counterAbi = parseAbi(['function jobCounter() view returns (uint256)']);
const fundedEvent = parseAbiItem('event JobFunded(uint256 indexed jobId, address indexed client, uint256 amount)');
const sameAddress = (a, b) => a?.toLowerCase() === b?.toLowerCase();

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
  if (count > 250n) throw operationError('A verified on-chain job ID is needed to recover this pre-upgrade funding record.', 'legacy_recovery_required');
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
    return receipt.logs.some(log => {
      if (!sameAddress(log.address, AGENTIC_COMMERCE_ADDRESS)) return false;
      try {
        const { args } = decodeEventLog({ abi: [fundedEvent], topics: log.topics, data: log.data });
        return args.jobId === BigInt(jobId) && sameAddress(args.client, wallet) && args.amount === amount;
      } catch { return false; }
    });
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
