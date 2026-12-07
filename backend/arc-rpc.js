import { BaseError, createPublicClient, createWalletClient, custom, keccak256 } from 'viem';

export const ARC_CHAIN_ID = 5042002;
export const ARC_USDC = process.env.USDC_CONTRACT_ADDRESS || '0x3600000000000000000000000000000000000000';
export const ARC_EXPLORER = 'https://explorer.testnet.arc.io';
const publicEndpoints = [
  'https://rpc.testnet.arc.io',
  'https://rpc.blockdaemon.testnet.arc.io',
  'https://rpc.quicknode.testnet.arc.io',
];

export const ARC_CHAIN = {
  id: ARC_CHAIN_ID,
  name: 'Arc Testnet',
  nativeCurrency: { name: 'USD Coin', symbol: 'USDC', decimals: 18 },
  rpcUrls: { default: { http: publicEndpoints } },
  blockExplorers: { default: { name: 'Arc Explorer', url: ARC_EXPLORER } },
};

function configuredUrls(env) {
  const primary = env.ARC_TESTNET_RPC?.trim() || publicEndpoints[0];
  const local = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(primary);
  const fallbacks = env.ARC_TESTNET_RPC_FALLBACKS?.split(',') ?? (local ? [] : publicEndpoints);
  return [primary, ...fallbacks];
}

class ArcRpcUnavailableError extends BaseError {
  constructor() {
    super('Arc Testnet RPC is unavailable. Retry when connectivity is restored.');
    this.code = 'ARC_RPC_UNAVAILABLE';
    this.status = 503;
  }
}

export function arcRpcUnavailable(error) {
  for (let item = error; item; item = item.cause) {
    if (item.code === 'ARC_RPC_UNAVAILABLE') return true;
  }
  return false;
}

function providerFailure(error) {
  if ([-32011, -32005, -32601, -32004, 429, 401, 403].includes(error.code)) return true;
  if (error.code === 3 || error.data || /revert|insufficient funds|nonce too low|underpriced/i.test(error.message)) return false;
  return /rate.?limit|too many requests|request limit|too many blocks|block range|not supported|method not found|gateway|unavailable|timed? ?out|internal error|missing trie/i.test(error.message);
}

export function createArcRpc({
  urls = configuredUrls(process.env),
  timeoutMs = Math.min(5000, Math.max(250, Number(process.env.ARC_RPC_TIMEOUT_MS) || 2800)),
  fetchFn = globalThis.fetch,
} = {}) {
  const endpoints = Array.from(new Set(urls.map(value => value.trim()).filter(Boolean)), value => {
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol)) return { url: url.href, validUntil: 0, retryAt: 0 };
    } catch { /* A malformed endpoint cannot be used. */ }
    return null;
  }).filter(Boolean);
  let id = 0;

  async function call(endpoint, method, params, signal) {
    const requestId = ++id;
    let response;
    try {
      response = await fetchFn(endpoint.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
        redirect: 'error',
        signal,
      });
    } catch {
      throw new ArcRpcUnavailableError();
    }
    // Some nodes return standard JSON-RPC errors with HTTP 400/500. Preserve
    // execution errors when available so a revert cannot be retried as an outage.
    if ([401, 403, 404, 408, 429, 502, 503, 504].includes(response.status)) throw new ArcRpcUnavailableError();
    const data = await response.json().catch(() => null);
    if (data?.id !== requestId || (data.result === undefined && !data.error)) throw new ArcRpcUnavailableError();
    if (data.error) {
      const { code, message, data: errorData } = data.error;
      if (method === 'eth_sendRawTransaction' && /^(already known|known transaction)(?:\s|$)/i.test(message)) {
        return keccak256(params[0]);
      }
      if (providerFailure({ code, message, data: errorData })) throw new ArcRpcUnavailableError();
      // Node messages can echo calldata, raw transactions or provider URLs.
      // Preserve EVM error data for viem decoding and use fixed public messages.
      const reason = /revert/i.test(message) || code === 3 ? 'execution reverted'
        : /insufficient funds/i.test(message) ? 'insufficient funds'
        : /nonce too low/i.test(message) ? 'nonce too low'
        : /underpriced/i.test(message) ? 'replacement transaction underpriced'
        : 'Arc RPC rejected the request';
      throw Object.assign(new BaseError(reason), { code, data: errorData });
    }
    return data.result;
  }

  async function check(endpoint, signal) {
    const chain = await call(endpoint, 'eth_chainId', [], signal);
    if (typeof chain !== 'string' || !/^0x[\da-f]+$/i.test(chain) || Number(chain) !== ARC_CHAIN_ID) {
      throw new ArcRpcUnavailableError();
    }
    endpoint.validUntil = Date.now() + 60_000;
    endpoint.retryAt = 0;
    return ARC_CHAIN_ID;
  }

  async function request({ method, params = [] }) {
    const ready = endpoints.filter(endpoint => endpoint.retryAt <= Date.now());
    let missing = false;
    for (const endpoint of ready.length ? ready : endpoints) {
      const signal = AbortSignal.timeout(timeoutMs);
      let dispatched = false;
      try {
        if (endpoint.validUntil <= Date.now() || method === 'eth_chainId') {
          const chainId = await check(endpoint, signal);
          if (method === 'eth_chainId') return '0x' + chainId.toString(16);
        }
        dispatched = true;
        const result = await call(endpoint, method, params, signal);
        if (result !== null || !['eth_getTransactionByHash', 'eth_getTransactionReceipt'].includes(method)) return result;
        // Some public Arc providers prune older transaction lookups.
        missing = true;
      } catch (error) {
        if (!arcRpcUnavailable(error)) throw error;
        endpoint.validUntil = 0;
        endpoint.retryAt = Date.now() + 5000;
        if (dispatched && method === 'eth_sendTransaction') throw error;
      }
    }
    if (missing) return null;
    throw new ArcRpcUnavailableError();
  }

  return {
    transport: custom({ request }, { retryCount: 0, name: 'Arc Testnet RPC' }),
    async health() {
      const results = await Promise.allSettled(endpoints.map(endpoint => check(endpoint, AbortSignal.timeout(timeoutMs))));
      const available = results.filter(result => result.status === 'fulfilled').length;
      if (!available) return { status: 'unavailable', chainId: ARC_CHAIN_ID, code: 'ARC_RPC_UNAVAILABLE' };
      return { status: 'ok', chainId: ARC_CHAIN_ID, provider: results[0].status === 'fulfilled' ? 'primary' : 'fallback', available };
    },
  };
}

export const arcRpc = createArcRpc();
export const arcPublicClient = createPublicClient({
  chain: ARC_CHAIN,
  transport: arcRpc.transport,
  pollingInterval: 1000,
});

export function createArcWalletClient(account) {
  return createWalletClient({ account, chain: ARC_CHAIN, transport: arcRpc.transport });
}

export async function getArcReceipt(hash, client = arcPublicClient) {
  try {
    return await client.getTransactionReceipt({ hash });
  } catch (error) {
    if (error.name === 'TransactionReceiptNotFoundError') return null;
    throw error;
  }
}
