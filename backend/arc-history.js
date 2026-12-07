import { formatUnits, isAddress } from 'viem';
import { ARC_CHAIN_ID, ARC_EXPLORER, arcPublicClient, getArcReceipt } from './arc-rpc.js';

export async function indexedTransactions(address, { limit = 10, minBlock = 0n } = {}) {
  if (!isAddress(address, { strict: false })) throw Object.assign(new Error('Invalid Arc address.'), { status: 400 });
  const base = (process.env.ARC_EXPLORER_API || ARC_EXPLORER).replace(/\/$/, '');
  const url = new URL(base + '/api/v2/addresses/' + address + '/transactions');
  const signal = AbortSignal.timeout(4500);
  const items = [];
  do {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error('Arc transaction index is unavailable.');
    const page = await response.json();
    if (!Array.isArray(page.items)) throw new Error('Arc transaction index returned an invalid response.');
    for (const item of page.items) {
      if (item.block_number !== null && BigInt(item.block_number) < minBlock) return items;
      if (/^0x[\da-f]{64}$/i.test(item.hash)) items.push(item);
      if (items.length >= limit) return items;
    }
    if (!page.next_page_params || !page.items.length) return items;
    url.search = new URLSearchParams(page.next_page_params).toString();
  } while (!signal.aborted);
  throw new Error('Arc transaction index timed out.');
}

export async function getAddressHistory(address, limit) {
  if (!await arcPublicClient.getChainId()) throw new Error('Arc RPC is unavailable.');
  const items = await indexedTransactions(address, { limit });
  const transactions = [];
  // Bounded read concurrency prevents a large page from exhausting RPC quotas.
  for (let start = 0; start < items.length; start += 5) {
    transactions.push(...await Promise.all(items.slice(start, start + 5).map(async item => {
      const receipt = await getArcReceipt(item.hash).catch(() => null);
      return {
        txHash: item.hash,
        hash: item.hash,
        from: item.from?.hash,
        to: item.to?.hash,
        value: formatUnits(BigInt(item.value || '0'), 18),
        blockNumber: item.block_number,
        timestamp: item.timestamp,
        status: receipt ? (receipt.status === 'success' ? 'confirmed' : 'failed') : 'unverified',
        explorer: ARC_EXPLORER + '/tx/' + item.hash,
      };
    })));
  }
  return { address, chainId: ARC_CHAIN_ID, transactions };
}
