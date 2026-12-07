import { decodeEventLog, encodeFunctionData, isAddress, parseAbi } from 'viem';
import { ARC_CHAIN_ID, ARC_EXPLORER, arcPublicClient, getArcReceipt } from './arc-rpc.js';
import { operationError, operationStatus, updateOperation } from './chain-operations.js';
import { getOrCreateAgentWallet, isTurnkeyEnabled } from './turnkey-wallet.js';
import { getWalletProvider } from './wallet-provider.js';
import { sendAs } from './escrow-service.js';
import { withMemo, MemoIds, ARC_MEMO_ADDRESS } from './arc-memo.js';

const identityRegistry = '0x8004A818BFB912233c491871b3d84c89A494BD9e';
const abi = parseAbi([
  'function register(string agentURI) returns (uint256)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
]);
const same = (a,b) => a?.toLowerCase() === b?.toLowerCase();

export function describeIdentity(op, agent) {
  const state = op ? operationStatus(op) : { status: 'not_started', success: false, txHash: null };
  const status = ['created', 'processing'].includes(state.status) ? 'pending'
    : ['not_broadcast', 'gas_estimation_failed', 'reconciliation_required'].includes(state.status) ? 'failed'
    : state.status;
  const wallet = agent.turnkey_address || agent.owner_wallet;
  return {
    ...state, status,
    turnkeyEnabled: isTurnkeyEnabled(),
    erc8004: {
      identityRegistry, chainId: ARC_CHAIN_ID,
      reputationRegistry: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
      validationRegistry: '0x8004Cb1BF31DAf7788923b405b754f57acEB4272',
      functionSignature: 'register(string)',
      metadataURI: op?.request.uri || null,
      txHash: state.txHash,
      turnkeyAddress: wallet || null,
      agentId: op?.result.identityId || null,
      explorer: state.txHash ? ARC_EXPLORER + '/tx/' + state.txHash : null,
      instruction: state.success ? 'Identity confirmed on Arc Testnet.'
        : status === 'intent_recorded' ? 'Call IdentityRegistry.register(metadataURI) from the agent wallet on Arc Testnet, then submit the transaction hash.'
        : undefined,
    },
  };
}

export function verifyRegistration(receipt, wallet, uri) {
  if (receipt.status !== 'success' || !same(receipt.from, wallet)
      || ![identityRegistry, ARC_MEMO_ADDRESS].some(address => same(receipt.to, address))) return null;
  for (const log of receipt.logs) {
    if (!same(log.address, identityRegistry)) continue;
    try {
      const { args } = decodeEventLog({ abi, eventName: 'Registered', topics: log.topics, data: log.data });
      if (same(args.owner, wallet) && args.agentURI === uri) return String(args.agentId);
    } catch { /* Unrelated registry event. */ }
  }
  return null;
}

export async function processIdentity(db, operation, { pool, afterConfirmed }) {
  let { rows: [agent] } = await db.query('SELECT * FROM agents WHERE id=$1', [operation.agent_id]);
  if (!agent || agent.status !== 'active') throw operationError('An active agent is required to mint an identity.', 'identity_agent_inactive');
  const { uri, externalHash } = operation.request;
  let wallet = agent.turnkey_address || agent.owner_wallet;
  let receipt;
  let hash = externalHash;
  if (hash) {
    if (!isAddress(wallet, { strict: false }) || /^0x0{40}$/i.test(wallet)) {
      throw operationError('Set up the agent wallet before submitting a mint transaction.', 'identity_wallet_required');
    }
    const prior = (await db.query("SELECT 1 FROM chain_operations WHERE kind='identity' AND id<>$1 AND tx_hash=$2", [operation.id, hash])).rowCount;
    if (prior) throw Object.assign(operationError('This identity transaction is already recorded.', 'identity_hash_in_use'), { reverted: true });
    receipt = await getArcReceipt(hash);
    if (!receipt) {
      const tx = await arcPublicClient.getTransaction({ hash }).catch(error => {
        if (error.name === 'TransactionNotFoundError') return null;
        throw error;
      });
      if (tx && same(tx.from, wallet) && [identityRegistry, ARC_MEMO_ADDRESS].some(address => same(tx.to, address))) {
        await updateOperation(db, operation.id, { status: 'broadcast', txHash: hash, broadcastAt: new Date(), nextMs: 4000 });
        return;
      }
      if (tx || Date.now() - operation.created_at.getTime() > 60 * 60_000) {
        await updateOperation(db, operation.id, { status: 'failed', error: 'No matching identity transaction was found.', code: 'identity_tx_unverified' });
        return;
      }
      await updateOperation(db, operation.id, { status: 'pending', nextMs: 5000 });
      return;
    }
  } else {
    if (!operation.request.managed && !isTurnkeyEnabled()) {
      await updateOperation(db, operation.id, { status: 'intent_recorded' });
      return;
    }
    if (!agent.turnkey_address) {
      const provisioned = await getOrCreateAgentWallet(pool, agent.id, agent.agent_name, getWalletProvider(pool));
      if (!provisioned?.address) throw operationError('Could not provision the wallet for this identity.', 'identity_wallet_required');
      wallet = provisioned.address;
    }
    const data = encodeFunctionData({ abi, functionName: 'register', args: [uri] });
    const wrapped = withMemo({ to: identityRegistry, data }, {
      memoId: MemoIds.IdentityMint,
      memoData: { agentId: agent.id, agentName: agent.agent_name, agentWallet: wallet, metadataURI: uri },
    });
    ({ txHash: hash, receipt } = await sendAs(wallet, wrapped, 'identity-mint', {
      track: { db, id: operation.id, step: 'register', primary: true },
    }));
  }
  const identityId = verifyRegistration(receipt, wallet, uri);
  if (identityId === null) {
    await updateOperation(db, operation.id, { status: 'failed', error: 'The transaction did not mint this identity.', code: 'identity_receipt_mismatch' });
    return;
  }
  const block = await arcPublicClient.getBlock({ blockNumber: receipt.blockNumber });
  const confirmedAt = new Date(Number(block.timestamp) * 1000);
  await db.query('BEGIN');
  try {
    await db.query('UPDATE agents SET erc8004_metadata_uri=$1,erc8004_tx_hash=$2,erc8004_minted_at=$3 WHERE id=$4',
      [uri, hash, confirmedAt.toISOString(), agent.id]);
    await updateOperation(db, operation.id, {
      status: 'confirmed', txHash: hash, broadcastAt: new Date(), confirmedAt, result: { identityId },
    });
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  afterConfirmed(agent, hash);
}
